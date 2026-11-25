import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { CredentialCipher } from './credentialCipher';
import { MpOAuthError, validateContext, validId, validMpId, type OAuthBinding, type OAuthContext, type VerifiedGrant } from './oauth.types';

interface BindingRow extends RowDataPacket {
  id: number; account_id: number; application_id: string; environment: OAuthContext['environment'];
  seller_id: string; credential_revision: number; connected_at: string; disconnected_at: string | null;
  expires_at: string;
}
interface AccountRow extends RowDataPacket {
  id: number; credential_revision: number; credentials_ciphertext: string;
}
interface AttemptRow extends RowDataPacket {
  id: number; verifier_ciphertext: string; redirect_uri: string; expires_at: string;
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

  return {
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

    // Only a future trusted OAuth orchestrator may supply this already-verified grant.
    // expectedRevision is internal concurrency control, not authority supplied by a browser.
    saveVerifiedGrant(ctx: OAuthContext, grant: VerifiedGrant): Promise<OAuthBinding> {
      return run(ctx, true, async (connection, legacyConfigured) => {
        const scopes = validateGrant(grant);
        if (legacyConfigured) throw new MpOAuthError('LEGACY_REQUIRES_REVIEW');
        const [history] = await connection.query<BindingRow[]>(`${bindingSelect} ORDER BY b.id DESC LIMIT 1`, scope(ctx));
        // 1A cannot prove financial closure. Even a disconnected local cannot change seller yet.
        if (history.length && history[0].seller_id !== grant.sellerId) throw new MpOAuthError('SELLER_CHANGE_UNAVAILABLE');
        const [accounts] = await connection.query<AccountRow[]>(
          `SELECT id, credential_revision, credentials_ciphertext FROM mp_oauth_accounts
           WHERE application_id = ? AND environment = ? AND seller_id = ? FOR UPDATE`,
          [ctx.applicationId, ctx.environment, grant.sellerId]);
        const current = accounts[0];
        if ((current?.credential_revision ?? 0) !== grant.expectedRevision) throw new MpOAuthError('REVISION_CONFLICT');
        const encrypted = cipher.encrypt(JSON.stringify({ accessToken: grant.accessToken, refreshToken: grant.refreshToken }),
          accountAAD(ctx, grant.sellerId));
        const revision = grant.expectedRevision + 1;
        let accountId: number;
        if (current) {
          accountId = current.id;
          const [update] = await connection.query<ResultSetHeader>(
            `UPDATE mp_oauth_accounts SET credentials_ciphertext = ?, scopes = ?, credential_revision = ?,
             credential_updated_at = UTC_TIMESTAMP(3), expires_at = TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(3))
             WHERE id = ? AND application_id = ? AND environment = ? AND seller_id = ? AND credential_revision = ?`,
            [encrypted, scopes, revision, grant.expiresInSeconds, accountId, ctx.applicationId, ctx.environment,
              grant.sellerId, grant.expectedRevision]);
          if (update.affectedRows !== 1) throw new MpOAuthError('REVISION_CONFLICT');
        } else {
          try {
            const [insert] = await connection.query<ResultSetHeader>(
              `INSERT INTO mp_oauth_accounts (application_id, environment, seller_id, credentials_ciphertext,
               scopes, credential_revision, credential_updated_at, expires_at, created_at)
               VALUES (?, ?, ?, ?, ?, 1, UTC_TIMESTAMP(3), TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(3)), UTC_TIMESTAMP(3))`,
              [ctx.applicationId, ctx.environment, grant.sellerId, encrypted, scopes, grant.expiresInSeconds]);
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
      return run(ctx, true, async connection => {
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
          "SELECT DATE_FORMAT(expires_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS expires_at FROM mp_oauth_attempts WHERE id = ? AND local_id = ?",
          [insert.insertId, ctx.localId]);
        return { state, codeChallenge: createHash('sha256').update(verifier, 'utf8').digest('base64url'),
          codeChallengeMethod: 'S256' as const, expiresAt: rows[0].expires_at };
      });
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
