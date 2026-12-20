import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { isPetRolloutLocal, type PetRolloutLocal } from '../../pet/shared/rolloutScope';
import { MpOAuthError, validMpId, type MpEnvironment, type OAuthActorContext } from './oauth.types';
import type { PetCommercialAvailability } from '../../pet/shared/commercialAvailability';

export type OAuthRolloutEnvironment = Readonly<Record<string, string | undefined>>;
export interface CommercialOAuthScope {
  readonly localId: number;
  readonly slug: string;
  readonly applicationId: string;
  readonly environment: MpEnvironment;
  readonly sellerId: string;
}

export interface SharedCommercialOAuthScope {
  readonly applicationId: string;
  readonly environment: MpEnvironment;
  readonly availability: PetCommercialAvailability;
}

export const duplicateSellerRejection = 'duplicate_owner_verified';

export function isCommercialOAuthLocal(local: PetRolloutLocal | null | undefined, scope: CommercialOAuthScope): boolean {
  return local?.id===scope.localId && local.slug===scope.slug && local.business_type==='PET_GROOMING';
}

export function assertOAuthRolloutLocal(local: PetRolloutLocal | null | undefined, env: OAuthRolloutEnvironment): void {
  if (!isPetRolloutLocal(local, env)) throw new MpOAuthError('NOT_AUTHORIZED');
}

/** Admissions own local -> actor/origin -> gate, acquired before account locks.
 * Gate-free readers use READ COMMITTED with their own account S-locked and no foreign-row locks.
 * History counts too: unlink does not make a remotely shared rotating credential exclusive.
 * OAuth authorization is independent of the financial manifest and money flags.
 * Only pre-exchange admission may discover a seller; credential consumers require one. */
export async function assertExclusiveOAuthSeller(connection: Pick<PoolConnection,'query'>, ctx: Pick<OAuthActorContext,'localId'|'applicationId'|'environment'>,
  sellerId?: string, locking=true, allowDiscovery=false): Promise<string|undefined> {
  return (await checkSeller(connection,ctx,sellerId,locking,allowDiscovery,false)).sellerId;
}

/** Only the interactive authorization-code flow can consume a verified duplicate rejection. */
export function inspectSharedAuthorizationSeller(connection: PoolConnection, ctx: OAuthActorContext,
  sellerId: string|undefined, operationId?: string) {
  return checkSeller(connection,ctx,sellerId,true,sellerId===undefined,true,operationId);
}

