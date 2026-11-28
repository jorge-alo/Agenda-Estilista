import { createHash, randomUUID } from "node:crypto";
import type { PoolConnection } from "mysql2/promise";
import type { SeleccionCreacionTurnoPet } from "../turnos/turnos.types";
import { projectReceipt, readReceiptRow, receiptClock, type BookingOperationReceipt } from './receipt';
export type { BookingOperationReceipt } from './receipt';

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

export interface BookingOperationResult { receipt: BookingOperationReceipt; replay: boolean }

/** Caller holds local then session locks. This is scoped to original customer, never session ID. */
export async function readBookingOperation(
  connection: PoolConnection, localId: number, clienteId: number, key: string, hash: Buffer,
): Promise<BookingOperationReceipt | null> {
  const row=await readReceiptRow(connection,localId,clienteId,{key});
  if(!row)return null;
  if (!Buffer.isBuffer(row.request_payload_hash) || !row.request_payload_hash.equals(hash)) {
    throw new BookingOperationError(409, "PET_IDEMPOTENCY_CONFLICT");
  }
  return projectReceipt(row,await receiptClock(connection));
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
