import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { CredentialCipher } from './credentialCipher';
import { MpOAuthError, validateContext, validId, validMpId, type ExchangedOAuthGrant, type OAuthBinding,
  type OAuthCallbackClaim, type OAuthContext, type OAuthStatus, type VerifiedGrant } from './oauth.types';

interface BindingRow extends RowDataPacket {
  id: number; account_id: number; application_id: string; environment: OAuthContext['environment'];
  seller_id: string; credential_revision: number; connected_at: string; disconnected_at: string | null;
  expires_at: string;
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
  generation: number; phase: 'idle' | 'exchanging' | 'awaiting_confirmation' | 'uncertain';
  owner_local_id: number | null; owner_attempt_id: number | null; unexpired: number;
}

const bindingSelect = `SELECT b.id, b.account_id, b.application_id, b.environment, a.seller_id,
  a.credential_revision, DATE_FORMAT(b.connected_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS connected_at,
  DATE_FORMAT(b.disconnected_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS disconnected_at,
  DATE_FORMAT(a.expires_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS expires_at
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
function accountAAD(ctx: OAuthContext, sellerId: string): string {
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
    || !grant.scopes.every(value => typeof value === 'string' && /^[a-z][a-z0-9_:.-]{0,63}$/.test(value))
    || !grant.scopes.includes('offline_access')) throw new MpOAuthError('INVALID_INPUT');
  const scopes = [...new Set(grant.scopes)].sort().join(' ');
  if (scopes.length > 2048) throw new MpOAuthError('INVALID_INPUT');
  return scopes;
}
function stateHash(state: string): Buffer {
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
    || !grant.scopes.every(value => typeof value === 'string' && /^[a-z][a-z0-9_:.-]{0,63}$/.test(value))
    || !grant.scopes.includes('offline_access')) throw new MpOAuthError('INVALID_INPUT');
  const scopes = [...new Set(grant.scopes)].sort().join(' ');
  if (scopes.length > 2048) throw new MpOAuthError('INVALID_INPUT');
  return scopes;
}

// Dormant internal store: no HTTP/OAuth exchanges, DB singleton, dotenv, schedulers or payment readers.
// All public methods verify a current admin membership; shared grants are never listed globally.
export function createMpOAuthStore(db: Pick<Pool, 'getConnection'>, cipher: CredentialCipher) {
  async function run<T>(ctx: OAuthContext, write: boolean,
    action: (connection: PoolConnection, legacyConfigured: boolean) => Promise<T>): Promise<T> {
    validateContext(ctx);
    let connection: PoolConnection | undefined;
    try {
      connection = await db.getConnection();
      await connection.beginTransaction();
      // Same serialization point for binding admission/disconnection; no external I/O under locks.
      const [locals] = await connection.query<RowDataPacket[]>(
        `SELECT id, (mp_access_token IS NOT NULL AND LENGTH(TRIM(mp_access_token)) > 0) AS legacy_configured
         FROM locales WHERE id = ? ${write ? 'FOR UPDATE' : 'FOR SHARE'}`, [ctx.localId]);
      const [actors] = await connection.query<RowDataPacket[]>(
        "SELECT id FROM usuarios WHERE id = ? AND local_id = ? AND rol = 'admin' AND activo = 1 FOR SHARE", [ctx.userId, ctx.localId]);
      if (!locals.length || !actors.length) throw new MpOAuthError('NOT_AUTHORIZED');
      const result = await action(connection, Number(locals[0].legacy_configured) === 1);
      await connection.commit();
      return result;
    } catch (error: unknown) {
      try { await connection?.rollback(); } catch { /* Preserve sanitized failure only. */ }
      // No SQL, crypto error cause, tokens, headers or original DB object cross this boundary.
      throw error instanceof MpOAuthError ? error : new MpOAuthError('PERSISTENCE_UNAVAILABLE');
    } finally { connection?.release(); }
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
  // Never hold SQL locks during HTTP. An uncertain exchange is NOT an expiring lease.
  async function lockGate(connection: PoolConnection, ctx: OAuthContext): Promise<GateRow> {
    await connection.query(
      `INSERT INTO mp_oauth_exchange_gates (application_id,environment,updated_at) VALUES (?,?,UTC_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE generation=generation`, [ctx.applicationId, ctx.environment]);
    const [rows] = await connection.query<GateRow[]>(
      `SELECT generation,phase,owner_local_id,owner_attempt_id,(deadline_at>UTC_TIMESTAMP(3)) AS unexpired
       FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=? FOR UPDATE`,
      [ctx.applicationId, ctx.environment]);
    const gate = rows[0];
    // Only a completed, staged exchange may expire safely. No remote call is still outstanding.
    if (gate.phase === 'awaiting_confirmation' && !gate.unexpired) {
      await releaseGate(connection, ctx, gate);
      return { ...gate, phase: 'idle', owner_local_id: null, owner_attempt_id: null };
    }
    return gate;
  }

  async function releaseGate(connection: PoolConnection, ctx: OAuthContext, gate: GateRow): Promise<void> {
    await connection.query(
      `UPDATE mp_oauth_exchange_gates SET phase='idle',owner_local_id=NULL,owner_attempt_id=NULL,
       deadline_at=NULL,updated_at=UTC_TIMESTAMP(3) WHERE application_id=? AND environment=? AND generation=?`,
      [ctx.applicationId, ctx.environment, gate.generation]);
  }

  function gateError(gate: GateRow): 'AUTHORIZATION_BUSY' | 'EXCHANGE_REVIEW_REQUIRED' | null {
    if (gate.phase === 'idle') return null;
    if (gate.phase === 'uncertain' || (gate.phase === 'exchanging' && !gate.unexpired)) return 'EXCHANGE_REVIEW_REQUIRED';
    return 'AUTHORIZATION_BUSY';
  }

  function ownsGate(gate: GateRow, ctx: OAuthContext, row: Pick<AttemptRow, 'id' | 'exchange_fence'>): boolean {
    return gate.owner_local_id === ctx.localId && gate.owner_attempt_id === row.id
      && gate.generation === row.exchange_fence;
  }

  async function closeAttemptGate(connection: PoolConnection, ctx: OAuthContext, row: AttemptRow, gate: GateRow) {
    if (!ownsGate(gate, ctx, row)) return;
    if (gate.phase === 'awaiting_confirmation') await releaseGate(connection, ctx, gate);
    else if (gate.phase === 'exchanging') {
      await connection.query(
        `UPDATE mp_oauth_exchange_gates SET phase='uncertain',updated_at=UTC_TIMESTAMP(3)
         WHERE application_id=? AND environment=? AND generation=? AND owner_local_id=? AND owner_attempt_id=?`,
        [ctx.applicationId, ctx.environment, gate.generation, ctx.localId, row.id]);
    }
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
           (confirmation_expires_at<=UTC_TIMESTAMP(3) OR pending_token_expires_at<=UTC_TIMESTAMP(3)))
       ) FOR UPDATE`, scope(ctx));
    for (const row of rows) {
      await closeAttemptGate(connection, ctx, row, gate);
      await clearAttempt(connection, ctx, row.id);
    }
  }

  async function persistVerifiedGrant(connection: PoolConnection, ctx: OAuthContext, grant: VerifiedGrant,
    legacyConfigured: boolean, clock?: { tokenExpiresAt: string; confirmationExpiresAt: string }): Promise<OAuthBinding> {
    const scopes = validateGrant(grant);
    if (legacyConfigured) throw new MpOAuthError('LEGACY_REQUIRES_REVIEW');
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
        `UPDATE mp_oauth_accounts SET credentials_ciphertext = ?, scopes = ?, credential_revision = ?,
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

  return {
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
        return { binding: bindings.length ? projection(bindings[0]) : null,
          pendingConfirmation: attempt ? { attemptId: attempt.id, sellerId: attempt.pending_seller_id,
            confirmationExpiresAt: attempt.confirmation_expires_at } : null,
          authorizationInProgress: Number(inProgress[0]?.total ?? 0) > 0,
          legacyTokenConfigured: legacyConfigured };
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
        return persistVerifiedGrant(connection, ctx, grant, legacyConfigured);
      });
    },

    disconnect(ctx: OAuthContext, bindingId: number): Promise<OAuthBinding> {
      return run(ctx, true, async connection => {
        const binding = await bindingById(connection, ctx, bindingId);
        if (binding.disconnectedAt !== null) return binding;
        await connection.query(
          'UPDATE mp_oauth_bindings SET disconnected_at = UTC_TIMESTAMP(3) WHERE id = ? AND local_id = ? AND disconnected_at IS NULL',
          [bindingId, ctx.localId]);
        await event(connection, ctx, binding, 'disconnected', binding.credentialRevision);
        return bindingById(connection, ctx, bindingId);
      });
    },

    disconnectCurrentBinding(ctx: OAuthContext): Promise<OAuthBinding | null> {
      return run(ctx, true, async connection => {
        const gate = await lockGate(connection, ctx);
        const [rows] = await connection.query<BindingRow[]>(
          `${bindingSelect} AND b.disconnected_at IS NULL FOR UPDATE`, scope(ctx));
        if (!rows.length) return null;
        const binding = projection(rows[0]);
        const [attempts] = await connection.query<AttemptRow[]>(
          `SELECT id,exchange_fence,callback_status FROM mp_oauth_attempts
           WHERE local_id=? AND application_id=? AND environment=?
           AND callback_status IN ('pending','exchanging','awaiting_confirmation') FOR UPDATE`, scope(ctx));
        for (const attempt of attempts) {
          await closeAttemptGate(connection, ctx, attempt, gate);
          await clearAttempt(connection, ctx, attempt.id);
        }
        const [updated] = await connection.query<ResultSetHeader>(
          `UPDATE mp_oauth_bindings SET disconnected_at = UTC_TIMESTAMP(3)
           WHERE id = ? AND local_id = ? AND disconnected_at IS NULL`, [binding.id, ctx.localId]);
        if (updated.affectedRows !== 1) throw new MpOAuthError('REVISION_CONFLICT');
        await event(connection, ctx, binding, 'disconnected', binding.credentialRevision);
        return bindingById(connection, ctx, binding.id);
      });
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
        const binding = await bindingById(connection, ctx, bindingId);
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
        await expireLocalAttempts(connection, ctx);
        const error = gateError(await lockGate(connection, ctx));
        if (error) throw new MpOAuthError(error);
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
    async claimCallback(applicationId: string, environment: OAuthContext['environment'], state: string): Promise<OAuthCallbackClaim> {
      if (!validMpId(applicationId) || !['test', 'production'].includes(environment)) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
      const hash = stateHash(state);
      let lookup: PoolConnection | undefined;
      let ctx: OAuthContext;
      try {
        lookup = await db.getConnection();
        const [rows] = await lookup.query<AttemptRow[]>(
          `SELECT local_id,actor_user_id FROM mp_oauth_attempts
           WHERE application_id=? AND environment=? AND state_hash=?`, [applicationId, environment, hash]);
        if (!rows.length) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        ctx = { localId: rows[0].local_id, userId: rows[0].actor_user_id, applicationId, environment };
      } catch (error: unknown) {
        throw error instanceof MpOAuthError ? error : new MpOAuthError('PERSISTENCE_UNAVAILABLE');
      } finally { lookup?.release(); }
      const result = await run(ctx, true, async connection => {
        const gate = await lockGate(connection, ctx);
        const [rows] = await connection.query<AttemptRow[]>(
          `SELECT id,state_hash,verifier_ciphertext,redirect_uri
           FROM mp_oauth_attempts WHERE application_id = ? AND environment = ? AND state_hash = ?
             AND local_id=? AND actor_user_id=? AND callback_status='pending' AND consumed_at IS NULL
             AND expires_at>UTC_TIMESTAMP(3) FOR UPDATE`, [applicationId, environment, hash, ctx.localId, ctx.userId]);
        if (!rows.length) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        const row = rows[0];
        const blocked = gateError(gate);
        if (blocked) {
          // No remote call started. Consume this queued callback, without touching the other owner.
          await clearAttempt(connection, ctx, row.id);
          return { blocked };
        }
        if (gate.generation >= 4294967295) return { blocked: 'EXCHANGE_REVIEW_REQUIRED' as const };
        let codeVerifier: string;
        try { codeVerifier = cipher.decrypt(row.verifier_ciphertext, attemptAAD(ctx, hash)); }
        catch { throw new MpOAuthError('CREDENTIAL_UNAVAILABLE'); }
        const fence = gate.generation + 1;
        await connection.query(
          `UPDATE mp_oauth_exchange_gates SET generation=?,phase='exchanging',owner_local_id=?,owner_attempt_id=?,
           deadline_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)),updated_at=UTC_TIMESTAMP(3)
           WHERE application_id=? AND environment=?`, [fence, ctx.localId, row.id, applicationId, environment]);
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
      status: 'denied' | 'failed' = 'denied'): Promise<{ attemptId: number; context: OAuthContext }> {
      if (!validMpId(applicationId) || !['test', 'production'].includes(environment)) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
      const hash = stateHash(state);
      let connection: PoolConnection | undefined;
      try {
        connection = await db.getConnection();
        await connection.beginTransaction();
        const [rows] = await connection.query<AttemptRow[]>(
          `SELECT id, local_id, actor_user_id FROM mp_oauth_attempts
           WHERE application_id = ? AND environment = ? AND state_hash = ? AND callback_status = 'pending'
             AND consumed_at IS NULL AND expires_at > UTC_TIMESTAMP(3) FOR UPDATE`,
          [applicationId, environment, hash]);
        if (!rows.length || !validId(rows[0].local_id) || !validId(rows[0].actor_user_id)) {
          throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        }
        const row = rows[0];
        const [updated] = await connection.query<ResultSetHeader>(
          `UPDATE mp_oauth_attempts SET callback_status = ?, consumed_at = UTC_TIMESTAMP(3), verifier_ciphertext = ''
           WHERE id = ? AND local_id = ? AND callback_status = 'pending' AND consumed_at IS NULL`,
          [status, row.id, row.local_id]);
        if (updated.affectedRows !== 1) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        await connection.commit();
        return { attemptId: row.id, context: { localId: row.local_id, userId: row.actor_user_id,
          applicationId, environment } };
      } catch (error: unknown) {
        try { await connection?.rollback(); } catch { /* Keep sanitized callback failure. */ }
        throw error instanceof MpOAuthError ? error : new MpOAuthError('PERSISTENCE_UNAVAILABLE');
      } finally { connection?.release(); }
    },

    async stageCallbackGrant(ctx: OAuthContext, attemptId: number, grant: ExchangedOAuthGrant): Promise<void> {
      await run(ctx, true, async (connection, legacyConfigured) => {
        if (!validId(attemptId)) throw new MpOAuthError('INVALID_INPUT');
        const scopes = validateExchangedGrant(grant);
        if (legacyConfigured) throw new MpOAuthError('LEGACY_REQUIRES_REVIEW');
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
        await connection.query(
          `UPDATE mp_oauth_exchange_gates g JOIN mp_oauth_attempts a ON a.id=? AND a.local_id=?
           SET g.phase='awaiting_confirmation',g.deadline_at=a.confirmation_expires_at,g.updated_at=UTC_TIMESTAMP(3)
           WHERE g.application_id=? AND g.environment=? AND g.generation=? AND g.owner_attempt_id=a.id
             AND g.owner_local_id=a.local_id`, [attemptId, ctx.localId, ctx.applicationId, ctx.environment, gate.generation]);
      });
    },

    async failCallback(ctx: OAuthContext, attemptId: number): Promise<void> {
      if (!validId(attemptId)) return;
      try {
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
      } catch { /* Leave the durable gate closed; never infer a safe retry from local cleanup failure. */ }
    },

    async confirmCallback(ctx: OAuthContext, attemptId: number): Promise<
      { status: 'confirmed'; binding: OAuthBinding } | { status: 'blocked'; code: string }
    > {
      const result = await run(ctx, true, async (connection, legacyConfigured) => {
        if (!validId(attemptId)) throw new MpOAuthError('INVALID_INPUT');
        await expireLocalAttempts(connection, ctx);
        const gate = await lockGate(connection, ctx);
        const [rows] = await connection.query<AttemptRow[]>(
          `SELECT id, state_hash, pending_grant_ciphertext, pending_seller_id, pending_scopes,
             pending_expires_in,callback_status,exchange_fence,
             DATE_FORMAT(pending_token_expires_at,'%Y-%m-%d %H:%i:%s.%f') AS pending_token_expires_at,
             DATE_FORMAT(confirmation_expires_at,'%Y-%m-%d %H:%i:%s.%f') AS confirmation_expires_at
           FROM mp_oauth_attempts WHERE id = ? AND local_id = ? AND actor_user_id = ?
             AND application_id = ? AND environment = ? AND callback_status = 'awaiting_confirmation'
             AND confirmation_expires_at>UTC_TIMESTAMP(3) AND pending_token_expires_at>UTC_TIMESTAMP(3) FOR UPDATE`,
          [attemptId, ctx.localId, ctx.userId, ctx.applicationId, ctx.environment]);
        if (!rows.length) return { status: 'blocked' as const, code: 'ATTEMPT_UNAVAILABLE' };
        const row = rows[0];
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
        const block = async (code: string) => {
          await closeAttemptGate(connection, ctx, row, gate);
          await clearAttempt(connection, ctx, attemptId);
          return { status: 'blocked' as const, code };
        };
        if (gate.phase !== 'awaiting_confirmation' || !gate.unexpired || !ownsGate(gate, ctx, row)) {
          return block('ATTEMPT_UNAVAILABLE');
        }
        if (legacyConfigured) return block('LEGACY_REQUIRES_REVIEW');
        let staged: unknown;
        try {
          staged = JSON.parse(cipher.decrypt(pendingCiphertext,
            pendingGrantAAD(ctx, attemptId, row.state_hash, sellerId, gate.generation)));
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
          [attemptId, ctx.localId, ctx.userId, gate.generation]);
        if (updated.affectedRows !== 1) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
        await releaseGate(connection, ctx, gate);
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
