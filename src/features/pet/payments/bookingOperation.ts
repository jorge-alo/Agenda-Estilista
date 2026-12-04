import { createHash, randomUUID } from "node:crypto";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import type { OAuthMetadataReceiver } from '../../mercadopago/oauth/oauth.metadata';
import { buildLocalTestOrderPayload,buildProductionPilotOrderPayload, orderPayloadHash } from './orders.gateway';
import type { SeleccionCreacionTurnoPet } from "../turnos/turnos.types";
import { projectReceipt, readReceiptRow, receiptClock, type BookingOperationReceipt } from './receipt';
import { resolveProductionPilotContract, type PilotPaymentMethod,type ProductionPilotContract } from './financial.policy';
import { assertProductionPilotSlot } from './productionPilot.admission';
import { recordPilotPaymentMethod } from './financial.diagnostics';
export type { BookingOperationReceipt } from './receipt';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export class BookingOperationError extends Error {
  constructor(public readonly status: number, public readonly code: string) { super(code); }
}

/** Header syntax is independent of rollout mode and administrative policy. */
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

export interface PreparedDepositOperation {
  id: string; amount: string; receiver: OAuthMetadataReceiver; created: string; expires: string;
  mpKey: string; payload: string; payloadHash: Buffer;
  paymentMethod?:PilotPaymentMethod;
}

/** No credentials or remote calls. Capture the DB instant once, only after slot/config locks. */
export async function prepareDepositOperation(connection: PoolConnection, slug: string, amount: string,
  receiver: OAuthMetadataReceiver, frontendOrigin: string | undefined,
  payloadProfile: 'local_test'|'production_pilot',paymentMethod?:PilotPaymentMethod): Promise<PreparedDepositOperation> {
  const id = randomUUID(), mpKey = randomUUID();
  let payload: string;
  try {
    if(!['local_test','production_pilot'].includes(payloadProfile))throw new Error('PET_ORDER_PAYLOAD_PROFILE_UNSUPPORTED');
    if(payloadProfile==='production_pilot'&&!paymentMethod)throw new Error('PET_ORDER_PAYLOAD_PROFILE_UNSUPPORTED');
    const build=payloadProfile==='production_pilot'?buildProductionPilotOrderPayload:buildLocalTestOrderPayload;
    payload=build({operationId:id,amount,slug,frontendOrigin:frontendOrigin??''});
  }
  catch { throw new BookingOperationError(409, 'PET_DEPOSIT_NOT_READY'); }
  const [times] = await connection.query<RowDataPacket[]>(`SELECT
    DATE_FORMAT(UTC_TIMESTAMP(3),'%Y-%m-%d %H:%i:%s.%f') AS created,
    DATE_FORMAT(TIMESTAMPADD(SECOND,900,UTC_TIMESTAMP(3)),'%Y-%m-%d %H:%i:%s.%f') AS expires`);
  if (!times[0] || ![times[0].created, times[0].expires].every(value => typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/.test(value))) throw new Error('PET_OPERATION_CLOCK_INVALID');
  return { id, amount, receiver, created: times[0].created, expires: times[0].expires,
    mpKey,payload,payloadHash:orderPayloadHash(payload),...(payloadProfile==='production_pilot'?{paymentMethod}:{} ) };
}

export async function insertDepositBookingOperation(connection: PoolConnection, localId: number, clienteId: number,
  turnoId: number, key: string, hash: Buffer, prepared: PreparedDepositOperation,
  pilot?:ProductionPilotContract): Promise<BookingOperationReceipt> {
  const { receiver } = prepared;
  if(pilot||process.env.PET_FINANCIAL_PROFILE==='production_pilot'){
    try{
      const contract=process.env.PET_FINANCIAL_PROFILE==='production_pilot'?resolveProductionPilotContract(process.env):pilot!;
      await assertProductionPilotSlot(connection,contract,{localId,clienteId,amount:prepared.amount,receiver});
    }
    catch{throw new BookingOperationError(409,'PET_DEPOSIT_NOT_READY');}
  }
  await connection.query(`INSERT INTO pet_booking_operations
    (id,local_id,turno_id,cliente_original_id,request_key,request_payload_hash,deposit_required,amount,currency,
      created_at,updated_at,expires_at,application_id,environment,account_id,binding_id,seller_id,
      external_reference,mp_idempotency_key,order_payload,order_payload_hash,checkout_state,next_reconcile_at)
    VALUES (?,?,?,?,?,?,1,?,'ARS',?,?,?,?,?,?,?,?,?,?,?,?,'prepared',?)`,
  [prepared.id,localId,turnoId,clienteId,key,hash,prepared.amount,prepared.created,prepared.created,prepared.expires,
    receiver.applicationId,receiver.environment,receiver.accountId,receiver.bindingId,receiver.sellerId,
     prepared.id,prepared.mpKey,prepared.payload,prepared.payloadHash,prepared.created]);
  if(prepared.paymentMethod)await recordPilotPaymentMethod(connection,localId,prepared.id,prepared.paymentMethod);
  const receipt = await readBookingOperation(connection,localId,clienteId,key,hash);
  if (!receipt) throw new Error('PET_OPERATION_NOT_PERSISTED');
  return receipt;
}
