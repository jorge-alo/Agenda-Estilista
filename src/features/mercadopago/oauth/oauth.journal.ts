import { randomUUID } from 'node:crypto';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { CredentialCipher } from './credentialCipher';
import { MpOAuthError, type OAuthActorContext as OAuthContext, type OAuthTokenResult } from './oauth.types';

export interface OAuthOperation extends RowDataPacket {
  id: string; application_id: string; environment: OAuthContext['environment']; local_id: number; actor_user_id: number | null;
  kind: 'authorization_code' | 'refresh'; state: string; fence: number; account_id: number | null;
  binding_id: number | null; oauth_attempt_id: number | null; base_revision: number | null;
  seller_id: string | null; result_ciphertext: string | null; token_expires_at: string | null;
  verified_at: string | null; live: number;
  impact_scope: 'none' | 'unknown' | 'seller'; affected_seller_id: string | null;
  association_status: 'unresolved' | 'complete' | 'legacy_unresolved';
  principal_kind?: 'admin' | 'pet_financial_operation';
  financial_operation_id?: string | null;
  financial_purpose?: 'creation' | 'reconciliation' | null;
}

export function createOAuthJournal(cipher: CredentialCipher) {
  function aad(row: OAuthOperation): string {
    const legacy = `operation:${row.application_id}:${row.environment}:${row.local_id}:${row.actor_user_id}:${row.id}:${row.fence}:${row.kind}:${row.account_id}:${row.base_revision}`;
    return row.principal_kind === 'pet_financial_operation'
      ? `financial:${row.financial_operation_id}:${row.financial_purpose}:${row.binding_id}:${legacy}` : legacy;
  }
  async function audit(connection: PoolConnection, row: OAuthOperation,
    event: string, reason: string, actorId: number | null = null): Promise<void> {
    await connection.query(
      `INSERT INTO mp_oauth_operation_events(operation_id,actor_user_id,event_type,reason_code,fence,created_at)
       VALUES (?,?,?,?,?,UTC_TIMESTAMP(3))`, [row.id, actorId, event, reason, row.fence]);
  }
  async function load(connection: PoolConnection, ctx: OAuthContext, id: string): Promise<OAuthOperation> {
    const [rows] = await connection.query<OAuthOperation[]>(
      `SELECT *,DATE_FORMAT(token_expires_at,'%Y-%m-%d %H:%i:%s.%f') AS token_expires_at,
        (deadline_at>UTC_TIMESTAMP(3)) AS live FROM mp_oauth_operations
       WHERE id=? AND application_id=? AND environment=? FOR UPDATE`, [id, ctx.applicationId, ctx.environment]);
    if (!rows.length) throw new MpOAuthError('NOT_FOUND');
    return rows[0];
  }
  async function hasNewerRecovery(connection: PoolConnection, row: OAuthOperation, sellerId: string | null): Promise<boolean> {
    const [recovery] = await connection.query<RowDataPacket[]>(
      `SELECT id FROM mp_oauth_operations WHERE application_id=? AND environment=? AND kind='authorization_code'
       AND state='committed' AND seller_id=? AND fence>? LIMIT 1 FOR SHARE`,
      [row.application_id, row.environment, sellerId, row.fence]);
    return recovery.length > 0;
  }
  return {
    audit, load,
    async receiveSubject(connection: PoolConnection, row: OAuthOperation, sellerId: string) {
      if (row.seller_id !== null) {
        if (row.seller_id !== sellerId) throw new MpOAuthError('CREDENTIAL_UNAVAILABLE');
        return; // Already recorded, possibly resolved: never reactivate a resolved impact.
      }
      const recovered = await hasNewerRecovery(connection, row, sellerId);
      const [updated] = await connection.query<ResultSetHeader>(
        `UPDATE mp_oauth_operations SET seller_id=?,impact_scope=IF(?,'none','seller'),affected_seller_id=IF(?,NULL,?)
         WHERE id=? AND kind='authorization_code' AND state IN ('dispatched','uncertain') AND dispatched_at IS NOT NULL`,
        [sellerId, recovered, recovered, sellerId, row.id]);
      if (updated.affectedRows !== 1) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
      // No verified_at, grant/ciphertext, AAD fields, revision or binding changes.
      await audit(connection, row, 'subject_received', 'token_response_user_id');
    },
    async prepare(connection: PoolConnection, ctx: OAuthContext, kind: OAuthOperation['kind'], fence: number,
      target: { accountId?: number; bindingId?: number; attemptId?: number; sellerId?: string; baseRevision?: number }) {
      const id = randomUUID();
      await connection.query(
        `INSERT INTO mp_oauth_operations(id,application_id,environment,local_id,actor_user_id,kind,state,fence,
            account_id,binding_id,oauth_attempt_id,seller_id,base_revision,impact_scope,affected_seller_id,
            principal_kind,financial_operation_id,financial_purpose,prepared_at,deadline_at)
          VALUES (?,?,?,?,?,?,'prepared',?,?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3),TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)))`,
        [id, ctx.applicationId, ctx.environment, ctx.localId, ctx.userId, kind, fence,
          target.accountId ?? null, target.bindingId ?? null, target.attemptId ?? null,
          target.sellerId ?? null, target.baseRevision ?? null, kind === 'refresh' ? 'seller' : 'unknown',
          kind === 'refresh' ? target.sellerId : null,
          'principal' in ctx ? ctx.principal : 'admin',
          'principal' in ctx ? ctx.financialOperationId : null, 'principal' in ctx ? ctx.purpose : null]);
      const row = await load(connection, ctx, id);
      await audit(connection, row, 'prepared', 'authorized_demand', ctx.userId);
      return row;
    },
    async dispatched(connection: PoolConnection, row: OAuthOperation) {
      await connection.query(
        `UPDATE mp_oauth_operations SET state='dispatched',dispatched_at=UTC_TIMESTAMP(3),
         deadline_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)) WHERE id=? AND state='prepared'`, [row.id]);
      await audit(connection, row, 'dispatched', 'single_dispatch', row.actor_user_id);
    },
    async retain(connection: PoolConnection, row: OAuthOperation, result: OAuthTokenResult) {
      const [time] = await connection.query<RowDataPacket[]>(
        `SELECT DATE_FORMAT(TIMESTAMPADD(SECOND,?,dispatched_at),'%Y-%m-%d %H:%i:%s.%f') AS expires
         FROM mp_oauth_operations WHERE id=? AND dispatched_at IS NOT NULL`, [result.expiresInSeconds, row.id]);
      if (!time.length) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
      const encrypted = cipher.encrypt(JSON.stringify({ ...result, tokenExpiresAt: time[0].expires }), aad(row));
      const recovered = await hasNewerRecovery(connection, row, row.kind === 'refresh' ? row.seller_id : result.sellerId);
      await connection.query(
        `UPDATE mp_oauth_operations SET state=IF(state='uncertain','uncertain','result_retained'),result_ciphertext=?,
          result_received_at=UTC_TIMESTAMP(3),token_expires_at=?,seller_id=IF(kind='authorization_code',?,seller_id),
          impact_scope=IF(?,'none','seller'),affected_seller_id=IF(?,NULL,IF(kind='refresh',seller_id,?))
          WHERE id=? AND state IN ('dispatched','uncertain')`,
        [encrypted, time[0].expires, result.sellerId, recovered, recovered, result.sellerId, row.id]);
      // seller_id is evidence from the token response, not /users/me verification, and is outside AAD.
      // A recovered old operation may retain evidence but must never reactivate its resolved impact.
      await audit(connection, row, 'result_retained', 'encrypted_response');
    },
    readResult(row: OAuthOperation): OAuthTokenResult & { tokenExpiresAt: string } {
      try {
        if (!row.result_ciphertext) throw new Error();
        const result = JSON.parse(cipher.decrypt(row.result_ciphertext, aad(row))) as OAuthTokenResult & { tokenExpiresAt: string };
        if (result.tokenExpiresAt !== row.token_expires_at || typeof result.accessToken !== 'string'
          || typeof result.refreshToken !== 'string' || !Array.isArray(result.scopes)) throw new Error();
        return result;
      } catch { throw new MpOAuthError('CREDENTIAL_UNAVAILABLE'); }
    },
    async verified(connection: PoolConnection, row: OAuthOperation, sellerId: string) {
      if (row.verified_at && row.impact_scope === 'seller' && row.affected_seller_id === sellerId) return;
      // Do not mutate account_id/base_revision: they pin the live envelope AAD until purge.
      await connection.query(
        `UPDATE mp_oauth_operations SET verified_at=COALESCE(verified_at,UTC_TIMESTAMP(3)),
         impact_scope='seller',affected_seller_id=? WHERE id=? AND state IN ('result_retained','uncertain')
         AND result_ciphertext IS NOT NULL`, [sellerId, row.id]);
      await audit(connection, row, 'verified', 'provider_identity');
    },
    async finish(connection: PoolConnection, row: OAuthOperation, state: 'committed' | 'failed_before_dispatch' | 'closed_unconfirmed',
      reason: string, revision?: number, association?: { accountId: number; bindingId: number; sellerId: string; baseRevision: number }) {
      if (['committed','failed_before_dispatch','closed_unconfirmed'].includes(row.state)) return;
      if (state === 'committed') {
        const accountId = association?.accountId ?? row.account_id;
        const bindingId = association?.bindingId ?? row.binding_id;
        const sellerId = association?.sellerId ?? row.seller_id;
        const baseRevision = association?.baseRevision ?? row.base_revision;
        // Authenticate the old envelope BEFORE atomically replacing AAD-dependent metadata + purging.
        const retained = this.readResult(row);
        if (!row.verified_at || !accountId || !bindingId || sellerId !== retained.sellerId || baseRevision === null
          || revision !== baseRevision + 1) throw new MpOAuthError('CREDENTIAL_UNAVAILABLE');
        await connection.query(
          `UPDATE mp_oauth_operations SET state='committed',account_id=?,binding_id=?,seller_id=?,base_revision=?,
           result_revision=?,association_status='complete',result_ciphertext=NULL,impact_scope='none',
           affected_seller_id=NULL,finished_at=UTC_TIMESTAMP(3) WHERE id=?`,
          [accountId, bindingId, sellerId, baseRevision, revision, row.id]);
      } else {
        // A discarded, completed remote authorization may still have affected its old credential.
         // Expiry alone never clears seller impact; a newer confirmed authorization can resolve it.
        const retainedSeller = row.verified_at && row.result_ciphertext ? this.readResult(row).sellerId : row.seller_id;
        let accountId = row.account_id;
        let bindingId = row.binding_id;
        let baseRevision = row.base_revision;
        if (state === 'closed_unconfirmed' && retainedSeller && row.kind === 'authorization_code') {
          const [accounts] = await connection.query<RowDataPacket[]>(
            'SELECT id,credential_revision FROM mp_oauth_accounts WHERE application_id=? AND environment=? AND seller_id=? FOR SHARE',
            [row.application_id, row.environment, retainedSeller]);
          if (accounts.length) {
            accountId = accounts[0].id as number;
            baseRevision = accounts[0].credential_revision as number;
            const [bindings] = await connection.query<RowDataPacket[]>(
              `SELECT id FROM mp_oauth_bindings WHERE local_id=? AND account_id=? AND application_id=? AND environment=?
               ORDER BY id DESC LIMIT 1 FOR SHARE`, [row.local_id, accountId, row.application_id, row.environment]);
            bindingId = bindings.length ? bindings[0].id as number : null;
          }
        }
        await connection.query(
          `UPDATE mp_oauth_operations SET state=?,account_id=?,binding_id=?,base_revision=?,seller_id=COALESCE(seller_id,?),result_ciphertext=NULL,
           finished_at=UTC_TIMESTAMP(3),impact_scope=IF(?='failed_before_dispatch' AND dispatched_at IS NULL,'none',impact_scope),
           affected_seller_id=IF(?='failed_before_dispatch' AND dispatched_at IS NULL,NULL,affected_seller_id) WHERE id=?`,
          [state, accountId, bindingId, baseRevision, retainedSeller, state, state, row.id]);
      }
      await audit(connection, row, state, reason, row.actor_user_id);
    },
    async uncertain(connection: PoolConnection, row: OAuthOperation, reason: string) {
      if (!['prepared','dispatched','result_retained'].includes(row.state)) return;
      await connection.query("UPDATE mp_oauth_operations SET state='uncertain' WHERE id=?", [row.id]);
      if (row.kind === 'refresh' && row.account_id !== null) {
        await connection.query(
          `UPDATE mp_oauth_accounts SET credential_state='review_required'
           WHERE id=? AND application_id=? AND environment=? AND credential_revision=?`,
          [row.account_id, row.application_id, row.environment, row.base_revision]);
      }
      await audit(connection, row, 'uncertain', reason);
    },
  };
}
