import type { Pool, RowDataPacket } from 'mysql2/promise';
import { accountAAD } from '../../mercadopago/oauth/oauth.store';
import { assertExclusiveOAuthSeller, isCommercialOAuthLocal } from '../../mercadopago/oauth/oauth.rollout';
import { MpOAuthError } from '../../mercadopago/oauth/oauth.types';
import { hasRequiredOAuthScopes } from '../../mercadopago/oauth/oauth.scopes';
import { resolveSupervisedCommercial } from './commercial.configuration';

type Blocker='CONFIGURATION'|'LOCAL_IDENTITY'|'ADMIN_UNAVAILABLE'|'LEGACY_TOKEN'|'SELLER_CONFLICT'
  |'EXCHANGE_GATE'|'ACTIVE_ATTEMPT'|'BINDING_NOT_READY'|'HISTORICAL_SCOPE_CONFLICT'|'DATABASE_UNAVAILABLE';

/** Sanitized, read-only snapshot. No gate acquisition, cleanup, HTTP or evidence mutation. */
export async function inspectCommercialPreflight(db:Pick<Pool,'getConnection'>,env:Readonly<Record<string,string|undefined>>) {
  const result=(blockers:Blocker[])=>({status:blockers.length?'NO_GO' as const:'GO' as const,blockers});
  let configuration:ReturnType<typeof resolveSupervisedCommercial>;
  try { configuration=resolveSupervisedCommercial(env); } catch { return result(['CONFIGURATION']); }
  if (!configuration) return result(['CONFIGURATION']);
  const {oauthScope:scope,cipher,webhookSecret}=configuration;
  const {localId,applicationId,environment,sellerId}=scope;
  const blockers:Blocker[]=[];
  if(!webhookSecret)blockers.push('CONFIGURATION');
  let connection:Awaited<ReturnType<Pool['getConnection']>>|undefined;
  try {
    connection=await db.getConnection();
    await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await connection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    const [locals]=await connection.query<(RowDataPacket & {id:number;slug:string;business_type:string})[]>(
      `SELECT id,slug,business_type,activo,(mp_access_token IS NOT NULL AND LENGTH(TRIM(mp_access_token))>0) AS legacy_configured
      FROM locales WHERE id=?`,[localId]);
    if (!isCommercialOAuthLocal(locals[0],scope) || locals[0]?.activo!==1) blockers.push('LOCAL_IDENTITY');
    if (locals[0]?.legacy_configured===1) blockers.push('LEGACY_TOKEN');
    const [admins]=await connection.query<RowDataPacket[]>("SELECT id FROM usuarios WHERE local_id=? AND rol='admin' AND activo=1 LIMIT 1",[localId]);
    if (!admins.length) blockers.push('ADMIN_UNAVAILABLE');
    try { await assertExclusiveOAuthSeller(connection,scope,sellerId,false); }
    catch(error){if(!(error instanceof MpOAuthError && error.code==='SELLER_CHANGE_UNAVAILABLE'))throw error;blockers.push('SELLER_CONFLICT');}
    const [gates]=await connection.query<RowDataPacket[]>(`SELECT generation FROM mp_oauth_exchange_gates
      WHERE application_id=? AND environment=? AND phase<>'idle'`,[applicationId,environment]);
    if(gates.length) blockers.push('EXCHANGE_GATE');
    const [attempts]=await connection.query<RowDataPacket[]>(`SELECT id FROM mp_oauth_attempts WHERE application_id=? AND environment=? AND (
      (callback_status='pending' AND expires_at>UTC_TIMESTAMP(3))
      OR (callback_status='exchanging' AND exchange_deadline_at>UTC_TIMESTAMP(3))
      OR (callback_status='awaiting_confirmation' AND confirmation_expires_at>UTC_TIMESTAMP(3) AND pending_token_expires_at>UTC_TIMESTAMP(3))) LIMIT 1`,
    [applicationId,environment]);
    if(attempts.length) blockers.push('ACTIVE_ATTEMPT');
    const [foreignObligations]=await connection.query<RowDataPacket[]>(`SELECT id FROM pet_booking_operations
      WHERE local_id=? AND deposit_required=1 AND create_admitted_at IS NOT NULL
      AND NOT (application_id <=> ? AND environment <=> ? AND seller_id <=> ?) LIMIT 1`,[localId,applicationId,environment,sellerId]);
    if(foreignObligations.length) blockers.push('HISTORICAL_SCOPE_CONFLICT');
    const [rows]=await connection.query<RowDataPacket[]>(`SELECT a.credentials_ciphertext,a.scopes FROM mp_oauth_bindings b
      JOIN mp_oauth_accounts a ON a.id=b.account_id AND a.application_id=b.application_id AND a.environment=b.environment
      WHERE b.local_id=? AND b.application_id=? AND b.environment=? AND b.disconnected_at IS NULL AND a.seller_id=?
      AND a.credential_state='ready' AND a.expires_at>UTC_TIMESTAMP(3) AND NOT EXISTS (SELECT 1 FROM mp_oauth_operations o
        WHERE o.application_id=a.application_id AND o.environment=a.environment AND o.impact_scope='seller' AND o.affected_seller_id=a.seller_id)`,
    [localId,applicationId,environment,sellerId]);
    let usable=false;
    if(rows.length===1 && hasRequiredOAuthScopes(String(rows[0].scopes).split(' '))) {
      try {
        const pair=JSON.parse(cipher.decrypt(rows[0].credentials_ciphertext,accountAAD(scope,sellerId))) as Record<string,unknown>;
        usable=[pair?.accessToken,pair?.refreshToken].every(x=>typeof x==='string'&&x.length>0&&x.length<=8192&&!/[\s\x00-\x1f\x7f]/.test(x));
      } catch {/* Unusable envelope; don't detail why. */}
    }
    if(!usable) blockers.push('BINDING_NOT_READY');
    await connection.commit();
    return result(blockers);
  } catch {
    try { await connection?.rollback(); } catch {/* sanitized */}
    return result(['DATABASE_UNAVAILABLE']);
  } finally { connection?.release(); }
}