async function checkSeller(connection: Pick<PoolConnection,'query'>, ctx: Pick<OAuthActorContext,'localId'|'applicationId'|'environment'>,
  sellerId: string|undefined, locking: boolean, allowDiscovery: boolean, shared: boolean, operationId?: string):
  Promise<{sellerId?: string; rejected: string[]}> {
  const lock=locking?'FOR SHARE':'';
  const [history] = await connection.query<RowDataPacket[]>(`SELECT a.seller_id,b.id,b.account_id,b.disconnected_at,
    DATE_FORMAT(b.connected_at,'%Y-%m-%d %H:%i:%s.%f') AS connected_at FROM mp_oauth_bindings b
    JOIN mp_oauth_accounts a ON a.id=b.account_id AND a.application_id=b.application_id AND a.environment=b.environment
    WHERE b.local_id=? AND b.application_id=? AND b.environment=? ORDER BY b.id DESC LIMIT 1 ${lock}`,
    [ctx.localId, ctx.applicationId, ctx.environment]);
  const expected = history.length ? history[0].seller_id : sellerId;
  // No identity exists before the first code exchange. This does not assert exclusivity;
  // staging and confirmation must check the concrete, provider-verified seller.
  if (!history.length && sellerId === undefined && allowDiscovery) return {rejected:[]};
  if (!validMpId(expected) || (sellerId !== undefined && sellerId !== expected)
    || (history.length && history[0].seller_id !== expected)) throw new MpOAuthError('SELLER_CHANGE_UNAVAILABLE');
  const [foreign] = await connection.query<RowDataPacket[]>(`SELECT b.id FROM mp_oauth_bindings b
    JOIN mp_oauth_accounts a ON a.id=b.account_id AND a.application_id=b.application_id AND a.environment=b.environment
    WHERE b.application_id=? AND b.environment=? AND a.seller_id=? AND b.local_id<>? LIMIT 1 ${lock}`,
    [ctx.applicationId, ctx.environment, expected, ctx.localId]);
  if (foreign.length) throw new MpOAuthError('SELLER_CHANGE_UNAVAILABLE');
  // A dispatched authorization can own/affect a seller even before a binding is confirmed.
  // Admissions use current locking reads under the gate; readers never supersede a retained result.
  const binding=history[0];
  const [historyElsewhere] = await connection.query<RowDataPacket[]>(`SELECT o.id, o.impact_scope, o.affected_seller_id,
      (o.kind='authorization_code' AND o.principal_kind='admin' AND o.state='closed_unconfirmed'
        AND o.seller_id=? AND o.result_received_at IS NOT NULL AND o.verified_at IS NOT NULL AND o.finished_at IS NOT NULL
        AND o.oauth_attempt_id IS NOT NULL AND o.account_id=? AND o.binding_id IS NULL AND o.dispatched_at>=? AND EXISTS (
          SELECT 1 FROM mp_oauth_operation_events e WHERE e.operation_id=o.id AND e.fence=o.fence
            AND e.actor_user_id=o.actor_user_id AND e.event_type='closed_unconfirmed' AND e.reason_code=?)) AS rejected,
      (o.impact_scope='none' AND EXISTS (
        SELECT 1 FROM mp_oauth_operation_events e JOIN mp_oauth_operations r
          ON r.application_id=o.application_id AND r.environment=o.environment AND r.fence>o.fence
         AND e.reason_code=CONCAT('reauth_fence_',r.fence) AND e.actor_user_id=r.actor_user_id
        WHERE e.operation_id=o.id AND e.fence=o.fence AND e.event_type='resolved_by_reauth'
          AND r.kind='authorization_code' AND r.state='committed' AND r.association_status='complete'
          AND r.verified_at IS NOT NULL AND r.local_id=? AND r.account_id=? AND r.binding_id=? AND r.seller_id=?)) AS resolved
    FROM mp_oauth_operations o WHERE o.application_id=? AND o.environment=? AND NOT (o.local_id <=> ?)
      AND o.dispatched_at IS NOT NULL AND (o.seller_id=? OR o.affected_seller_id=?) ${lock}`,
    [expected,binding?.account_id??null,binding?.connected_at??null,duplicateSellerRejection,ctx.localId,binding?.account_id??null,binding?.id??null,expected,
      ctx.applicationId,ctx.environment,ctx.localId,expected,expected]);
  const rejected: string[]=[];
  for(const row of historyElsewhere){
    if(Number(row.rejected)===1 && Number(row.resolved)===1) continue;
    if(!shared || !binding || binding.disconnected_at!==null || Number(row.rejected)!==1
      || row.impact_scope!=='seller'||row.affected_seller_id!==expected){
      throw new MpOAuthError('SELLER_CHANGE_UNAVAILABLE');
    }
    rejected.push(row.id as string);
  }
  if(shared){
    const [ambiguous]=await connection.query<RowDataPacket[]>(`SELECT id FROM mp_oauth_operations
      WHERE application_id=? AND environment=? AND NOT (id <=> ?) AND dispatched_at IS NOT NULL
        AND ((impact_scope='seller' AND affected_seller_id=?)
          OR (? AND seller_id IS NULL AND state IN ('dispatched','uncertain','result_retained'))) FOR SHARE`,
      [ctx.applicationId,ctx.environment,operationId??null,expected,rejected.length>0]);
    if(ambiguous.some(row=>!rejected.includes(row.id as string)))throw new MpOAuthError('EXCHANGE_REVIEW_REQUIRED');
  }
  return {sellerId:expected,rejected};
}
