import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { isPetRolloutLocal, type PetRolloutLocal } from '../../pet/shared/rolloutScope';
import { MpOAuthError, validMpId, type MpEnvironment, type OAuthActorContext } from './oauth.types';

export type OAuthRolloutEnvironment = Readonly<Record<string, string | undefined>>;
export interface CommercialOAuthScope {
  readonly localId: number;
  readonly slug: string;
  readonly applicationId: string;
  readonly environment: MpEnvironment;
  readonly sellerId: string;
}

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
  const lock=locking?'FOR SHARE':'';
  const [history] = await connection.query<RowDataPacket[]>(`SELECT a.seller_id FROM mp_oauth_bindings b
    JOIN mp_oauth_accounts a ON a.id=b.account_id AND a.application_id=b.application_id AND a.environment=b.environment
    WHERE b.local_id=? AND b.application_id=? AND b.environment=? ORDER BY b.id DESC LIMIT 1 ${lock}`,
    [ctx.localId, ctx.applicationId, ctx.environment]);
  const expected = history.length ? history[0].seller_id : sellerId;
  // No identity exists before the first code exchange. This does not assert exclusivity;
  // staging and confirmation must check the concrete, provider-verified seller.
  if (!history.length && sellerId === undefined && allowDiscovery) return undefined;
  if (!validMpId(expected) || (sellerId !== undefined && sellerId !== expected)
    || (history.length && history[0].seller_id !== expected)) throw new MpOAuthError('SELLER_CHANGE_UNAVAILABLE');
  const [foreign] = await connection.query<RowDataPacket[]>(`SELECT b.id FROM mp_oauth_bindings b
    JOIN mp_oauth_accounts a ON a.id=b.account_id AND a.application_id=b.application_id AND a.environment=b.environment
    WHERE b.application_id=? AND b.environment=? AND a.seller_id=? AND b.local_id<>? LIMIT 1 ${lock}`,
    [ctx.applicationId, ctx.environment, expected, ctx.localId]);
  if (foreign.length) throw new MpOAuthError('SELLER_CHANGE_UNAVAILABLE');
  // A dispatched authorization can own/affect a seller even before a binding is confirmed.
  // Admissions use current locking reads under the gate; readers never supersede a retained result.
  const [historyElsewhere] = await connection.query<RowDataPacket[]>(`SELECT id FROM mp_oauth_operations
    WHERE application_id=? AND environment=? AND NOT (local_id <=> ?) AND dispatched_at IS NOT NULL
      AND (seller_id=? OR affected_seller_id=?) LIMIT 1 ${lock}`,
    [ctx.applicationId,ctx.environment,ctx.localId,expected,expected]);
  if (historyElsewhere.length) throw new MpOAuthError('SELLER_CHANGE_UNAVAILABLE');
  return expected;
}
