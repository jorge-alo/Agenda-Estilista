import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { CredentialCipher } from './credentialCipher';
import { createOAuthJournal, type OAuthOperation } from './oauth.journal';
import { authorizeFinancialOrigin, validateFinancialContext } from './oauth.financial-authority';
import type { OAuthExchangeDiagnostic } from './oauth.types';
import { hasRequiredOAuthScopes,isOAuthScopeToken } from './oauth.scopes';
import { assertExclusiveOAuthSeller, assertOAuthRolloutLocal, duplicateSellerRejection, inspectSharedAuthorizationSeller, isCommercialOAuthLocal,
  type CommercialOAuthScope, type OAuthRolloutEnvironment, type SharedCommercialOAuthScope } from './oauth.rollout';
import type { PetRolloutLocal } from '../../pet/shared/rolloutScope';
import { assertUnlinkObligationsClosed, lockUnlinkObligations } from '../../pet/payments/unlinkObligations';
import { MpOAuthError, validateContext as validateAdminContext, validId, validMpId, type ExchangedOAuthGrant, type OAuthBinding,
  type OAuthCallbackClaim, type OAuthActorContext as OAuthContext, type OAuthContext as AdminContext,
  type FinancialOAuthContext, type MpEnvironment, type OAuthStatus, type VerifiedGrant, type CredentialState,
  type CredentialStatus, type OAuthTokenResult } from './oauth.types';

function validateContext(ctx: OAuthContext): asserts ctx is AdminContext {
  if (!ctx || 'principal' in ctx) throw new MpOAuthError('NOT_AUTHORIZED');
  validateAdminContext(ctx);
}

interface BindingRow extends RowDataPacket {
  id: number; account_id: number; application_id: string; environment: OAuthContext['environment'];
  seller_id: string; credential_revision: number; connected_at: string; disconnected_at: string | null;
  expires_at: string;
  credential_state: CredentialState; valid: number; fresh: number;
  affected: number; impact_review: number;
}
interface AccountRow extends RowDataPacket {
  id: number; credential_revision: number; credentials_ciphertext: string; scopes?: string;
}
interface AttemptRow extends RowDataPacket {
  id: number; local_id: number; actor_user_id: number; application_id: string; environment: OAuthContext['environment'];
  state_hash: Buffer; verifier_ciphertext: string; redirect_uri: string; callback_status: string;
  pending_grant_ciphertext: string | null; pending_seller_id: string | null; pending_scopes: string | null;
  pending_expires_in: number | null; confirmation_expires_at: string | null;
  exchange_fence: number | null; exchange_deadline_at: string | null;
  pending_token_expires_at: string | null; token_expires_at: string; usable: number;
}
interface GateRow extends RowDataPacket {
  generation: number; phase: 'idle' | 'prepared' | 'exchanging' | 'awaiting_confirmation' | 'uncertain';
  owner_local_id: number | null; owner_attempt_id: number | null; unexpired: number;
  operation_id: string | null;
}

// Unknown authorization outcomes are advisory. Only a known subject fences its shared account.
export const impactForAccount = `o.application_id=a.application_id AND o.environment=a.environment
  AND o.impact_scope='seller' AND o.affected_seller_id=a.seller_id`;
const bindingSelect = `SELECT b.id, b.account_id, b.application_id, b.environment, a.seller_id,
  a.credential_revision, DATE_FORMAT(b.connected_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS connected_at,
  DATE_FORMAT(b.disconnected_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS disconnected_at,
  DATE_FORMAT(a.expires_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS expires_at,a.credential_state,
  (a.expires_at>UTC_TIMESTAMP(3)) AS valid,(a.expires_at>TIMESTAMPADD(SECOND,300,UTC_TIMESTAMP(3))) AS fresh,
  EXISTS(SELECT 1 FROM mp_oauth_operations o WHERE ${impactForAccount}) AS affected,
  EXISTS(SELECT 1 FROM mp_oauth_operations o WHERE ${impactForAccount}
    AND o.state IN ('uncertain','closed_unconfirmed')) AS impact_review
  FROM mp_oauth_bindings b JOIN mp_oauth_accounts a
    ON a.id = b.account_id AND a.application_id = b.application_id AND a.environment = b.environment
  WHERE b.local_id = ? AND b.application_id = ? AND b.environment = ?`;

function scope(ctx: OAuthContext): [number, string, string] {
  return [ctx.localId, ctx.applicationId, ctx.environment];
}
function projection(row: BindingRow): OAuthBinding {
  return { id: row.id, accountId: row.account_id, applicationId: row.application_id,
    environment: row.environment, sellerId: row.seller_id, credentialRevision: row.credential_revision,
    connectedAt: row.connected_at, disconnectedAt: row.disconnected_at, expiresAt: row.expires_at };
}
export function accountAAD(ctx: Pick<OAuthContext,'applicationId'|'environment'>, sellerId: string): string {
  return `grant:${ctx.applicationId}:${ctx.environment}:${sellerId}`;
}
function attemptAAD(ctx: OAuthContext, hash: Buffer): string {
  return `pkce:${ctx.applicationId}:${ctx.environment}:${ctx.localId}:${ctx.userId}:${hash.toString('hex')}`;
}
function pendingGrantAAD(ctx: OAuthContext, attemptId: number, hash: Buffer, sellerId: string, fence: number): string {
  return `pending-grant:${ctx.applicationId}:${ctx.environment}:${ctx.localId}:${ctx.userId}:${attemptId}:${hash.toString('hex')}:${sellerId}:${fence}`;
}
function validateGrant(grant: VerifiedGrant): string {
  if (!grant || !validMpId(grant.sellerId) || !Number.isInteger(grant.expectedRevision)
    || grant.expectedRevision < 0 || grant.expectedRevision >= 4294967295
    || !Number.isInteger(grant.expiresInSeconds) || grant.expiresInSeconds < 1 || grant.expiresInSeconds > 31622400
    || ![grant.accessToken, grant.refreshToken].every(value => typeof value === 'string'
      && value.length > 0 && value.length <= 8192 && !/[\s\x00-\x1f\x7f]/.test(value))
    || !Array.isArray(grant.scopes) || !grant.scopes.length || grant.scopes.length > 32
    || !grant.scopes.every(isOAuthScopeToken)
    || !hasRequiredOAuthScopes(grant.scopes)) throw new MpOAuthError('INVALID_INPUT');
  const scopes = [...new Set(grant.scopes)].sort().join(' ');
  if (scopes.length > 2048) throw new MpOAuthError('INVALID_INPUT');
  return scopes;
}
export function stateHash(state: string): Buffer {
  if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(state)
    || Buffer.from(state, 'base64url').toString('base64url') !== state) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
  return createHash('sha256').update(state, 'utf8').digest();
}
function validateRevision(revision: number): void {
  if (!Number.isInteger(revision) || revision < 1 || revision >= 4294967295) throw new MpOAuthError('INVALID_INPUT');
}
function validateExchangedGrant(grant: ExchangedOAuthGrant): string {
  if (!grant || !validMpId(grant.sellerId)
    || !Number.isInteger(grant.expiresInSeconds) || grant.expiresInSeconds < 1 || grant.expiresInSeconds > 31622400
    || ![grant.accessToken, grant.refreshToken].every(value => typeof value === 'string'
      && value.length > 0 && value.length <= 8192 && !/[\s\x00-\x1f\x7f]/.test(value))
    || !Array.isArray(grant.scopes) || !grant.scopes.length || grant.scopes.length > 32
    || !grant.scopes.every(isOAuthScopeToken)
    || !hasRequiredOAuthScopes(grant.scopes)) throw new MpOAuthError('INVALID_INPUT');
  const scopes = [...new Set(grant.scopes)].sort().join(' ');
  if (scopes.length > 2048) throw new MpOAuthError('INVALID_INPUT');
  return scopes;
}

// No HTTP, DB singleton, dotenv or scheduler at import. The administrative facade retains
// membership checks; the financial facade below exposes only origin-bound credential/refresh methods.
export function createMpOAuthStore(db: Pick<Pool, 'getConnection'>, cipher: CredentialCipher,
  rolloutEnv?: OAuthRolloutEnvironment, commercial?: CommercialOAuthScope) {
  return createStore(db, cipher, undefined, rolloutEnv && Object.freeze({ ...rolloutEnv }), undefined, commercial);
}

export function createSharedCommercialOAuthStore(db: Pick<Pool,'getConnection'>, cipher: CredentialCipher, scope: SharedCommercialOAuthScope) {
  return createStore(db,cipher,undefined,undefined,undefined,undefined,Object.freeze({...scope}));
}

// Only a bound, narrow facade escapes; no arbitrary account/binding/token-read methods.
export type HistoricalFinancialOrigin = (connection: PoolConnection, context: FinancialOAuthContext) => Promise<boolean>;
export function createFinancialOAuthStore(db: Pick<Pool, 'getConnection'>, cipher: CredentialCipher,
  config: { applicationId: string; environment: MpEnvironment }, localId: number, financialOperationId: string,
  purpose: FinancialOAuthContext['purpose'], rolloutEnv?: OAuthRolloutEnvironment, historicalOrigin?: HistoricalFinancialOrigin,
  commercial?: CommercialOAuthScope) {
  const ctx: FinancialOAuthContext = Object.freeze({ ...config, localId, financialOperationId, purpose,
    principal: 'pet_financial_operation', userId: null });
  validateFinancialContext(ctx);
  if (historicalOrigin && (purpose !== 'reconciliation' || rolloutEnv)) throw new MpOAuthError('NOT_AUTHORIZED');
  const store = createStore(db, cipher, ctx, rolloutEnv && Object.freeze({ ...rolloutEnv }), historicalOrigin, commercial);
  return {
    readUsableAccess: (margin: 0 | 300) => store.readUsableAccess(ctx, margin),
    prepareRefresh: () => store.prepareRefresh(ctx),
    dispatchRefresh: (id: string) => store.dispatchRefresh(ctx, id),
    retainRefreshResult: (id: string, result: OAuthTokenResult) => store.retainRefreshResult(ctx, id, result),
    verifyRefreshResult: (id: string, result: ExchangedOAuthGrant) => store.verifyRefreshResult(ctx, id, result),
    commitRefresh: (id: string) => store.commitRefresh(ctx, id),
    failRefresh: (id: string) => store.failRefresh(ctx, id),
    rejectRefresh: (id: string) => store.rejectRefresh(ctx, id),
  };
}

