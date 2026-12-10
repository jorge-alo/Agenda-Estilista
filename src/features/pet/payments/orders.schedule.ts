import { randomUUID } from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { AttemptKind } from './financial.diagnostics';

// Applied reads can report these two diagnostic codes without having failed. New successful
// reads stamp verification and their scheduling baseline together; legacy rows are conservative.
export function reconcileError(prefix = ''): string {
  return `(${prefix}last_error_code IS NOT NULL AND NOT (
    ${prefix}last_error_code IN ('PET_PAYMENT_FINANCIAL_MISMATCH','PET_ORDER_INVALID_RESPONSE')
    AND ${prefix}last_attempt_at IS NOT NULL AND (${prefix}last_attempt_at <=> ${prefix}verified_at)))`;
}

export const activeReconcileBackoff = `(${reconcileError()} AND COALESCE(next_reconcile_at>UTC_TIMESTAMP(3),0))`;
export const prioritizeReconcile = `IF(${activeReconcileBackoff},next_reconcile_at,UTC_TIMESTAMP(3))`;

// Ensure a real failure is distinguishable even if it completes in the verification millisecond.
export const reconcileFailureClock = `IF(verified_at=UTC_TIMESTAMP(3),TIMESTAMPADD(MICROSECOND,1000,UTC_TIMESTAMP(3)),UTC_TIMESTAMP(3))`;

const journalDeadline = `TIMESTAMPADD(MICROSECOND,CAST(JSON_UNQUOTE(JSON_EXTRACT(e.facts,'$.retryAfterMs')) AS UNSIGNED)*1000,e.created_at)`;
const journalWait = `e.phase IN ('headers','result','application')
  AND JSON_EXTRACT(e.facts,'$.retryAfterMs') IS NOT NULL AND ${journalDeadline}>UTC_TIMESTAMP(3)`;
const idleClosure = `(next_reconcile_at IS NULL AND claim_id IS NULL AND payment_state IN ('paid','closed_unpaid','refunded'))`;

// The final cancellation guard also sees headers committed since work acquisition.
export const noJournalRetryAfter = `NOT EXISTS (SELECT 1 FROM pet_financial_attempt_events e
  WHERE e.local_id=o.local_id AND e.operation_id=o.id AND ${journalWait})`;

/** Promote a journal deadline to the queue under the operation lock, never in discovery. */
export async function preserveJournalRetryAfter(connection: PoolConnection, localId: number, id: string,
  fence = false, pendingOnly = false): Promise<boolean> {
  const [rows] = await connection.query<RowDataPacket[]>(`SELECT DATE_FORMAT(MAX(${journalDeadline}),'%Y-%m-%d %H:%i:%s.%f') AS until_at
    FROM pet_financial_attempt_events e WHERE e.local_id=? AND e.operation_id=? AND ${journalWait}`, [localId,id]);
  const until = rows[0]?.until_at;
  if (typeof until !== 'string') return false;
  await persistRetryAfter(connection,localId,id,'CAST(? AS DATETIME(3))',until,fence,pendingOnly);
  return true;
}

/** Restrict pending work, or record a dormant wait without making a closed operation discoverable. */
export async function preserveLateRetryAfter(connection: PoolConnection, localId: number, id: string, delayMs: number,
  kind: AttemptKind, revision: number): Promise<void> {
  if (!(delayMs > 0)) return;
  // Append under the operation lock even when the gateway diagnostic write was unavailable.
  await connection.query(`INSERT INTO pet_financial_attempt_events
    (attempt_id,phase,local_id,operation_id,kind,credential_revision,payload_hash,facts)
    SELECT ?,'application',local_id,id,?,?,order_payload_hash,JSON_OBJECT('outcome','lost','retryAfterMs',?)
    FROM pet_booking_operations WHERE id=? AND local_id=? AND ${idleClosure}`,
  [randomUUID(),kind,revision,delayMs,id,localId]);
  await persistRetryAfter(connection,localId,id,'TIMESTAMPADD(MICROSECOND,?,UTC_TIMESTAMP(3))',delayMs*1000,true,true);
}

async function persistRetryAfter(connection: PoolConnection, localId: number, id: string,
  deadline: string, value: string | number, fence: boolean, pendingOnly: boolean): Promise<void> {
  await connection.query(`UPDATE pet_booking_operations SET
    next_reconcile_at=GREATEST(${prioritizeReconcile},${deadline}),
    last_error_code=IF(${reconcileError()},last_error_code,'PET_ORDER_UNAVAILABLE'),
    reconcile_generation=reconcile_generation+?,updated_at=UTC_TIMESTAMP(3),version=version+1
    WHERE id=? AND local_id=? ${pendingOnly?`AND NOT ${idleClosure}`:''}
      AND (NOT ${activeReconcileBackoff} OR next_reconcile_at<${deadline})`,
  [value,fence?1:0,id,localId,value]);
}
