import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { MpOAuthError, validId, validMpId, type FinancialOAuthContext } from './oauth.types';

export function validateFinancialContext(ctx: FinancialOAuthContext): void {
  if (!ctx || ctx.principal !== 'pet_financial_operation' || ctx.userId !== null || !validId(ctx.localId)
    || !validMpId(ctx.applicationId) || !['test','production'].includes(ctx.environment)
    || !['creation','reconciliation'].includes(ctx.purpose)
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ctx.financialOperationId)) {
    throw new MpOAuthError('INVALID_INPUT');
  }
}

/** Local lock is already held. Lock turno -> origin before touching gate/account. No admin lookup. */
export async function authorizeFinancialOrigin(connection: PoolConnection, ctx: FinancialOAuthContext,
  continuation = false): Promise<{ accountId: number; bindingId: number; sellerId: string }> {
  const [refs] = await connection.query<RowDataPacket[]>(
    'SELECT turno_id FROM pet_booking_operations WHERE id=? AND local_id=?',
    [ctx.financialOperationId, ctx.localId]);
  if (refs.length !== 1) throw new MpOAuthError('NOT_FOUND');
  // Reference is immutable. Do not acquire the operation lock before the turno lock.
  await connection.query('SELECT id FROM turnos WHERE id=? AND local_id=? FOR SHARE', [refs[0].turno_id, ctx.localId]);
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT o.account_id,o.binding_id,o.seller_id,o.checkout_state,o.create_admitted_at,o.order_id,
       o.payment_state,o.accredited_amount,o.refunded_amount,o.financial_evidence,o.cancellation_reason,
       o.requires_review,t.estado,(o.expires_at=t.pet_deposit_expires_at) AS coherent,
       DATE_FORMAT(o.expires_at,'%Y-%m-%d %H:%i:%s.%f') AS expires
     FROM pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
     JOIN locales l ON l.id=o.local_id
     WHERE o.id=? AND o.local_id=? AND o.application_id=? AND o.environment=?
       AND o.deposit_required=1 AND t.mascota_id IS NOT NULL AND t.estilista_id IS NULL
       AND l.business_type='PET_GROOMING' FOR SHARE`,
    [ctx.financialOperationId, ctx.localId, ctx.applicationId, ctx.environment]);
  const row = rows[0];
  if (rows.length !== 1 || row.coherent !== 1 || !validId(row.account_id) || !validId(row.binding_id)
    || !validMpId(row.seller_id)) throw new MpOAuthError('NOT_FOUND');
  if (ctx.purpose === 'creation' && !continuation) {
    if (row.estado !== 'pendiente_pago' || row.checkout_state !== 'prepared' || row.create_admitted_at !== null
      || row.order_id !== null || row.requires_review !== 0 || row.payment_state !== 'none'
      || Number(row.accredited_amount) !== 0 || Number(row.refunded_amount) !== 0 || row.financial_evidence !== null
      || row.cancellation_reason !== null) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
    const [now] = await connection.query<RowDataPacket[]>('SELECT CAST(? AS DATETIME(3))>UTC_TIMESTAMP(3) AS valid', [row.expires]);
    if (now[0]?.valid !== 1) throw new MpOAuthError('ATTEMPT_UNAVAILABLE');
  }
  return { accountId: row.account_id, bindingId: row.binding_id, sellerId: row.seller_id };
}