function createStore(db: Pick<Pool, 'getConnection'>, cipher: CredentialCipher, principal?: FinancialOAuthContext,
   rolloutEnv?: OAuthRolloutEnvironment, historicalOrigin?: HistoricalFinancialOrigin, commercialInput?: CommercialOAuthScope,
   shared?: SharedCommercialOAuthScope) {
  const journal = createOAuthJournal(cipher);
  if (rolloutEnv && commercialInput) throw new MpOAuthError('NOT_AUTHORIZED');
  const commercial = commercialInput && Object.freeze({ ...commercialInput });
  const scoped = Boolean(rolloutEnv || commercial || shared);
  function assertScopedLocal(local: (PetRolloutLocal & {activo:number}) | null) {
    if (rolloutEnv) assertOAuthRolloutLocal(local, rolloutEnv);
    if (commercial && !isCommercialOAuthLocal(local, commercial)) throw new MpOAuthError('NOT_AUTHORIZED');
    if (shared && !shared.availability.allows(local)) throw new MpOAuthError('PET_COMMERCIAL_UNAVAILABLE');
  }
  function exclusive(connection: PoolConnection, ctx: OAuthContext, sellerId?: string, locking=true, allowDiscovery=false) {
    if (commercial && sellerId!==undefined && sellerId!==commercial.sellerId) throw new MpOAuthError('SELLER_CHANGE_UNAVAILABLE');
    return assertExclusiveOAuthSeller(connection, ctx, commercial?.sellerId ?? sellerId, locking, allowDiscovery);
  }
  async function financialOrigin(connection: PoolConnection, context: FinancialOAuthContext, continuation = false) {
    const origin = await authorizeFinancialOrigin(connection, context, continuation);
    if (historicalOrigin && !await historicalOrigin(connection, context)) throw new MpOAuthError('NOT_AUTHORIZED');
    return origin;
  }
  function validateActor(ctx: OAuthContext) {
    if (shared && (ctx.applicationId!==shared.applicationId || ctx.environment!==shared.environment)) throw new MpOAuthError('NOT_AUTHORIZED');
    if (commercial && (ctx.localId!==commercial.localId || ctx.applicationId!==commercial.applicationId
      || ctx.environment!==commercial.environment)) throw new MpOAuthError('NOT_AUTHORIZED');
    if (!principal) return validateContext(ctx);
    if (ctx !== principal) throw new MpOAuthError('NOT_AUTHORIZED');
    validateFinancialContext(principal);
  }
  function target(ctx: OAuthContext): { sql: string; args: unknown[] } {
    if (!principal) return { sql: ' AND b.disconnected_at IS NULL', args: [] };
    return { sql: ` AND EXISTS(SELECT 1 FROM pet_booking_operations p WHERE p.id=? AND p.local_id=b.local_id
      AND p.account_id=b.account_id AND p.binding_id=b.id AND p.seller_id=a.seller_id)
      ${principal.purpose === 'creation' ? 'AND b.disconnected_at IS NULL' : ''}`,
      args: [principal.financialOperationId] };
  }
  function owner(ctx: OAuthContext, op: OAuthOperation): boolean {
    return op.local_id === ctx.localId && op.actor_user_id === ctx.userId && (principal
      ? op.principal_kind === principal.principal && op.financial_operation_id === principal.financialOperationId
        && op.financial_purpose === principal.purpose
      : (op.principal_kind ?? 'admin') === 'admin' && !op.financial_operation_id);
  }
  async function run<T>(ctx: OAuthContext, write: boolean,
    action: (connection: PoolConnection, legacyConfigured: boolean, local: RowDataPacket) => Promise<T>,
    mode?: 'unlink'): Promise<T> {
    validateActor(ctx);
    let connection: PoolConnection | undefined;
    try {
      connection = await db.getConnection();
      // Scoped fast reads need current committed exclusivity metadata, not an RR snapshot pinned
      // by origin lookup. They never take the gate or foreign binding/journal locks.
      if(historicalOrigin||(scoped&&!write)||mode==='unlink')await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await connection.beginTransaction();
      // Same serialization point for binding admission/disconnection; no external I/O under locks.
      const [locals] = await connection.query<RowDataPacket[]>(
        `SELECT id, slug, business_type, activo, ${mode==='unlink'?'pet_deposit_enabled, ':''}
         (mp_access_token IS NOT NULL AND LENGTH(TRIM(mp_access_token)) > 0) AS legacy_configured
         FROM locales WHERE id = ? ${write ? 'FOR UPDATE' : 'FOR SHARE'}`, [ctx.localId]);
      if (!locals.length) throw new MpOAuthError('NOT_AUTHORIZED');
      if (scoped) assertScopedLocal(locals[0] as RowDataPacket & PetRolloutLocal & {activo:number});
      if (principal) await financialOrigin(connection, principal);
      else {
        const [actors] = await connection.query<RowDataPacket[]>(
          "SELECT id FROM usuarios WHERE id = ? AND local_id = ? AND rol = 'admin' AND activo = 1 FOR SHARE", [ctx.userId, ctx.localId]);
        if (!actors.length) throw new MpOAuthError('NOT_AUTHORIZED');
      }
      // Scoped writes use the SAME gate before any account/binding lock; fast reads never touch it.
      // Protocol/local_test consumers retain their contract; the pilot runtime supplies rollout scope.
      if ((scoped||historicalOrigin)&&write&&mode!=='unlink') await lockGate(connection, ctx);
      if (principal && historicalOrigin && write) await financialOrigin(connection, principal);
      const result = await action(connection, Number(locals[0].legacy_configured) === 1, locals[0]);
      if (principal) await financialOrigin(connection, principal);
      await connection.commit();
      return result;
    } catch (error: unknown) {
      try { await connection?.rollback(); } catch { /* Preserve sanitized failure only. */ }
      // No SQL, crypto error cause, tokens, headers or original DB object cross this boundary.
      throw error instanceof MpOAuthError ? error : new MpOAuthError('PERSISTENCE_UNAVAILABLE');
    } finally { connection?.release(); }
  }

  function disconnectBinding(ctx: AdminContext, bindingId?: number): Promise<OAuthBinding | null> {
    if(shared)throw new MpOAuthError('NOT_AUTHORIZED');
    return run(ctx, true, async (connection, legacyConfigured, local) => {
      const pet = local.business_type === 'PET_GROOMING';
      if (pet && local.pet_deposit_enabled !== 0) throw new MpOAuthError('UNLINK_DEPOSITS_ENABLED');
      // Local X protects the inventory against admission and reconciliation. Take the financial
      // row locks in their normal order, then coordinate with the OAuth writers under the gate.
      const obligations = pet ? await lockUnlinkObligations(connection,ctx) : [];
      const gate = await lockGate(connection,ctx,true);
      const binding = bindingId === undefined ? undefined : await bindingById(connection,ctx,bindingId);
      const [rows] = await connection.query<BindingRow[]>(`${bindingSelect} AND b.disconnected_at IS NULL FOR UPDATE`,scope(ctx));
      const active = rows[0] ? projection(rows[0]) : null;
      if (binding?.disconnectedAt && active) return binding; // An old binding ID must never detach a newer one.

      const [attempts] = await connection.query<AttemptRow[]>(
        `SELECT id,exchange_fence,callback_status FROM mp_oauth_attempts
         WHERE local_id=? AND application_id=? AND environment=?
           AND callback_status IN ('pending','exchanging','awaiting_confirmation') FOR UPDATE`, scope(ctx));
      for (const attempt of attempts) {
        await closeAttemptGate(connection, ctx, attempt, gate);
        await clearAttempt(connection, ctx, attempt.id);
      }
      if (!active) return binding ?? null; // There is nothing to detach; always commit closure of older OAuth attempts.
      if (pet) await assertUnlinkObligationsClosed(connection,ctx,obligations,async(accountId,sellerId)=>{
        // `exchanging` already has a durable dispatch. Closing its local fence cannot stop
        // a remote token exchange from affecting the historical seller, even before we know its identity.
        if (attempts.some(a=>a.callback_status==='exchanging')) return false;
        const [accounts] = await connection.query<(AccountRow & {scopes:string})[]>(
          `SELECT a.credentials_ciphertext,a.scopes FROM mp_oauth_accounts a
           WHERE a.id=? AND a.application_id=? AND a.environment=? AND a.seller_id=? AND a.credential_state='ready'
             AND (?=0 OR a.expires_at>TIMESTAMPADD(SECOND,300,UTC_TIMESTAMP(3)))
             AND NOT EXISTS (SELECT 1 FROM mp_oauth_operations o WHERE ${impactForAccount}) FOR SHARE OF a`,
          // A manual token does not replace OAuth. If the historical resolver would need
          // refresh (300 s margin), its existing legacy guard makes that path unavailable.
          [accountId,ctx.applicationId,ctx.environment,sellerId,legacyConfigured?1:0]);
        if (accounts.length!==1 || !hasRequiredOAuthScopes(accounts[0].scopes.split(' '))) return false;
        try {
          const pair: unknown = JSON.parse(cipher.decrypt(accounts[0].credentials_ciphertext,accountAAD(ctx,sellerId)));
          return pair!==null && typeof pair==='object' && 'accessToken' in pair && 'refreshToken' in pair
            && [pair.accessToken,pair.refreshToken].every(token=>typeof token==='string'&&token.length>0);
        } catch { return false; }
      });
      const [updated] = await connection.query<ResultSetHeader>(
        `UPDATE mp_oauth_bindings SET disconnected_at=UTC_TIMESTAMP(3)
         WHERE id=? AND local_id=? AND application_id=? AND environment=? AND disconnected_at IS NULL`,
        [active.id,...scope(ctx)]);
      if (updated.affectedRows !== 1) throw new MpOAuthError('REVISION_CONFLICT');
      await event(connection,ctx,active,'disconnected',active.credentialRevision);
      return bindingById(connection,ctx,active.id);
    }, 'unlink');
  }

  async function event(connection: PoolConnection, ctx: OAuthContext, binding: OAuthBinding,
    type: 'connected' | 'reconnected' | 'disconnected' | 'key_rotated', revision: number): Promise<void> {
    await connection.query(
      `INSERT INTO mp_oauth_events (local_id, binding_id, account_id, actor_user_id, event_type, credential_revision, created_at)
       VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
      [ctx.localId, binding.id, binding.accountId, ctx.userId, type, revision]);
  }

  async function bindingById(connection: PoolConnection, ctx: OAuthContext, id: number): Promise<OAuthBinding> {
    if (!validId(id)) throw new MpOAuthError('INVALID_INPUT');
    const [rows] = await connection.query<BindingRow[]>(`${bindingSelect} AND b.id = ? FOR SHARE`, [...scope(ctx), id]);
    if (!rows.length) throw new MpOAuthError('NOT_FOUND');
    return projection(rows[0]);
  }

  // Lock order: local -> actor -> application/environment gate -> attempt -> account.
  // Never hold SQL locks during HTTP. This is a short ordering mutex for ALL token POSTs.
  // Its expiry cannot cancel HTTP or fence Mercado Pago, including a paused process before send.
  async function lockGate(connection: PoolConnection, ctx: OAuthContext, preserveForeign = false): Promise<GateRow> {
    await connection.query(
      `INSERT INTO mp_oauth_exchange_gates (application_id,environment,updated_at) VALUES (?,?,UTC_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE generation=generation`, [ctx.applicationId, ctx.environment]);
    const [rows] = await connection.query<GateRow[]>(
      `SELECT generation,phase,owner_local_id,owner_attempt_id,operation_id,(deadline_at>UTC_TIMESTAMP(3)) AS unexpired
       FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=? FOR UPDATE`,
      [ctx.applicationId, ctx.environment]);
    const gate = rows[0];
    // Pilot admission must not recover/quarantine another tenant's historical exchange as a side
    // effect of status/start/refresh. A stale foreign owner stays blocked for explicit recovery.
    // Continuations still retain their OWN result and can never release this foreign fence.
    if ((scoped || preserveForeign) && gate.phase !== 'idle' && gate.owner_local_id !== ctx.localId) return gate;
    if (gate.phase !== 'idle' && (gate.phase === 'uncertain' || !gate.unexpired)) {
      if (gate.operation_id) {
        const operation=await journal.load(connection,ctx,gate.operation_id);
        if(scoped&&operation.kind==='refresh'){
          // An old shared refresh is not a pilot admission. A status read must not mutate its
          // shared account as incidental expiry cleanup; original in-flight evidence still retains.
          try { await exclusive(connection,ctx,operation.seller_id??undefined); }
          catch(error){if(error instanceof MpOAuthError&&error.code==='SELLER_CHANGE_UNAVAILABLE')return gate;throw error;}
        }
        await journal.uncertain(connection,operation,'mutex_window_elapsed');
      }
      await releaseGate(connection, ctx, gate);
      return { ...gate, phase: 'idle', owner_local_id: null, owner_attempt_id: null, operation_id: null, unexpired: 0 };
    }
    return gate;
  }

  async function releaseGate(connection: PoolConnection, ctx: OAuthContext, gate: GateRow): Promise<void> {
    // Releasing a mutex is NOT closing its operation (a grant may still await confirmation).
    // A stale continuation must never release another generation/operation's mutex.
    if (!gate.operation_id) return;
    await connection.query(
      `UPDATE mp_oauth_exchange_gates SET phase='idle',owner_local_id=NULL,owner_attempt_id=NULL,
        operation_id=NULL,deadline_at=NULL,updated_at=UTC_TIMESTAMP(3) WHERE application_id=? AND environment=? AND generation=?
        AND operation_id=? AND owner_local_id=? AND owner_attempt_id <=> ?`,
      [ctx.applicationId, ctx.environment, gate.generation, gate.operation_id, gate.owner_local_id, gate.owner_attempt_id]);
  }

  function gateError(gate: GateRow): 'AUTHORIZATION_BUSY' | 'EXCHANGE_REVIEW_REQUIRED' | null {
    if (gate.phase === 'idle') return null;
    if (gate.phase === 'uncertain' || (['prepared','exchanging'].includes(gate.phase) && !gate.unexpired)) return 'EXCHANGE_REVIEW_REQUIRED';
    return 'AUTHORIZATION_BUSY';
  }

  function ownsGate(gate: GateRow, ctx: OAuthContext, row: Pick<AttemptRow, 'id' | 'exchange_fence'>): boolean {
    return gate.owner_local_id === ctx.localId && gate.owner_attempt_id === row.id
      && gate.generation === row.exchange_fence;
  }

  async function closeAttemptGate(connection: PoolConnection, ctx: OAuthContext, row: AttemptRow, gate: GateRow) {
    const op = await attemptOperation(connection, ctx, row.id);
    if (op) {
      if (row.callback_status === 'awaiting_confirmation') await journal.finish(connection, op, 'closed_unconfirmed', 'confirmation_closed');
      else await journal.uncertain(connection, op, 'authorization_interrupted');
    }
    if (ownsGate(gate, ctx, row)) await releaseGate(connection, ctx, gate);
  }

  async function attemptOperation(connection: PoolConnection, ctx: OAuthContext, attemptId: number) {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT id FROM mp_oauth_operations WHERE application_id=? AND environment=? AND local_id=?
       AND oauth_attempt_id=? AND kind='authorization_code' FOR UPDATE`,
      [ctx.applicationId, ctx.environment, ctx.localId, attemptId]);
    return rows.length === 1 ? journal.load(connection, ctx, rows[0].id as string) : null;
  }

  async function clearAttempt(connection: PoolConnection, ctx: OAuthContext, id: number): Promise<void> {
    await connection.query(
      `UPDATE mp_oauth_attempts SET callback_status='failed',verifier_ciphertext='',pending_grant_ciphertext=NULL,
       pending_seller_id=NULL,pending_scopes=NULL,pending_expires_in=NULL,confirmation_expires_at=NULL,
       pending_token_expires_at=NULL WHERE id=? AND local_id=? AND application_id=? AND environment=?
       AND callback_status IN ('pending','exchanging','awaiting_confirmation')`, [id, ...scope(ctx)]);
  }

  async function expireLocalAttempts(connection: PoolConnection, ctx: OAuthContext): Promise<void> {
    const gate = await lockGate(connection, ctx);
    const [rows] = await connection.query<AttemptRow[]>(
      `SELECT id,exchange_fence,callback_status FROM mp_oauth_attempts
       WHERE local_id=? AND application_id=? AND environment=? AND (
         (callback_status='pending' AND expires_at<=UTC_TIMESTAMP(3))
         OR (callback_status='exchanging' AND exchange_deadline_at<=UTC_TIMESTAMP(3))
          OR (callback_status='awaiting_confirmation' AND
            (confirmation_expires_at<=UTC_TIMESTAMP(3) OR pending_token_expires_at<=UTC_TIMESTAMP(3)
              OR EXISTS(SELECT 1 FROM mp_oauth_operations o WHERE o.oauth_attempt_id=mp_oauth_attempts.id
                AND o.application_id=mp_oauth_attempts.application_id AND o.environment=mp_oauth_attempts.environment
                AND o.state='closed_unconfirmed')))
       ) FOR UPDATE`, scope(ctx));
     for (const row of rows) {
      if(row.callback_status==='awaiting_confirmation'){
        const operation=await attemptOperation(connection,ctx,row.id);
        if(operation&&operation.state==='result_retained'&&operation.verified_at&&operation.result_ciphertext){
          try{await journal.audit(connection,operation,'exchange_diagnostic','confirmation_expired',ctx.userId);}
          catch{/* Expiry/quarantine remains authoritative if diagnostic storage fails. */}
        }
      }
      await closeAttemptGate(connection, ctx, row, gate);
      await clearAttempt(connection, ctx, row.id);
    }
  }

  async function persistVerifiedGrant(connection: PoolConnection, ctx: OAuthContext, grant: VerifiedGrant,
    legacyConfigured: boolean, clock?: { tokenExpiresAt: string; confirmationExpiresAt: string }): Promise<OAuthBinding> {
    const scopes = validateGrant(grant);
    if (legacyConfigured) throw new MpOAuthError('LEGACY_REQUIRES_REVIEW');
    if (shared && !clock) throw new MpOAuthError('NOT_AUTHORIZED');
    if (scoped && !shared) await exclusive(connection, ctx, grant.sellerId);
    const [history] = await connection.query<BindingRow[]>(`${bindingSelect} ORDER BY b.id DESC LIMIT 1`, scope(ctx));
    // 1B has not established financial closure; never replace a seller, even after local unlink.
    if (history.length && history[0].seller_id !== grant.sellerId) throw new MpOAuthError('SELLER_CHANGE_UNAVAILABLE');
    const [accounts] = await connection.query<AccountRow[]>(
      `SELECT id, credential_revision, credentials_ciphertext FROM mp_oauth_accounts
       WHERE application_id = ? AND environment = ? AND seller_id = ? FOR UPDATE`,
      [ctx.applicationId, ctx.environment, grant.sellerId]);
    const current = accounts[0];
    if ((current?.credential_revision ?? 0) !== grant.expectedRevision) throw new MpOAuthError('REVISION_CONFLICT');
    // This is AFTER the account lock: a blocked SELECT must not make an expired grant admissible.
    if (clock) {
      const [time] = await connection.query<RowDataPacket[]>(
        'SELECT (? > UTC_TIMESTAMP(3) AND ? > UTC_TIMESTAMP(3)) AS usable', [clock.tokenExpiresAt, clock.confirmationExpiresAt]);
      if (!Number(time[0].usable)) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
    }
    const encrypted = cipher.encrypt(JSON.stringify({ accessToken: grant.accessToken, refreshToken: grant.refreshToken }),
      accountAAD(ctx, grant.sellerId));
    const revision = grant.expectedRevision + 1;
    let accountId: number;
    if (current) {
      accountId = current.id;
      const [update] = await connection.query<ResultSetHeader>(
        `UPDATE mp_oauth_accounts SET credentials_ciphertext = ?, scopes = ?, credential_revision = ?,credential_state='ready',
         credential_updated_at = UTC_TIMESTAMP(3), expires_at = COALESCE(?,TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(3)))
         WHERE id = ? AND application_id = ? AND environment = ? AND seller_id = ? AND credential_revision = ?`,
        [encrypted, scopes, revision, clock?.tokenExpiresAt ?? null, grant.expiresInSeconds, accountId, ctx.applicationId, ctx.environment,
          grant.sellerId, grant.expectedRevision]);
      if (update.affectedRows !== 1) throw new MpOAuthError('REVISION_CONFLICT');
    } else {
      try {
        const [insert] = await connection.query<ResultSetHeader>(
          `INSERT INTO mp_oauth_accounts (application_id, environment, seller_id, credentials_ciphertext,
           scopes, credential_revision, credential_updated_at, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, 1, UTC_TIMESTAMP(3), COALESCE(?,TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(3))), UTC_TIMESTAMP(3))`,
          [ctx.applicationId, ctx.environment, grant.sellerId, encrypted, scopes, clock?.tokenExpiresAt ?? null, grant.expiresInSeconds]);
        accountId = insert.insertId;
      } catch (error: unknown) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY') {
          throw new MpOAuthError('REVISION_CONFLICT');
        }
        throw error;
      }
    }
    const active = history[0]?.disconnected_at === null ? history[0] : null;
    let bindingId = active?.id;
    if (!bindingId) {
      const [insert] = await connection.query<ResultSetHeader>(
        `INSERT INTO mp_oauth_bindings (local_id, account_id, application_id, environment, connected_by, connected_at)
         VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
        [ctx.localId, accountId, ctx.applicationId, ctx.environment, ctx.userId]);
      bindingId = insert.insertId;
    }
    const binding = await bindingById(connection, ctx, bindingId);
    await event(connection, ctx, binding, active ? 'reconnected' : 'connected', revision);
    return binding;
  }

  function checkOperationOwner(ctx: OAuthContext, gate: GateRow, op: OAuthOperation): void {
    if (!owner(ctx, op)) throw new MpOAuthError('NOT_FOUND');
    if (gate.operation_id !== op.id || gate.generation !== op.fence || gate.owner_local_id !== ctx.localId) {
      throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
    }
  }

  // Private continuation of an already-authorized operation. No route accepts an operation ID.
  // Retaining a remote outcome must survive admin disable/unlink, without creating any binding.
  async function operationRun<T>(ctx: OAuthContext, operationId: string,
    action: (connection: PoolConnection, gate: GateRow, operation: OAuthOperation) => Promise<T>): Promise<T> {
    validateActor(ctx);
    if (!/^[0-9a-f-]{36}$/.test(operationId)) throw new MpOAuthError('INVALID_INPUT');
    let connection: PoolConnection | undefined;
    try {
      connection = await db.getConnection();
      if(historicalOrigin)await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await connection.beginTransaction();
      await connection.query('SELECT id FROM locales WHERE id=? FOR UPDATE', [ctx.localId]);
      const origin = principal ? await financialOrigin(connection, principal, true) : null;
      const gate = await lockGate(connection, ctx);
      if (principal && historicalOrigin) await financialOrigin(connection, principal, true);
      const operation = await journal.load(connection, ctx, operationId);
      if (!owner(ctx, operation) || (origin && (origin.accountId !== operation.account_id
        || origin.bindingId !== operation.binding_id || origin.sellerId !== operation.seller_id))) throw new MpOAuthError('NOT_FOUND');
      const result = await action(connection, gate, operation);
      await connection.commit();
      return result;
    } catch (error: unknown) {
      try { await connection?.rollback(); } catch { /* Sanitized failure only. */ }
      throw error instanceof MpOAuthError ? error : new MpOAuthError('PERSISTENCE_UNAVAILABLE');
    } finally { connection?.release(); }
  }

  async function quarantine(connection: PoolConnection, ctx: OAuthContext, gate: GateRow, op: OAuthOperation, reason: string) {
    await journal.uncertain(connection, op, reason);
    if (gate.operation_id === op.id && gate.generation === op.fence && gate.owner_local_id === ctx.localId) {
      await releaseGate(connection, ctx, gate);
    }
  }

  async function retainOperation(ctx: OAuthContext, operationId: string, result: OAuthTokenResult): Promise<void> {
    const accepted = await operationRun(ctx, operationId, async (connection, gate, op) => {
      if (!['dispatched','uncertain'].includes(op.state) || op.result_ciphertext) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
      await journal.retain(connection, op, result);
      if (gate.operation_id !== op.id || gate.generation !== op.fence
        || gate.phase !== 'exchanging' || !gate.unexpired || op.state === 'uncertain') {
        await quarantine(connection, ctx, gate, op, 'late_result_retained');
        return false;
      }
      return true;
    });
    if (!accepted) throw new MpOAuthError('EXCHANGE_REVIEW_REQUIRED');
  }

  function statusOf(row: BindingRow): CredentialStatus {
    if (Number(row.affected)) return Number(row.impact_review) ? 'review_required' : 'refreshing';
    return row.credential_state !== 'ready' ? row.credential_state : Number(row.fresh) ? 'ready' : Number(row.valid) ? 'expires_soon' : 'expired';
  }

  function confirmationDiagnosticCode(code:string):OAuthExchangeDiagnostic{
    switch(code){
      case'ATTEMPT_UNAVAILABLE':return'confirmation_attempt_unavailable';
      case'AUTHORIZATION_BUSY':return'confirmation_gate_busy';
      case'EXCHANGE_REVIEW_REQUIRED':return'confirmation_exchange_review_required';
      case'CREDENTIAL_UNAVAILABLE':return'confirmation_credential_unavailable';
      case'REVISION_CONFLICT':return'confirmation_revision_conflict';
      case'SELLER_CHANGE_UNAVAILABLE':return'confirmation_seller_change_blocked';
      case'LEGACY_REQUIRES_REVIEW':return'confirmation_policy_blocked';
      default:return'confirmation_policy_blocked';
    }
  }
  async function auditConfirmationDiagnostic(connection:PoolConnection,ctx:OAuthContext,
    operation:OAuthOperation|null|undefined,code:string):Promise<void>{
    if(!operation||operation.kind!=='authorization_code'||operation.state!=='result_retained'
      ||!operation.result_ciphertext||!operation.verified_at)return;
    try{await journal.audit(connection,operation,'exchange_diagnostic',confirmationDiagnosticCode(code),ctx.userId);}
    catch{/* Diagnostics never change the confirmation decision or rollback policy. */}
  }

  async function requireUnaffected(connection: PoolConnection, ctx: OAuthContext, sellerId: string) {
    // Current locking read after acquiring the gate, not the preliminary RR snapshot.
    const [impact] = await connection.query<RowDataPacket[]>(
      `SELECT state FROM mp_oauth_operations WHERE application_id=? AND environment=?
        AND impact_scope='seller' AND affected_seller_id=? FOR SHARE`,
      [ctx.applicationId, ctx.environment, sellerId]);
    if (impact.length) throw new MpOAuthError(impact.some(row => ['uncertain','closed_unconfirmed'].includes(row.state))
      ? 'EXCHANGE_REVIEW_REQUIRED' : 'AUTHORIZATION_BUSY');
  }

  async function requireLatestEmission(connection: PoolConnection, ctx: OAuthContext, op: OAuthOperation, sellerId: string) {
    // The gate serializes this current read with admission, retention and all credential commits.
    // Revision CAS alone cannot reject an old grant staged AFTER a newer grant committed.
    const [newer] = await connection.query<RowDataPacket[]>(
      `SELECT id FROM mp_oauth_operations WHERE application_id=? AND environment=? AND fence>?
       AND dispatched_at IS NOT NULL AND (seller_id=? OR
         (kind='authorization_code' AND seller_id IS NULL)) LIMIT 1 FOR SHARE`,
      [ctx.applicationId, ctx.environment, op.fence, sellerId]);
    if (newer.length) throw new MpOAuthError('REVISION_CONFLICT');
  }

  async function recoverOlderImpacts(connection: PoolConnection, ctx: OAuthContext, recovery: OAuthOperation, sellerId: string) {
    const [older] = await connection.query<OAuthOperation[]>(
      `SELECT * FROM mp_oauth_operations WHERE application_id=? AND environment=? AND fence<?
       AND impact_scope='seller' AND affected_seller_id=? AND (state IN ('uncertain','closed_unconfirmed')
         OR (kind='authorization_code' AND state='result_retained' AND verified_at IS NOT NULL
           AND EXISTS(SELECT 1 FROM mp_oauth_attempts a WHERE a.id=mp_oauth_operations.oauth_attempt_id
             AND a.local_id=mp_oauth_operations.local_id AND a.application_id=mp_oauth_operations.application_id
             AND a.environment=mp_oauth_operations.environment AND a.callback_status='awaiting_confirmation'))) FOR UPDATE`,
      [ctx.applicationId, ctx.environment, recovery.fence, sellerId]);
    for (const row of older) {
      // Staged authorization HTTP has completed; supersede it first. Never close an active dispatch.
      // Its tenant cleans its pending attempt under its own local lock on the next status/start.
      if (row.state === 'result_retained') await journal.finish(connection, await journal.load(connection, ctx, row.id), 'closed_unconfirmed', 'superseded_authorization');
      await connection.query(
        "UPDATE mp_oauth_operations SET impact_scope='none',affected_seller_id=NULL WHERE id=? AND fence<?",
        [row.id, recovery.fence]);
      // The committed recovery (seller + fence) is the durable watermark; keep AAD and old results.
      // Server-generated reference: (application, environment, fence) uniquely identifies R.
      await journal.audit(connection, row, 'resolved_by_reauth', `reauth_fence_${recovery.fence}`, ctx.userId);
    }
  }

  async function closeVerifiedDuplicate(connection: PoolConnection, ctx: OAuthContext, gate: GateRow,
    op: OAuthOperation, attemptId: number, sellerId: string): Promise<boolean> {
    if(op.state!=='result_retained'||!op.verified_at||op.seller_id!==sellerId) return false;
    const [own]=await connection.query<RowDataPacket[]>(`${bindingSelect} LIMIT 1 FOR SHARE`,scope(ctx));
    if(own.length) return false; // A wrong seller on reconnect is not the controlled duplicate scenario.
    const [bindings]=await connection.query<RowDataPacket[]>(`SELECT b.local_id,b.disconnected_at,
      (b.connected_at<=o.dispatched_at) AS preexisting
      FROM mp_oauth_bindings b JOIN mp_oauth_accounts a
        ON a.id=b.account_id AND a.application_id=b.application_id AND a.environment=b.environment
      JOIN mp_oauth_operations o ON o.id=? AND o.application_id=b.application_id AND o.environment=b.environment
      WHERE b.application_id=? AND b.environment=? AND a.seller_id=? FOR SHARE`,
    [op.id,ctx.applicationId,ctx.environment,sellerId]);
    const active=bindings.filter(b=>b.disconnected_at===null);
    if(active.length!==1||Number(active[0].preexisting)!==1||bindings.some(b=>b.local_id!==active[0].local_id))return false;
    await journal.finish(connection,op,'closed_unconfirmed',duplicateSellerRejection);
    await clearAttempt(connection,ctx,attemptId);
    await releaseGate(connection,ctx,gate);
    return true;
  }

  async function resolveRejectedDuplicates(connection: PoolConnection, ctx: OAuthContext, operation: OAuthOperation,
    sellerId: string, rejected: string[]) {
    for(const id of rejected){
      const row=await journal.load(connection,ctx,id);
      const [updated]=await connection.query<ResultSetHeader>(`UPDATE mp_oauth_operations
        SET impact_scope='none',affected_seller_id=NULL WHERE id=? AND application_id=? AND environment=?
         AND local_id<>? AND fence<? AND state='closed_unconfirmed' AND impact_scope='seller' AND affected_seller_id=?`,
      [id,ctx.applicationId,ctx.environment,ctx.localId,operation.fence,sellerId]);
      if(updated.affectedRows!==1)throw new MpOAuthError('REVISION_CONFLICT');
      await journal.audit(connection,row,'resolved_by_reauth',`reauth_fence_${operation.fence}`,ctx.userId);
    }
  }

  async function verifyOperationGrant(connection: PoolConnection, ctx: OAuthContext, gate: GateRow,
    op: OAuthOperation, grant: ExchangedOAuthGrant) {
    checkOperationOwner(ctx, gate, op);
    if (!['result_retained','uncertain'].includes(op.state)) throw new MpOAuthError('EXCHANGE_REVIEW_REQUIRED');
    const retained = journal.readResult(op);
    validateExchangedGrant(grant);
    if (retained.environment !== ctx.environment || (op.kind === 'refresh' && retained.sellerId !== op.seller_id)
      || retained.sellerId !== grant.sellerId || retained.accessToken !== grant.accessToken || retained.refreshToken !== grant.refreshToken
      || [...retained.scopes].sort().join(' ') !== [...grant.scopes].sort().join(' ')
      || retained.expiresInSeconds !== grant.expiresInSeconds
      || !['read','write','offline_access'].every(scope => grant.scopes.includes(scope))) throw new MpOAuthError('CREDENTIAL_UNAVAILABLE');
    // Narrowing affected scope records evidence only; it does NOT release an uncertain fence.
    await journal.verified(connection, op, grant.sellerId);
  }

  async function authorizationOperationId(ctx: OAuthContext, attemptId: number): Promise<string> {
    let connection: PoolConnection | undefined;
    try {
      connection = await db.getConnection();
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT id FROM mp_oauth_operations WHERE oauth_attempt_id=? AND local_id=? AND actor_user_id=?
         AND application_id=? AND environment=? AND kind='authorization_code'`,
        [attemptId, ctx.localId, ctx.userId, ctx.applicationId, ctx.environment]);
      if (rows.length !== 1) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
      return rows[0].id as string;
    } catch (error: unknown) {
      throw error instanceof MpOAuthError ? error : new MpOAuthError('PERSISTENCE_UNAVAILABLE');
    } finally { connection?.release(); }
  }

  return {
    // Fast path: no gate read/lock and no mutation. Unrelated sellers remain usable even if
    // a different exchange is active/uncertain or the gate row is locked by another process.
    readUsableAccess(ctx: OAuthContext, marginSeconds = 300) {
      return run(ctx, false, async connection => {
        if (![0,300].includes(marginSeconds)) throw new MpOAuthError('INVALID_INPUT');
        const selected = target(ctx);
        const [secrets] = await connection.query<RowDataPacket[]>(
          `SELECT a.credentials_ciphertext,a.seller_id,a.credential_revision,a.id AS account_id,b.id AS binding_id,
             DATE_FORMAT(a.expires_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS expires_at
           FROM mp_oauth_accounts a JOIN mp_oauth_bindings b
             ON b.account_id=a.id AND b.application_id=a.application_id AND b.environment=a.environment
            WHERE b.local_id=? AND b.application_id=? AND b.environment=? ${selected.sql} AND a.credential_state='ready'
             AND NOT EXISTS(SELECT 1 FROM mp_oauth_operations o WHERE ${impactForAccount})
             AND a.expires_at>TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)) FOR SHARE`,
           [...scope(ctx), ...selected.args, marginSeconds]);
        if (!secrets.length) return null;
        if (scoped) await exclusive(connection, ctx, secrets[0].seller_id as string, false);
        if (principal) {
          const [valid] = await connection.query<RowDataPacket[]>(
            'SELECT CAST(? AS DATETIME(3))>TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)) AS valid',
            [String(secrets[0].expires_at).replace('T',' ').replace('Z',''), marginSeconds]);
          if (valid[0]?.valid !== 1) return null;
          const [permissions] = await connection.query<RowDataPacket[]>(
            'SELECT scopes FROM mp_oauth_accounts WHERE id=? AND application_id=? AND environment=? FOR SHARE',
            [secrets[0].account_id, ctx.applicationId, ctx.environment]);
          if (!['read','write','offline_access'].every(value => String(permissions[0]?.scopes).split(' ').includes(value))) {
            throw new MpOAuthError('RECONNECT_REQUIRED');
          }
        }
        try {
          const pair: unknown = JSON.parse(cipher.decrypt(secrets[0].credentials_ciphertext, accountAAD(ctx, secrets[0].seller_id)));
          if (!pair || typeof pair !== 'object' || !('accessToken' in pair) || typeof pair.accessToken !== 'string') throw new Error();
          if (principal && (!pair.accessToken.length || pair.accessToken.length > 8192
            || /[\s\x00-\x1f\x7f]/.test(pair.accessToken))) throw new Error();
          return { accessToken: pair.accessToken, expiresAt: secrets[0].expires_at as string,
            credentialRevision: secrets[0].credential_revision as number, ...(principal ? {
              accountId: secrets[0].account_id as number, bindingId: secrets[0].binding_id as number,
              sellerId: secrets[0].seller_id as string } : {}) };
        } catch { throw new MpOAuthError('CREDENTIAL_UNAVAILABLE'); }
      });
    },

    async prepareRefresh(ctx: OAuthContext): Promise<{ status: 'ready' } | { status: 'prepared'; operationId: string }> {
      if(scoped||historicalOrigin){
        // A fresh credential is a read, not refresh admission. Finish this transaction before
        // acquiring gate X on the slow path: never promote account S -> gate X.
        const ready=await run(ctx,false,async(connection,legacyConfigured)=>{
          if(legacyConfigured)throw new MpOAuthError('LEGACY_REQUIRES_REVIEW');
          const selected=target(ctx);
          const [rows]=await connection.query<BindingRow[]>(`${bindingSelect}${selected.sql} FOR SHARE`,[...scope(ctx),...selected.args]);
          if(!rows.length)throw new MpOAuthError('NOT_FOUND');
          if(Number(rows[0].affected))throw new MpOAuthError(Number(rows[0].impact_review)?'EXCHANGE_REVIEW_REQUIRED':'AUTHORIZATION_BUSY');
          if(statusOf(rows[0])!=='ready')return false;
          if(scoped)await exclusive(connection,ctx,rows[0].seller_id,false);
          return true;
        });
        if(ready)return {status:'ready'};
      }
      return run(ctx, true, async (connection, legacyConfigured) => {
        if (legacyConfigured) throw new MpOAuthError('LEGACY_REQUIRES_REVIEW');
        const selected = target(ctx);
        const [snapshot] = await connection.query<BindingRow[]>(`${bindingSelect}${selected.sql}`, [...scope(ctx), ...selected.args]);
        if (!snapshot.length) throw new MpOAuthError('NOT_FOUND');
        if (scoped) await exclusive(connection, ctx, snapshot[0].seller_id);
        if (Number(snapshot[0].affected)) throw new MpOAuthError(Number(snapshot[0].impact_review) ? 'EXCHANGE_REVIEW_REQUIRED' : 'AUTHORIZATION_BUSY');
        if (statusOf(snapshot[0]) === 'ready') return { status: 'ready' as const }; // No gate, even when another seller is quarantined.
        const gate = await lockGate(connection, ctx);
        const blocked = gateError(gate);
        if (blocked) throw new MpOAuthError(blocked);
        await requireUnaffected(connection, ctx, snapshot[0].seller_id);
        const [rows] = await connection.query<BindingRow[]>(`${bindingSelect}${selected.sql} FOR UPDATE`, [...scope(ctx), ...selected.args]);
        if (!rows.length) throw new MpOAuthError('NOT_FOUND');
        const row = rows[0];
        if (statusOf(row) === 'ready') return { status: 'ready' as const };
        if (row.credential_state === 'review_required') throw new MpOAuthError('EXCHANGE_REVIEW_REQUIRED');
        if (row.credential_state === 'reconnect_required') throw new MpOAuthError('RECONNECT_REQUIRED');
        if (row.credential_state !== 'ready') throw new MpOAuthError('AUTHORIZATION_BUSY');
        if (gate.generation >= 4294967295) throw new MpOAuthError('EXCHANGE_REVIEW_REQUIRED');
        const fence = gate.generation + 1;
        const op = await journal.prepare(connection, ctx, 'refresh', fence, {
          accountId: row.account_id, bindingId: row.id, sellerId: row.seller_id, baseRevision: row.credential_revision,
        });
        await connection.query(
          `UPDATE mp_oauth_exchange_gates SET generation=?,phase='prepared',owner_local_id=?,owner_attempt_id=NULL,
           operation_id=?,deadline_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)),updated_at=UTC_TIMESTAMP(3)
           WHERE application_id=? AND environment=?`, [fence, ctx.localId, op.id, ctx.applicationId, ctx.environment]);
        await connection.query(
          `UPDATE mp_oauth_accounts SET credential_state='refreshing' WHERE id=? AND application_id=? AND environment=? AND credential_revision=?`,
          [row.account_id, ctx.applicationId, ctx.environment, row.credential_revision]);
        return { status: 'prepared' as const, operationId: op.id };
      });
    },

    async dispatchRefresh(ctx: OAuthContext, operationId: string) {
      const result = await run(ctx, true, async connection => {
        const gate = await lockGate(connection, ctx);
        const op = await journal.load(connection, ctx, operationId);
        checkOperationOwner(ctx, gate, op);
        if (op.kind !== 'refresh' || op.state !== 'prepared' || gate.phase !== 'prepared' || !gate.unexpired) throw new MpOAuthError('EXCHANGE_REVIEW_REQUIRED');
        const [accounts] = await connection.query<(AccountRow & { scopes: string; seller_id: string })[]>(
          `SELECT a.id,a.credential_revision,a.credentials_ciphertext,a.scopes,a.seller_id FROM mp_oauth_accounts a
           JOIN mp_oauth_bindings b ON b.account_id=a.id AND b.application_id=a.application_id AND b.environment=a.environment
           WHERE a.id=? AND b.id=? AND b.local_id=? AND b.application_id=? AND b.environment=? FOR UPDATE`,
          [op.account_id, op.binding_id, ...scope(ctx)]);
        if (!accounts.length || accounts[0].credential_revision !== op.base_revision) throw new MpOAuthError('REVISION_CONFLICT');
        const row = accounts[0];
        if (scoped) await exclusive(connection, ctx, row.seller_id);
        let refreshToken: string | undefined;
        let failure: 'CREDENTIAL_UNAVAILABLE' | 'RECONNECT_REQUIRED' | undefined;
        try {
          const pair: unknown = JSON.parse(cipher.decrypt(row.credentials_ciphertext, accountAAD(ctx, row.seller_id)));
          if (!pair || typeof pair !== 'object' || !('refreshToken' in pair) || typeof pair.refreshToken !== 'string' || !pair.refreshToken.length) throw new Error();
          refreshToken = pair.refreshToken;
        } catch { failure = 'CREDENTIAL_UNAVAILABLE'; }
        if (!['read','write','offline_access'].every(scope => row.scopes.split(' ').includes(scope))) failure = 'RECONNECT_REQUIRED';
        if (failure) {
          await journal.finish(connection, op, 'failed_before_dispatch', failure);
          await connection.query("UPDATE mp_oauth_accounts SET credential_state=? WHERE id=? AND application_id=? AND environment=?",
            [failure === 'RECONNECT_REQUIRED' ? 'reconnect_required' : 'review_required', row.id, ctx.applicationId, ctx.environment]);
          await releaseGate(connection, ctx, gate);
          return { failure };
        }
        await journal.dispatched(connection, op);
        await connection.query(
          `UPDATE mp_oauth_exchange_gates SET phase='exchanging',deadline_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)),updated_at=UTC_TIMESTAMP(3)
           WHERE application_id=? AND environment=? AND generation=? AND operation_id=?`,
          [ctx.applicationId, ctx.environment, op.fence, op.id]);
        return { refreshToken: refreshToken!, sellerId: row.seller_id };
      });
      if (result.failure !== undefined) throw new MpOAuthError(result.failure);
      return result;
    },

    retainRefreshResult(ctx: OAuthContext, operationId: string, result: OAuthTokenResult) {
      return retainOperation(ctx, operationId, result);
    },

    async verifyRefreshResult(ctx: OAuthContext, operationId: string, grant: ExchangedOAuthGrant): Promise<void> {
      await operationRun(ctx, operationId, async (connection, gate, op) => {
        checkOperationOwner(ctx, gate, op);
        if (op.kind !== 'refresh' || op.state !== 'result_retained' || gate.phase !== 'exchanging' || !gate.unexpired) throw new MpOAuthError('EXCHANGE_REVIEW_REQUIRED');
        await verifyOperationGrant(connection, ctx, gate, op, grant);
      });
    },

    commitRefresh(ctx: OAuthContext, operationId: string): Promise<void> {
      return operationRun(ctx, operationId, async (connection, gate, op) => {
        if (op.kind !== 'refresh') throw new MpOAuthError('INVALID_INPUT');
        if (op.state === 'committed') return; // Lost commit acknowledgement: local replay is a no-op.
        if (scoped) {
          const [locals]=await connection.query<(RowDataPacket & PetRolloutLocal & {activo:number})[]>(
            'SELECT id,slug,business_type,activo FROM locales WHERE id=? FOR UPDATE',[ctx.localId]);
          assertScopedLocal(locals[0] ?? null);
          await exclusive(connection, ctx, op.seller_id ?? undefined);
        }
        checkOperationOwner(ctx, gate, op);
        if (op.state !== 'result_retained' || !op.verified_at || gate.phase !== 'exchanging' || !gate.unexpired) throw new MpOAuthError('EXCHANGE_REVIEW_REQUIRED');
        const retained = journal.readResult(op);
        if (retained.sellerId !== op.seller_id || retained.environment !== ctx.environment) throw new MpOAuthError('CREDENTIAL_UNAVAILABLE');
        const [accounts] = await connection.query<AccountRow[]>(
          `SELECT a.id,a.credential_revision FROM mp_oauth_accounts a JOIN mp_oauth_bindings b ON b.account_id=a.id
           WHERE a.id=? AND b.id=? AND b.local_id=? AND b.application_id=? AND b.environment=? FOR UPDATE`,
          [op.account_id, op.binding_id, ...scope(ctx)]);
        if (!accounts.length || accounts[0].credential_revision !== op.base_revision) throw new MpOAuthError('REVISION_CONFLICT');
        const encrypted = cipher.encrypt(JSON.stringify({ accessToken: retained.accessToken, refreshToken: retained.refreshToken }), accountAAD(ctx, retained.sellerId));
        const [updated] = await connection.query<ResultSetHeader>(
          `UPDATE mp_oauth_accounts SET credentials_ciphertext=?,scopes=?,credential_revision=credential_revision+1,
           credential_state='ready',credential_updated_at=UTC_TIMESTAMP(3),expires_at=?
           WHERE id=? AND application_id=? AND environment=? AND credential_revision=? AND ?>UTC_TIMESTAMP(3)
             AND EXISTS (SELECT 1 FROM mp_oauth_operations WHERE id=? AND deadline_at>UTC_TIMESTAMP(3))`,
          [encrypted, retained.scopes.join(' '), retained.tokenExpiresAt, op.account_id, ctx.applicationId, ctx.environment,
            op.base_revision, retained.tokenExpiresAt, op.id]);
        if (updated.affectedRows !== 1) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        await journal.finish(connection, op, 'committed', 'pair_rotated', (op.base_revision ?? 0) + 1);
        const [time] = await connection.query<RowDataPacket[]>(
          'SELECT (? > UTC_TIMESTAMP(3) AND deadline_at>UTC_TIMESTAMP(3)) AS usable FROM mp_oauth_operations WHERE id=?', [retained.tokenExpiresAt, op.id]);
        if (!Number(time[0]?.usable)) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        await releaseGate(connection, ctx, gate);
      });
    },

    async failRefresh(ctx: OAuthContext, operationId: string): Promise<void> {
      try {
        await operationRun(ctx, operationId, async (connection, gate, op) => {
          if (['committed','failed_before_dispatch','closed_unconfirmed'].includes(op.state)) return;
          await quarantine(connection, ctx, gate, op, 'refresh_outcome_requires_review');
        });
      } catch { /* Seller impact survives; never infer permission for a blind retry. */ }
    },

    async rejectRefresh(ctx: OAuthContext, operationId: string): Promise<void> {
      await operationRun(ctx, operationId, async (connection, gate, op) => {
        if (op.kind !== 'refresh' || !['dispatched','uncertain'].includes(op.state) || op.result_ciphertext) return;
        await journal.finish(connection, op, 'closed_unconfirmed', 'provider_rejected');
        await connection.query("UPDATE mp_oauth_operations SET impact_scope='none',affected_seller_id=NULL WHERE id=?", [op.id]);
        await connection.query(
          `UPDATE mp_oauth_accounts SET credential_state='reconnect_required'
           WHERE id=? AND application_id=? AND environment=? AND credential_revision=?`,
          [op.account_id, ctx.applicationId, ctx.environment, op.base_revision]);
        if (gate.operation_id === op.id && gate.generation === op.fence) await releaseGate(connection, ctx, gate);
      });
    },

    async receiveAuthorizationSubject(ctx: OAuthContext, attemptId: number, sellerId: string): Promise<void> {
      validateContext(ctx);
      if (!validId(attemptId) || !validMpId(sellerId)) throw new MpOAuthError('INVALID_INPUT');
      const accepted = await operationRun(ctx, await authorizationOperationId(ctx, attemptId), async (connection, gate, op) => {
        if (!['dispatched','uncertain'].includes(op.state)) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        await journal.receiveSubject(connection, op, sellerId);
        if (gate.operation_id !== op.id || gate.generation !== op.fence
          || gate.phase !== 'exchanging' || !gate.unexpired || op.state === 'uncertain') {
          await quarantine(connection, ctx, gate, op, 'late_subject_received');
          return false;
        }
        return true;
      });
      if (!accepted) throw new MpOAuthError('EXCHANGE_REVIEW_REQUIRED');
    },

    /** Sandbox-local diagnostic only; no response data is persisted and uncertain attempts are immutable here. */
    async recordAuthorizationDiagnostic(ctx:OAuthContext,attemptId:number,code:OAuthExchangeDiagnostic):Promise<void>{
      const beforeRetention:readonly OAuthExchangeDiagnostic[]=['token_type_invalid','access_token_invalid','refresh_token_invalid',
        'expires_in_invalid','live_mode_invalid','retention_failed'];
      const afterRetention:readonly OAuthExchangeDiagnostic[]=['environment_mismatch','required_scope_missing',
        'scope_absent','scope_empty','scope_not_string','scope_too_long','scope_too_many','scope_malformed','scope_unsupported',
        'identity_lookup_failed','identity_id_invalid','identity_seller_mismatch','sandbox_site_mismatch',
        'sandbox_test_user_missing','seller_id_mismatch','retained_result_verification_failed','grant_staging_failed',
        'grant_seller_change_blocked','grant_revision_conflict','grant_policy_blocked','grant_attempt_unavailable'];
      if(!validId(attemptId)||(!beforeRetention.includes(code)&&!afterRetention.includes(code)))throw new MpOAuthError('INVALID_INPUT');
      await operationRun(ctx,await authorizationOperationId(ctx,attemptId),async(connection,gate,op)=>{
        checkOperationOwner(ctx,gate,op);
        const permittedState=beforeRetention.includes(code)?op.state==='dispatched':op.state==='result_retained'&&op.result_ciphertext!==null;
        if(op.kind!=='authorization_code'||op.oauth_attempt_id!==attemptId||!permittedState
          ||gate.phase!=='exchanging'||!gate.unexpired)throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        await journal.audit(connection,op,'exchange_diagnostic',code,ctx.userId);
      });
    },

    async recordConfirmationDiagnostic(ctx:OAuthContext,attemptId:number,code:OAuthExchangeDiagnostic):Promise<void>{
      const allowed:readonly OAuthExchangeDiagnostic[]=['confirmation_gate_busy','confirmation_attempt_unavailable',
        'confirmation_exchange_review_required','confirmation_credential_unavailable','confirmation_revision_conflict',
        'confirmation_seller_change_blocked','confirmation_policy_blocked','confirmation_store_failure','confirmation_expired'];
      if(!validId(attemptId)||!allowed.includes(code))throw new MpOAuthError('INVALID_INPUT');
      await run(ctx,true,async connection=>{
        // No gate mutation: diagnostics are allowed only for this actor's still-pending,
        // identity-verified retained authorization, never an uncertain/failed attempt.
        await connection.query(`SELECT generation FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=? FOR SHARE`,
          [ctx.applicationId,ctx.environment]);
        const [attempts]=await connection.query<RowDataPacket[]>(`SELECT id FROM mp_oauth_attempts WHERE id=? AND local_id=?
          AND actor_user_id=? AND application_id=? AND environment=? AND callback_status='awaiting_confirmation'
          AND pending_grant_ciphertext IS NOT NULL FOR UPDATE`,[attemptId,ctx.localId,ctx.userId,ctx.applicationId,ctx.environment]);
        if(attempts.length!==1)throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        const operation=await attemptOperation(connection,ctx,attemptId);
        if(!operation||operation.state!=='result_retained'||!operation.verified_at||!operation.result_ciphertext)throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        await journal.audit(connection,operation,'exchange_diagnostic',code,ctx.userId);
      });
    },

    async retainAuthorizationResult(ctx: OAuthContext, attemptId: number, result: OAuthTokenResult): Promise<void> {
      await retainOperation(ctx, await authorizationOperationId(ctx, attemptId), result);
    },

    async verifyAuthorizationResult(ctx: OAuthContext, attemptId: number, grant: ExchangedOAuthGrant): Promise<void> {
      const id = await authorizationOperationId(ctx, attemptId);
      await operationRun(ctx, id, async (connection, gate, original) => {
        checkOperationOwner(ctx, gate, original);
        let op = original;
        if (op.state === 'dispatched') {
          await journal.retain(connection, op, { ...grant, environment: ctx.environment });
          op = await journal.load(connection, ctx, id);
        }
        // Persist proven subject BEFORE staging can fail on membership/vendor/DB validation.
        await verifyOperationGrant(connection, ctx, gate, op, grant);
      });
    },

    getOAuthStatus(ctx: OAuthContext, attemptId?: number): Promise<OAuthStatus> {
      return run(ctx, true, async (connection, legacyConfigured) => {
        await expireLocalAttempts(connection, ctx);
        if (attemptId !== undefined && !validId(attemptId)) throw new MpOAuthError('INVALID_INPUT');
        const [bindings] = await connection.query<BindingRow[]>(
          `${bindingSelect} AND b.disconnected_at IS NULL`, scope(ctx));
        const attemptSql = `SELECT id, pending_seller_id,
          DATE_FORMAT(confirmation_expires_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS confirmation_expires_at
          FROM mp_oauth_attempts WHERE local_id = ? AND actor_user_id = ? AND application_id = ? AND environment = ?
            AND callback_status = 'awaiting_confirmation' AND confirmation_expires_at > UTC_TIMESTAMP(3)
            ${attemptId === undefined ? '' : 'AND id = ?'}
          ORDER BY id DESC LIMIT 1`;
        const [attempts] = await connection.query<(AttemptRow & { pending_seller_id: string; confirmation_expires_at: string })[]>(
          attemptSql, attemptId === undefined ? [ctx.localId, ctx.userId, ctx.applicationId, ctx.environment]
            : [ctx.localId, ctx.userId, ctx.applicationId, ctx.environment, attemptId]);
        const attempt = attempts[0];
        const [inProgress] = await connection.query<(RowDataPacket & { total: number })[]>(
          `SELECT COUNT(*) AS total FROM mp_oauth_attempts WHERE local_id = ? AND application_id = ? AND environment = ?
            AND ((callback_status='pending' AND expires_at>UTC_TIMESTAMP(3))
              OR (callback_status='exchanging' AND exchange_deadline_at>UTC_TIMESTAMP(3))
              OR (callback_status='awaiting_confirmation' AND confirmation_expires_at>UTC_TIMESTAMP(3)
                AND pending_token_expires_at>UTC_TIMESTAMP(3)))`,
          [ctx.localId, ctx.applicationId, ctx.environment]);
        let commercialAction: OAuthStatus['commercialAction'];
        if(shared){
          const busy=gateError(await lockGate(connection,ctx));
          commercialAction=busy==='AUTHORIZATION_BUSY'?'busy':'review';
          if(!busy&&!legacyConfigured){
            try{
              if(attempt){
                const op=await attemptOperation(connection,ctx,attempt.id);
                if(op?.state==='result_retained'&&op.verified_at&&op.seller_id===attempt.pending_seller_id){
                  await inspectSharedAuthorizationSeller(connection,ctx,attempt.pending_seller_id,op.id);
                  await requireLatestEmission(connection,ctx,op,attempt.pending_seller_id);
                  commercialAction='confirm';
                }
              }else{
                const {sellerId}=await inspectSharedAuthorizationSeller(connection,ctx,undefined);
                commercialAction=Number(inProgress[0]?.total)>0?'busy':sellerId?'reconnect':'link';
              }
            }catch(error){
              if(!(error instanceof MpOAuthError)||!['SELLER_CHANGE_UNAVAILABLE','EXCHANGE_REVIEW_REQUIRED','REVISION_CONFLICT'].includes(error.code))throw error;
            }
          }
        }
        return { binding: bindings.length ? projection(bindings[0]) : null,
          pendingConfirmation: attempt ? { attemptId: attempt.id, sellerId: attempt.pending_seller_id,
            confirmationExpiresAt: attempt.confirmation_expires_at } : null,
          authorizationInProgress: Number(inProgress[0]?.total ?? 0) > 0,
          credentialStatus: !bindings.length ? 'not_linked' : statusOf(bindings[0]),
           legacyTokenConfigured: legacyConfigured, ...(commercialAction?{commercialAction}:{}) };
      });
    },

    getCurrentBinding(ctx: OAuthContext): Promise<OAuthBinding | null> {
      return run(ctx, false, async connection => {
        const [rows] = await connection.query<BindingRow[]>(`${bindingSelect} AND b.disconnected_at IS NULL`, scope(ctx));
        return rows.length ? projection(rows[0]) : null;
      });
    },

    getBindingHistory(ctx: OAuthContext): Promise<OAuthBinding[]> {
      return run(ctx, false, async connection => {
        const [rows] = await connection.query<BindingRow[]>(`${bindingSelect} ORDER BY b.id`, scope(ctx));
        return rows.map(projection);
      });
    },

    getEvents(ctx: OAuthContext) {
      return run(ctx, false, async connection => {
        const [rows] = await connection.query<(RowDataPacket & {
          id: number; bindingId: number; actorUserId: number; type: string; credentialRevision: number; createdAt: string;
        })[]>(
          `SELECT e.id, e.binding_id AS bindingId, e.actor_user_id AS actorUserId,
            e.event_type AS type, e.credential_revision AS credentialRevision,
            DATE_FORMAT(e.created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS createdAt
           FROM mp_oauth_events e JOIN mp_oauth_bindings b
             ON b.id = e.binding_id AND b.local_id = e.local_id AND b.account_id = e.account_id
           WHERE e.local_id = ? AND b.application_id = ? AND b.environment = ? ORDER BY e.id`, scope(ctx));
        return rows.map(row => ({ id: row.id, bindingId: row.bindingId, actorUserId: row.actorUserId,
          type: row.type, credentialRevision: row.credentialRevision, createdAt: row.createdAt }));
      });
    },

    // Only the trusted server-side OAuth service may supply this already-verified grant.
    // expectedRevision is internal concurrency control, not authority supplied by a browser.
    saveVerifiedGrant(ctx: OAuthContext, grant: VerifiedGrant): Promise<OAuthBinding> {
      return run(ctx, true, async (connection, legacyConfigured) => {
        const error = gateError(await lockGate(connection, ctx));
        if (error) throw new MpOAuthError(error);
        await requireUnaffected(connection, ctx, grant.sellerId);
        return persistVerifiedGrant(connection, ctx, grant, legacyConfigured);
      });
    },

    async disconnect(ctx: AdminContext, bindingId: number): Promise<OAuthBinding> {
      if (!validId(bindingId)) throw new MpOAuthError('INVALID_INPUT');
      const binding = await disconnectBinding(ctx,bindingId);
      if (!binding) throw new MpOAuthError('NOT_FOUND');
      return binding;
    },

    disconnectCurrentBinding(ctx: AdminContext): Promise<OAuthBinding | null> {
      return disconnectBinding(ctx);
    },

    // Secret-bearing INTERNAL read, including disconnected history for reconciliation/refresh.
    // NOT a checkout-readiness check and NEVER an HTTP response. Expiry is returned, not bypassed.
    readCredentialsForBinding(ctx: OAuthContext, bindingId: number) {
      return run(ctx, false, async connection => {
        const binding = await bindingById(connection, ctx, bindingId);
        const [rows] = await connection.query<(AccountRow & { scopes: string })[]>(
          `SELECT a.credentials_ciphertext, a.scopes FROM mp_oauth_accounts a
           JOIN mp_oauth_bindings b ON b.account_id = a.id AND b.application_id = a.application_id AND b.environment = a.environment
           WHERE b.id = ? AND b.local_id = ? AND b.application_id = ? AND b.environment = ? FOR SHARE`,
          [bindingId, ...scope(ctx)]);
        if (!rows.length) throw new MpOAuthError('NOT_FOUND');
        try {
          const pair: unknown = JSON.parse(cipher.decrypt(rows[0].credentials_ciphertext, accountAAD(ctx, binding.sellerId)));
          if (!pair || typeof pair !== 'object' || !('accessToken' in pair) || !('refreshToken' in pair)
            || typeof pair.accessToken !== 'string' || typeof pair.refreshToken !== 'string') throw new Error();
          return { accessToken: pair.accessToken, refreshToken: pair.refreshToken,
            scopes: rows[0].scopes.split(' '), binding };
        } catch { throw new MpOAuthError('CREDENTIAL_UNAVAILABLE'); }
      });
    },

    rewrapCredentials(ctx: OAuthContext, bindingId: number, expectedRevision: number): Promise<void> {
      return run(ctx, true, async connection => {
        validateRevision(expectedRevision);
        const blocked = gateError(await lockGate(connection, ctx));
        if (blocked) throw new MpOAuthError(blocked);
        const binding = await bindingById(connection, ctx, bindingId);
        if (scoped) await exclusive(connection, ctx, binding.sellerId);
        await requireUnaffected(connection, ctx, binding.sellerId);
        const [rows] = await connection.query<AccountRow[]>(
          `SELECT a.id, a.credentials_ciphertext, a.credential_revision FROM mp_oauth_accounts a
           JOIN mp_oauth_bindings b ON b.account_id = a.id AND b.application_id = a.application_id AND b.environment = a.environment
           WHERE b.id = ? AND b.local_id = ? AND b.application_id = ? AND b.environment = ? FOR UPDATE`,
          [bindingId, ...scope(ctx)]);
        if (!rows.length) throw new MpOAuthError('NOT_FOUND');
        if (rows[0].credential_revision !== expectedRevision) throw new MpOAuthError('REVISION_CONFLICT');
        let encrypted: string;
        try { encrypted = cipher.rewrap(rows[0].credentials_ciphertext, accountAAD(ctx, binding.sellerId)); }
        catch { throw new MpOAuthError('CREDENTIAL_UNAVAILABLE'); }
        await connection.query(
          `UPDATE mp_oauth_accounts SET credentials_ciphertext = ?, credential_revision = credential_revision + 1
           WHERE id = ? AND application_id = ? AND environment = ? AND credential_revision = ?`,
          [encrypted, binding.accountId, ctx.applicationId, ctx.environment, expectedRevision]);
        // Rewrap does not change token issuance/expiry, nor reconnect a disconnected binding.
        await event(connection, ctx, binding, 'key_rotated', expectedRevision + 1);
      });
    },

    createAttempt(ctx: OAuthContext, redirectUri: string) {
      return run(ctx, true, async (connection, legacyConfigured) => {
        if (legacyConfigured) throw new MpOAuthError('LEGACY_REQUIRES_REVIEW');
        if (scoped && !shared) await exclusive(connection, ctx, undefined, true, true);
        await expireLocalAttempts(connection, ctx);
        if(shared){
          const blocked=gateError(await lockGate(connection,ctx));
          if(blocked)throw new MpOAuthError(blocked);
          await inspectSharedAuthorizationSeller(connection,ctx,undefined);
        }
        const [inProgress] = await connection.query<RowDataPacket[]>(
          `SELECT id FROM mp_oauth_attempts WHERE local_id = ? AND application_id = ? AND environment = ?
            AND ((callback_status='pending' AND expires_at>UTC_TIMESTAMP(3))
              OR (callback_status='exchanging' AND exchange_deadline_at>UTC_TIMESTAMP(3))
              OR (callback_status='awaiting_confirmation' AND confirmation_expires_at>UTC_TIMESTAMP(3)
                AND pending_token_expires_at>UTC_TIMESTAMP(3)))
           LIMIT 1 FOR UPDATE`, scope(ctx));
        if (inProgress.length) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        let url: URL;
        try { url = new URL(redirectUri); } catch { throw new MpOAuthError('INVALID_INPUT'); }
        if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
          || redirectUri.length > 2048 || !/^[\x21-\x7e]+$/.test(redirectUri)) throw new MpOAuthError('INVALID_INPUT');
        const state = randomBytes(32).toString('base64url');
        const hash = stateHash(state);
        const verifier = randomBytes(32).toString('base64url');
        const encrypted = cipher.encrypt(verifier, attemptAAD(ctx, hash));
        const [insert] = await connection.query<ResultSetHeader>(
          `INSERT INTO mp_oauth_attempts (local_id, actor_user_id, application_id, environment, state_hash,
           verifier_ciphertext, redirect_uri, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3), TIMESTAMPADD(SECOND, 600, UTC_TIMESTAMP(3)))`,
          [ctx.localId, ctx.userId, ctx.applicationId, ctx.environment, hash, encrypted, redirectUri]);
        const [rows] = await connection.query<AttemptRow[]>(
          "SELECT id, DATE_FORMAT(expires_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS expires_at FROM mp_oauth_attempts WHERE id = ? AND local_id = ?",
          [insert.insertId, ctx.localId]);
        return { attemptId: insert.insertId, state, codeChallenge: createHash('sha256').update(verifier, 'utf8').digest('base64url'),
          codeChallengeMethod: 'S256' as const, expiresAt: rows[0].expires_at };
      });
    },

    // Public OAuth callback carries no JWT. State is a 256-bit, single-use capability; the
    // attempt's server-created tenant/actor/app/environment are returned only after DB lookup.
    async claimCallback(applicationId: string, environment: OAuthContext['environment'], state: string,expectedRedirectUri?:string): Promise<OAuthCallbackClaim> {
      if (!validMpId(applicationId) || !['test', 'production'].includes(environment)) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
      const hash = stateHash(state);
      let lookup: PoolConnection | undefined;
      let ctx: OAuthContext;
      try {
        lookup = await db.getConnection();
        const [rows] = await lookup.query<AttemptRow[]>(
          `SELECT local_id,actor_user_id,redirect_uri FROM mp_oauth_attempts
           WHERE application_id=? AND environment=? AND state_hash=?`, [applicationId, environment, hash]);
        if (!rows.length||(expectedRedirectUri!==undefined&&rows[0].redirect_uri!==expectedRedirectUri)) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        ctx = { localId: rows[0].local_id, userId: rows[0].actor_user_id, applicationId, environment };
      } catch (error: unknown) {
        throw error instanceof MpOAuthError ? error : new MpOAuthError('PERSISTENCE_UNAVAILABLE');
      } finally { lookup?.release(); }
      const result = await run(ctx, true, async (connection,legacyConfigured) => {
        if ((commercial||shared) && legacyConfigured) throw new MpOAuthError('LEGACY_REQUIRES_REVIEW');
        if (scoped && !shared) await exclusive(connection, ctx, undefined, true, true);
        const gate = await lockGate(connection, ctx);
        const [rows] = await connection.query<AttemptRow[]>(
          `SELECT id,state_hash,verifier_ciphertext,redirect_uri
           FROM mp_oauth_attempts WHERE application_id = ? AND environment = ? AND state_hash = ?
             AND local_id=? AND actor_user_id=? AND callback_status='pending' AND consumed_at IS NULL
             AND expires_at>UTC_TIMESTAMP(3) FOR UPDATE`, [applicationId, environment, hash, ctx.localId, ctx.userId]);
        if (!rows.length) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        const row = rows[0];
        if(expectedRedirectUri!==undefined&&row.redirect_uri!==expectedRedirectUri)throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        const blocked = gateError(gate);
        if (blocked) {
          // No remote call started. Consume this queued callback, without touching the other owner.
          await clearAttempt(connection, ctx, row.id);
          return { blocked };
        }
        if (gate.generation >= 4294967295) return { blocked: 'EXCHANGE_REVIEW_REQUIRED' as const };
        if(shared)await inspectSharedAuthorizationSeller(connection,ctx,undefined);
        let codeVerifier: string;
        try { codeVerifier = cipher.decrypt(row.verifier_ciphertext, attemptAAD(ctx, hash)); }
        catch { throw new MpOAuthError('CREDENTIAL_UNAVAILABLE'); }
        const fence = gate.generation + 1;
        const operation = await journal.prepare(connection, ctx, 'authorization_code', fence, { attemptId: row.id });
        await journal.dispatched(connection, operation);
        await connection.query(
          `UPDATE mp_oauth_exchange_gates SET generation=?,phase='exchanging',owner_local_id=?,owner_attempt_id=?,
           operation_id=?,deadline_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)),updated_at=UTC_TIMESTAMP(3)
           WHERE application_id=? AND environment=?`, [fence, ctx.localId, row.id, operation.id, applicationId, environment]);
        const [updated] = await connection.query<ResultSetHeader>(
          `UPDATE mp_oauth_attempts SET callback_status='exchanging',consumed_at=UTC_TIMESTAMP(3),
           exchange_fence=?,exchange_deadline_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3))
           WHERE id = ? AND local_id = ? AND callback_status = 'pending' AND consumed_at IS NULL
             AND expires_at > UTC_TIMESTAMP(3)`, [fence, row.id, ctx.localId]);
        if (updated.affectedRows !== 1) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        return { attemptId: row.id, context: ctx, codeVerifier, redirectUri: row.redirect_uri };
      });
      if (result.blocked !== undefined) throw new MpOAuthError(result.blocked);
      return result;
    },

    // A valid provider denial consumes the same one-time state without storing provider text.
    async rejectCallback(applicationId: string, environment: OAuthContext['environment'], state: string,
      status: 'denied' | 'failed' = 'denied',expectedRedirectUri?:string): Promise<{ attemptId: number; context: OAuthContext }> {
      if (!validMpId(applicationId) || !['test', 'production'].includes(environment)) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
      const hash = stateHash(state);
      const reject = async (connection: PoolConnection) => {
        const [rows] = await connection.query<AttemptRow[]>(
          `SELECT id, local_id, actor_user_id,redirect_uri FROM mp_oauth_attempts
           WHERE application_id = ? AND environment = ? AND state_hash = ? AND callback_status = 'pending'
             AND consumed_at IS NULL AND expires_at > UTC_TIMESTAMP(3) FOR UPDATE`,
          [applicationId, environment, hash]);
        if (!rows.length || !validId(rows[0].local_id) || !validId(rows[0].actor_user_id)
          ||(expectedRedirectUri!==undefined&&rows[0].redirect_uri!==expectedRedirectUri)) {
          throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        }
        const row = rows[0];
        const [updated] = await connection.query<ResultSetHeader>(
          `UPDATE mp_oauth_attempts SET callback_status = ?, consumed_at = UTC_TIMESTAMP(3), verifier_ciphertext = ''
           WHERE id = ? AND local_id = ? AND callback_status = 'pending' AND consumed_at IS NULL`,
          [status, row.id, row.local_id]);
        if (updated.affectedRows !== 1) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        return { attemptId: row.id, context: { localId: row.local_id, userId: row.actor_user_id,
          applicationId, environment } };
      };
      let connection: PoolConnection | undefined;
      try {
        connection = await db.getConnection();
        if (scoped) {
          // Resolve state without locking an attempt before its local. Recheck the full state under local X.
          const [refs] = await connection.query<AttemptRow[]>(`SELECT local_id,actor_user_id FROM mp_oauth_attempts
            WHERE application_id=? AND environment=? AND state_hash=?`, [applicationId, environment, hash]);
          if (refs.length !== 1) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
          const ctx = { localId: refs[0].local_id, userId: refs[0].actor_user_id, applicationId, environment };
          connection.release(); connection = undefined;
          return await run(ctx, true, reject);
        }
        await connection.beginTransaction();
        const result = await reject(connection);
        await connection.commit();
        return result;
      } catch (error: unknown) {
        try { await connection?.rollback(); } catch { /* Keep sanitized callback failure. */ }
        throw error instanceof MpOAuthError ? error : new MpOAuthError('PERSISTENCE_UNAVAILABLE');
      } finally { connection?.release(); }
    },

    async stageCallbackGrant(ctx: OAuthContext, attemptId: number, grant: ExchangedOAuthGrant): Promise<void> {
      const duplicate = await run(ctx, true, async (connection, legacyConfigured) => {
        if (!validId(attemptId)) throw new MpOAuthError('INVALID_INPUT');
        const scopes = validateExchangedGrant(grant);
        if (legacyConfigured) throw new MpOAuthError('LEGACY_REQUIRES_REVIEW');
        if (scoped && !shared) await exclusive(connection, ctx, grant.sellerId);
        const gate = await lockGate(connection, ctx);
        const [rows] = await connection.query<AttemptRow[]>(
          `SELECT id,state_hash,callback_status,exchange_fence,
            DATE_FORMAT(TIMESTAMPADD(SECOND,?,consumed_at),'%Y-%m-%d %H:%i:%s.%f') AS token_expires_at,
            (exchange_deadline_at>UTC_TIMESTAMP(3) AND TIMESTAMPADD(SECOND,?,consumed_at)>UTC_TIMESTAMP(3)) AS usable
           FROM mp_oauth_attempts
           WHERE id = ? AND local_id = ? AND actor_user_id = ? AND application_id = ? AND environment = ?
             AND callback_status = 'exchanging' AND consumed_at IS NOT NULL FOR UPDATE`,
          [grant.expiresInSeconds, grant.expiresInSeconds, attemptId, ctx.localId, ctx.userId, ctx.applicationId, ctx.environment]);
        if (!rows.length || !Buffer.isBuffer(rows[0].state_hash) || !Number(rows[0].usable)
          || gate.phase !== 'exchanging' || !gate.unexpired || !ownsGate(gate, ctx, rows[0])) {
          throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        }
        if (!gate.operation_id) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        let operation = await journal.load(connection, ctx, gate.operation_id);
        if (operation.state === 'dispatched') await journal.retain(connection, operation, { ...grant, environment: ctx.environment });
        operation = await journal.load(connection, ctx, gate.operation_id);
        await verifyOperationGrant(connection, ctx, gate, operation, grant);
        await requireLatestEmission(connection, ctx, operation, grant.sellerId);
        if(shared){
          operation=await journal.load(connection,ctx,operation.id);
          if(await closeVerifiedDuplicate(connection,ctx,gate,operation,attemptId,grant.sellerId))return true;
          await inspectSharedAuthorizationSeller(connection,ctx,grant.sellerId,operation.id);
        }
        const [history] = await connection.query<BindingRow[]>(`${bindingSelect} ORDER BY b.id DESC LIMIT 1`, scope(ctx));
        if (history.length && history[0].seller_id !== grant.sellerId) throw new MpOAuthError('SELLER_CHANGE_UNAVAILABLE');
        const [accounts] = await connection.query<AccountRow[]>(
          `SELECT id, credential_revision FROM mp_oauth_accounts
           WHERE application_id = ? AND environment = ? AND seller_id = ? FOR SHARE`,
          [ctx.applicationId, ctx.environment, grant.sellerId]);
        const expectedRevision = accounts[0]?.credential_revision ?? 0;
        const pending = cipher.encrypt(JSON.stringify({ accessToken: grant.accessToken,
          refreshToken: grant.refreshToken, expectedRevision, scopes, expiresInSeconds: grant.expiresInSeconds,
          tokenExpiresAt: rows[0].token_expires_at }),
        pendingGrantAAD(ctx, attemptId, rows[0].state_hash, grant.sellerId, gate.generation));
        const [updated] = await connection.query<ResultSetHeader>(
          `UPDATE mp_oauth_attempts SET callback_status = 'awaiting_confirmation', verifier_ciphertext = '',
           pending_grant_ciphertext = ?, pending_seller_id = ?, pending_scopes = ?, pending_expires_in = ?,
           pending_token_expires_at=?,confirmation_expires_at=LEAST(TIMESTAMPADD(SECOND,600,UTC_TIMESTAMP(3)),?)
           WHERE id=? AND local_id=? AND actor_user_id=? AND callback_status='exchanging' AND exchange_fence=?
             AND exchange_deadline_at>UTC_TIMESTAMP(3) AND ?>UTC_TIMESTAMP(3)`,
          [pending, grant.sellerId, scopes, grant.expiresInSeconds, rows[0].token_expires_at, rows[0].token_expires_at,
            attemptId, ctx.localId, ctx.userId, gate.generation, rows[0].token_expires_at]);
        if (updated.affectedRows !== 1) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        // Confirmation is seller-scoped and fenced by operation + revision, not a global mutex.
        await releaseGate(connection, ctx, gate);
        return false;
      });
      if(duplicate)throw new MpOAuthError('SELLER_CHANGE_UNAVAILABLE');
    },

    async failCallback(ctx: OAuthContext, attemptId: number): Promise<void> {
      if (!validId(attemptId)) return;
      try {
        if(shared){
          const id=await authorizationOperationId(ctx,attemptId);
          await operationRun(ctx,id,async(connection,gate,op)=>{
            if(gate.operation_id!==op.id||gate.generation!==op.fence||gate.owner_local_id!==ctx.localId
              ||gate.owner_attempt_id!==attemptId)return;
            await quarantine(connection,ctx,gate,op,'authorization_interrupted');
            await clearAttempt(connection,ctx,attemptId);
          });
          return;
        }
        await run(ctx, true, async connection => {
          const gate = await lockGate(connection, ctx);
          const [rows] = await connection.query<AttemptRow[]>(
            `SELECT id,exchange_fence,callback_status FROM mp_oauth_attempts WHERE id=? AND local_id=? AND actor_user_id=?
             AND application_id=? AND environment=? AND callback_status='exchanging' FOR UPDATE`,
            [attemptId, ctx.localId, ctx.userId, ctx.applicationId, ctx.environment]);
          if (!rows.length) return; // Preserve a committed staged grant if its commit acknowledgement was lost.
          await closeAttemptGate(connection, ctx, rows[0], gate);
          await clearAttempt(connection, ctx, attemptId);
        });
      } catch { /* The mutex can expire; the journal still fences known sellers. */ }
    },

    async confirmCallback(ctx: OAuthContext, attemptId: number,expectedRedirectUri?:string): Promise<
      { status: 'confirmed'; binding: OAuthBinding } | { status: 'blocked'; code: string }
    > {
      const result = await run(ctx, true, async (connection, legacyConfigured) => {
        if (!validId(attemptId)) throw new MpOAuthError('INVALID_INPUT');
        await expireLocalAttempts(connection, ctx);
        const gate = await lockGate(connection, ctx);
        const [rows] = await connection.query<AttemptRow[]>(
          `SELECT id, state_hash, pending_grant_ciphertext, pending_seller_id, pending_scopes,redirect_uri,
             pending_expires_in,callback_status,exchange_fence,
             DATE_FORMAT(pending_token_expires_at,'%Y-%m-%d %H:%i:%s.%f') AS pending_token_expires_at,
             DATE_FORMAT(confirmation_expires_at,'%Y-%m-%d %H:%i:%s.%f') AS confirmation_expires_at
           FROM mp_oauth_attempts WHERE id = ? AND local_id = ? AND actor_user_id = ?
             AND application_id = ? AND environment = ? AND callback_status = 'awaiting_confirmation'
             AND confirmation_expires_at>UTC_TIMESTAMP(3) AND pending_token_expires_at>UTC_TIMESTAMP(3) FOR UPDATE`,
          [attemptId, ctx.localId, ctx.userId, ctx.applicationId, ctx.environment]);
        if (!rows.length) return { status: 'blocked' as const, code: 'ATTEMPT_UNAVAILABLE' };
        const row = rows[0];
        if(expectedRedirectUri!==undefined&&row.redirect_uri!==expectedRedirectUri)return{status:'blocked' as const,code:'ATTEMPT_UNAVAILABLE'};
        // An exclusivity/scope rejection must NOT discard a retained pair via block()/journal.finish.
        if (scoped && !shared) await exclusive(connection, ctx, row.pending_seller_id ?? undefined);
        const pendingCiphertext = row.pending_grant_ciphertext;
        const sellerId = row.pending_seller_id;
        const pendingScopes = row.pending_scopes;
        const expiresInSeconds = row.pending_expires_in;
        const tokenExpiresAt = row.pending_token_expires_at;
        const confirmationExpiresAt = row.confirmation_expires_at;
        if (!Buffer.isBuffer(row.state_hash) || typeof pendingCiphertext !== 'string'
          || typeof sellerId !== 'string' || typeof pendingScopes !== 'string'
          || typeof expiresInSeconds !== 'number' || expiresInSeconds < 1
          || typeof tokenExpiresAt !== 'string' || typeof confirmationExpiresAt !== 'string') throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        let diagnosticOperation:OAuthOperation|null|undefined;
        const block = async (code: string) => {
          await auditConfirmationDiagnostic(connection,ctx,diagnosticOperation,code);
          await closeAttemptGate(connection, ctx, row, gate);
          await clearAttempt(connection, ctx, attemptId);
          return { status: 'blocked' as const, code };
        };
        // Do not commit ahead of an in-flight token exchange whose seller may still be unknown.
        const busy = gateError(gate);
        if (busy) {
          try{diagnosticOperation=await attemptOperation(connection,ctx,attemptId);}catch{/* no diagnostic if no owned journal row */}
          await auditConfirmationDiagnostic(connection,ctx,diagnosticOperation,busy);
          return { status: 'blocked' as const, code: busy };
        }
        const operation = await attemptOperation(connection, ctx, attemptId);
        diagnosticOperation=operation;
        if (!operation || operation.actor_user_id !== ctx.userId || operation.fence !== row.exchange_fence) return block('ATTEMPT_UNAVAILABLE');
        try { await requireLatestEmission(connection, ctx, operation, sellerId); }
        catch (error: unknown) {
          if (error instanceof MpOAuthError && error.code === 'REVISION_CONFLICT') return block(error.code);
          throw error;
        }
        if (operation.state !== 'result_retained' || !operation.verified_at) return block('ATTEMPT_UNAVAILABLE');
        if (legacyConfigured) return block('LEGACY_REQUIRES_REVIEW');
        const recovery = shared ? await inspectSharedAuthorizationSeller(connection,ctx,sellerId,operation.id) : undefined;
        if(shared && (operation.seller_id!==sellerId||operation.affected_seller_id!==sellerId
          ||journal.readResult(operation).sellerId!==sellerId))throw new MpOAuthError('SELLER_CHANGE_UNAVAILABLE');
        let staged: unknown;
        try {
          staged = JSON.parse(cipher.decrypt(pendingCiphertext,
            pendingGrantAAD(ctx, attemptId, row.state_hash, sellerId, operation.fence)));
        } catch { return block('CREDENTIAL_UNAVAILABLE'); }
        if (!staged || typeof staged !== 'object' || !('accessToken' in staged) || !('refreshToken' in staged)
          || !('expectedRevision' in staged) || !('scopes' in staged) || !('expiresInSeconds' in staged) || !('tokenExpiresAt' in staged)
          || typeof staged.accessToken !== 'string' || typeof staged.refreshToken !== 'string'
          || typeof staged.expectedRevision !== 'number' || !Number.isInteger(staged.expectedRevision)
          || typeof staged.scopes !== 'string' || staged.scopes !== pendingScopes
          || typeof staged.expiresInSeconds !== 'number' || staged.expiresInSeconds !== expiresInSeconds
          || staged.tokenExpiresAt !== tokenExpiresAt
          || expiresInSeconds < 1 || !pendingScopes.split(' ').includes('offline_access')) {
          return block('CREDENTIAL_UNAVAILABLE');
        }
        const grant: VerifiedGrant = { sellerId, accessToken: staged.accessToken,
          refreshToken: staged.refreshToken, expectedRevision: staged.expectedRevision,
          scopes: pendingScopes.split(' '), expiresInSeconds };
        let binding: OAuthBinding;
        try { binding = await persistVerifiedGrant(connection, ctx, grant, legacyConfigured, { tokenExpiresAt, confirmationExpiresAt }); }
        catch (error: unknown) {
          if (error instanceof MpOAuthError && ['SELLER_CHANGE_UNAVAILABLE', 'REVISION_CONFLICT', 'LEGACY_REQUIRES_REVIEW', 'ATTEMPT_UNAVAILABLE'].includes(error.code)) {
            return block(error.code);
          }
          if (error instanceof MpOAuthError && error.code === 'INVALID_INPUT') return block('CREDENTIAL_UNAVAILABLE');
          throw error;
        }
        const [updated] = await connection.query<ResultSetHeader>(
          `UPDATE mp_oauth_attempts SET callback_status = 'confirmed', confirmed_at = UTC_TIMESTAMP(3),
            pending_grant_ciphertext = NULL, pending_seller_id = NULL, pending_scopes = NULL,
            pending_expires_in=NULL,confirmation_expires_at=NULL,pending_token_expires_at=NULL
            WHERE id=? AND local_id=? AND actor_user_id=? AND callback_status='awaiting_confirmation'
              AND exchange_fence=? AND confirmation_expires_at>UTC_TIMESTAMP(3) AND pending_token_expires_at>UTC_TIMESTAMP(3)`,
          [attemptId, ctx.localId, ctx.userId, operation.fence]);
        if (updated.affectedRows !== 1) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        await journal.finish(connection, operation, 'committed', 'admin_confirmed', binding.credentialRevision,
          { accountId: binding.accountId, bindingId: binding.id, sellerId: binding.sellerId, baseRevision: grant.expectedRevision });
        if(recovery)await resolveRejectedDuplicates(connection,ctx,operation,sellerId,recovery.rejected);
        else await recoverOlderImpacts(connection, ctx, operation, sellerId);
        return { status: 'confirmed' as const, binding };
      });
      if (result.status === 'blocked' && result.code === 'ATTEMPT_UNAVAILABLE') throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
      return result;
    },

    consumeAttempt(ctx: OAuthContext, state: string) {
      return run(ctx, true, async connection => {
        const hash = stateHash(state);
        const [rows] = await connection.query<AttemptRow[]>(
          `SELECT id, verifier_ciphertext, redirect_uri FROM mp_oauth_attempts
           WHERE local_id = ? AND actor_user_id = ? AND application_id = ? AND environment = ?
             AND state_hash = ? AND consumed_at IS NULL AND expires_at > UTC_TIMESTAMP(3) FOR UPDATE`,
          [ctx.localId, ctx.userId, ctx.applicationId, ctx.environment, hash]);
        if (!rows.length) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        let codeVerifier: string;
        try { codeVerifier = cipher.decrypt(rows[0].verifier_ciphertext, attemptAAD(ctx, hash)); }
        catch { throw new MpOAuthError('CREDENTIAL_UNAVAILABLE'); }
        const [updated] = await connection.query<ResultSetHeader>(
          `UPDATE mp_oauth_attempts SET consumed_at = UTC_TIMESTAMP(3)
           WHERE id = ? AND local_id = ? AND consumed_at IS NULL AND expires_at > UTC_TIMESTAMP(3)`,
          [rows[0].id, ctx.localId]);
        if (updated.affectedRows !== 1) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        return { attemptId: rows[0].id, codeVerifier, redirectUri: rows[0].redirect_uri };
      });
    },
  };
}
