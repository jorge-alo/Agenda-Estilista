import type { RowDataPacket } from 'mysql2/promise';
import type { PetSessionContext } from '../session/session.types';
import { BookingOperationError } from './bookingOperation';
import { OPERATION_UUID, receiptClock, utcMillis, type BookingOperationReceipt, type PaymentStatus } from './receipt';
import { readOwnBooking } from './receipt.service';
import { bookingHistoryFilter, type HistoricalRecoveryScope } from './financial.policy';

interface Cursor { v: 1; localId: number; clienteId: number; createdAt: string; id: string }
interface ReservationRow extends RowDataPacket {
  id: string; mascota: string | null; fecha: string; hora: string; estado: BookingOperationReceipt['estado'];
  cancellation_reason: BookingOperationReceipt['cancellationReason']; created: string; expires: string | null;
  deposit_required: number; payment_state: PaymentStatus; requires_review: number; review_reason: string | null;
  checkout_state: string;
}

const invalidQuery = () => new BookingOperationError(400, 'PET_RESERVATION_QUERY_INVALID');
const dbTime = (iso: string) => iso.slice(0, -1).replace('T', ' ');

function parseQuery(query: Record<string, unknown>, context: PetSessionContext) {
  if (Object.keys(query).some(key => key !== 'limit' && key !== 'cursor')) throw invalidQuery();
  const limit = query.limit === undefined ? 20
    : typeof query.limit === 'string' && /^[1-9]\d?$/.test(query.limit) ? Number(query.limit) : NaN;
  if (!Number.isInteger(limit) || limit > 50) throw invalidQuery();
  if (query.cursor === undefined) return { limit, cursor: null };
  try {
    const raw = query.cursor;
    if (typeof raw !== 'string' || raw.length > 512 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw invalidQuery();
    const decoded: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!decoded || typeof decoded !== 'object') throw invalidQuery();
    const c = decoded as Partial<Cursor>;
    if (c.v !== 1 || c.localId !== context.localId || c.clienteId !== context.clienteId
      || typeof c.createdAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(c.createdAt)
      || new Date(c.createdAt).toISOString() !== c.createdAt || typeof c.id !== 'string' || !OPERATION_UUID.test(c.id)) throw invalidQuery();
    return { limit, cursor: { createdAt: c.createdAt, id: c.id } };
  } catch { throw invalidQuery(); }
}

export function listOwnReservations(context: PetSessionContext, slug: string, query: Record<string, unknown>, history?:HistoricalRecoveryScope) {
  return readOwnBooking(context, slug, async connection => {
    const { limit, cursor } = parseQuery(query, context);
    const serverTime = await receiptClock(connection);
    const now = dbTime(serverTime);
    const filter=bookingHistoryFilter(history,'o',true);
    // Age never hides unresolved financial exposure. A projected expiry is a recent
    // agenda result even if the hold scheduler hasn't materialized it yet.
    const [rows] = await connection.query<ReservationRow[]>(`SELECT o.id, m.nombre AS mascota,
        DATE_FORMAT(t.fecha,'%Y-%m-%d') AS fecha, TIME_FORMAT(t.hora,'%H:%i') AS hora, t.estado,
        o.cancellation_reason, DATE_FORMAT(o.created_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS created,
        DATE_FORMAT(o.expires_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS expires,
        o.deposit_required, o.payment_state, o.requires_review, o.review_reason, o.checkout_state
      FROM pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
      LEFT JOIN mascotas m ON m.id=t.mascota_id AND m.local_id=t.local_id
       WHERE o.local_id=? AND o.cliente_original_id=? ${history?`AND ${filter.sql}`:''} AND (
        (t.estado='pendiente_pago' AND o.expires_at>?)
        OR o.requires_review=1
        OR (o.create_admitted_at IS NOT NULL AND (o.payment_state NOT IN ('paid','closed_unpaid','refunded')
            OR o.claim_id IS NOT NULL OR o.next_reconcile_at IS NOT NULL))
        OR GREATEST(o.updated_at, COALESCE(IF(t.estado='pendiente_pago' AND o.expires_at<=?,o.expires_at,NULL),o.created_at))
            >= TIMESTAMPADD(DAY,-30,CAST(? AS DATETIME(3))))
      ${cursor ? 'AND (o.created_at < ? OR (o.created_at = ? AND o.id < ?))' : ''}
      ORDER BY o.created_at DESC,o.id DESC LIMIT ?`,
    [context.localId, context.clienteId, ...filter.values, now, now, now,
      ...(cursor ? [dbTime(cursor.createdAt), dbTime(cursor.createdAt), cursor.id] : []), limit + 1]);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const next: Cursor | null = rows.length > limit && last
      ? { v: 1, localId: context.localId, clienteId: context.clienteId, createdAt: utcMillis(last.created), id: last.id } : null;
    return { serverTime, nextCursor: next ? Buffer.from(JSON.stringify(next)).toString('base64url') : null,
      items: page.map(row => {
        const expiresAt = row.expires === null ? null : utcMillis(row.expires);
        const expired = row.estado === 'pendiente_pago' && expiresAt !== null && expiresAt <= serverTime;
        return { operationId: row.id, mascota: row.mascota, fecha: row.fecha, hora: row.hora,
          estado: expired ? 'cancelado' as const : row.estado, cancellationReason: expired ? 'expired' as const : row.cancellation_reason,
          expiresAt, paymentStatus: row.deposit_required === 1 ? row.payment_state : null,
          requiresReview: row.requires_review === 1,
          paymentWithoutConfirmedBooking: row.payment_state === 'paid'
            && (row.review_reason === 'PAYMENT_LATE' || row.review_reason === 'PAYMENT_WITHOUT_ACTIVE_RESERVATION'),
          preparingPayment: row.checkout_state === 'prepared' || row.checkout_state === 'dispatched',
          verifyingPayment: row.payment_state === 'processing' || row.checkout_state === 'uncertain' || row.checkout_state === 'rejected',
        };
      }) };
  },history);
}
