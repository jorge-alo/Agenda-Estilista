import { createHash, randomUUID } from "node:crypto";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import type { SeleccionCreacionTurnoPet } from "../turnos/turnos.types";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export class BookingOperationError extends Error {
  constructor(public readonly status: number, public readonly code: string) { super(code); }
}

/** Stage 2 deliberately has no financial runtime or configurable payment activation. */
export function optionalBookingKey(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !UUID_V4.test(value)) {
    throw new BookingOperationError(400, "PET_IDEMPOTENCY_KEY_INVALID");
  }
  return value;
}

export function bookingPayloadHash(selection: SeleccionCreacionTurnoPet): Buffer {
  return createHash("sha256").update(JSON.stringify({
    mascotaId: selection.mascotaId, servicioId: selection.servicioId,
    extraIds: [...selection.extraIds].sort((a, b) => a - b), fecha: selection.fecha, hora: selection.hora,
  })).digest();
}

export interface BookingOperationReceipt {
  operationId: string;
  id: number;
  fecha: string;
  hora: string;
  horaFin: string;
  estado: "activo" | "cancelado" | "completado";
  cancellationReason: "expired" | "admin" | "provider" | null;
  createdAt: string;
  serverTime: string;
  deposit: { required: false; amount: null; currency: "ARS"; expiresAt: null; paymentStatus: null; requiresReview: false; reviewCode: null };
  checkout: { status: "not_required"; url: null; code: null };
}

export interface BookingOperationResult { receipt: BookingOperationReceipt; replay: boolean }

interface OperationRow extends RowDataPacket {
  id: string; turno_id: number; request_payload_hash: Buffer; deposit_required: number;
  checkout_state: string; payment_state: string; cancellation_reason: BookingOperationReceipt["cancellationReason"];
  fecha: string; hora: string; hora_fin: string | null; estado: string; created: string; clock: string;
}

function utcMillis(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value)) throw new Error("PET_OPERATION_CLOCK_INVALID");
  return value.replace(/(\.\d{3})\d{3}Z$/, "$1Z");
}

/** Caller holds local then session locks. This is scoped to original customer, never session ID. */
export async function readBookingOperation(
  connection: PoolConnection, localId: number, clienteId: number, key: string, hash: Buffer,
): Promise<BookingOperationReceipt | null> {
  const [references] = await connection.query<(RowDataPacket & { turno_id: number })[]>(
    "SELECT turno_id FROM pet_booking_operations WHERE local_id=? AND cliente_original_id=? AND request_key=?",
    [localId, clienteId, key]);
  if (!references.length) return null;
  // Keyed creation uses READ COMMITTED for this immutable reference probe. It neither
  // pins an early RR snapshot nor locks an empty cross-tenant index gap. Then turno -> operation.
  await connection.query("SELECT id FROM turnos WHERE id=? AND local_id=? FOR SHARE", [references[0].turno_id, localId]);
  const [rows] = await connection.query<OperationRow[]>(
    `SELECT o.id,o.turno_id,o.request_payload_hash,o.deposit_required,o.checkout_state,o.payment_state,o.cancellation_reason,
       DATE_FORMAT(t.fecha,'%Y-%m-%d') AS fecha,TIME_FORMAT(t.hora,'%H:%i') AS hora,
       TIME_FORMAT(t.hora_fin,'%H:%i') AS hora_fin,t.estado,
       DATE_FORMAT(o.created_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS created,
       DATE_FORMAT(UTC_TIMESTAMP(3),'%Y-%m-%dT%H:%i:%s.%fZ') AS clock
     FROM pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
     WHERE o.local_id=? AND o.cliente_original_id=? AND o.request_key=? FOR SHARE`, [localId, clienteId, key]);
  if (!rows.length) throw new Error("PET_OPERATION_REFERENCE_INVALID");
  const row = rows[0];
  if (!Buffer.isBuffer(row.request_payload_hash) || !row.request_payload_hash.equals(hash)) {
    throw new BookingOperationError(409, "PET_IDEMPOTENCY_CONFLICT");
  }
  // Do not project a future/foreign financial operation as a free booking in this release.
  if (row.deposit_required !== 0 || row.checkout_state !== "not_required" || row.payment_state !== "none"
    || !row.hora_fin || !["activo", "cancelado", "completado"].includes(row.estado)) {
    throw new Error("PET_OPERATION_INTEGRITY_INVALID");
  }
  return {
    operationId: row.id, id: row.turno_id, fecha: row.fecha, hora: row.hora, horaFin: row.hora_fin,
    estado: row.estado as BookingOperationReceipt["estado"], cancellationReason: row.cancellation_reason,
    createdAt: utcMillis(row.created), serverTime: utcMillis(row.clock),
    deposit: { required: false, amount: null, currency: "ARS", expiresAt: null, paymentStatus: null, requiresReview: false, reviewCode: null },
    checkout: { status: "not_required", url: null, code: null },
  };
}

export async function insertFreeBookingOperation(
  connection: PoolConnection, localId: number, clienteId: number, turnoId: number, key: string, hash: Buffer,
): Promise<BookingOperationReceipt> {
  await connection.query(
    `INSERT INTO pet_booking_operations
       (id,local_id,turno_id,cliente_original_id,request_key,request_payload_hash,created_at,updated_at)
     VALUES (?,?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`, [randomUUID(), localId, turnoId, clienteId, key, hash]);
  const receipt = await readBookingOperation(connection, localId, clienteId, key, hash);
  if (!receipt) throw new Error("PET_OPERATION_NOT_PERSISTED");
  return receipt;
}
