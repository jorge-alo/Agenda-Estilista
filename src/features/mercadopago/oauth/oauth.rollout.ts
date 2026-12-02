import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { isPetRolloutLocal, type PetRolloutLocal } from '../../pet/shared/rolloutScope';
import { MpOAuthError, validMpId, type OAuthActorContext } from './oauth.types';

export type OAuthRolloutEnvironment = Readonly<Record<string, string | undefined>>;

export function assertOAuthRolloutLocal(local: PetRolloutLocal | null | undefined, env: OAuthRolloutEnvironment): void {
  if (!isPetRolloutLocal(local, env)) throw new MpOAuthError('NOT_AUTHORIZED');
}

/** Admissions own local -> actor/origin -> gate, acquired before account locks.
 * Gate-free readers use READ COMMITTED with their own account S-locked and no foreign-row locks.
 * History counts too: unlink does not make a remotely shared rotating credential exclusive.
 * OAuth authorization is independent of financial execution/creation flags. */
export async function assertExclusiveOAuthSeller(connection: PoolConnection, ctx: OAuthActorContext,
  env: OAuthRolloutEnvironment, sellerId?: string, locking=true): Promise<string> {
  const lock=locking?'FOR SHARE':'';
  const [history] = await connection.query<RowDataPacket[]>(`SELECT a.seller_id FROM mp_oauth_bindings b
    JOIN mp_oauth_accounts a ON a.id=b.account_id AND a.application_id=b.application_id AND a.environment=b.environment
    WHERE b.local_id=? AND b.application_id=? AND b.environment=? ORDER BY b.id DESC LIMIT 1 ${lock}`,
    [ctx.localId, ctx.applicationId, ctx.environment]);
  const configured = env.PET_FINANCIAL_PILOT_SELLER_ID;
  const expected = configured === undefined ? history[0]?.seller_id : configured;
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
