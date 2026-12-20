import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { bookingHistoryFilter, type HistoricalRecoveryScope } from './financial.policy';
import { resolveOrderAuthority, type PersistedOrderContract } from './orders.authority';

export const OPERATION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const REVIEW_CODES = ['PAYMENT_LATE','PAYMENT_WITHOUT_ACTIVE_RESERVATION','FINANCIAL_MISMATCH',
  'REMOTE_UNCERTAIN','CREDENTIAL_UNAVAILABLE','DISPUTED','PARTIAL_REFUND','UNKNOWN_PROVIDER_STATE'] as const;
export type ReviewCode = typeof REVIEW_CODES[number];
export type PaymentStatus = 'none'|'pending'|'processing'|'paid'|'closed_unpaid'|'refunded'|'disputed';
export interface BookingOperationReceipt {
  operationId:string; id:number; fecha:string; hora:string; horaFin:string;
  estado:'activo'|'pendiente_pago'|'cancelado'|'completado'; cancellationReason:'expired'|'admin'|'provider'|null;
  createdAt:string; serverTime:string;
  deposit:{required:boolean;amount:string|null;currency:'ARS';expiresAt:string|null;paymentStatus:PaymentStatus|null;requiresReview:boolean;reviewCode:ReviewCode|null};
  checkout:{status:'not_required'|'generating'|'ready'|'unavailable'|'closed';url:string|null;code:string|null};
}
export interface ReceiptRow extends RowDataPacket, PersistedOrderContract {
  id:string;turno_id:number;request_payload_hash:Buffer;deposit_required:number;amount:string;currency:string;
  checkout_state:string;payment_state:PaymentStatus;checkout_url:string|null;last_error_code:string|null;
  order_id:string|null;initial_navigation:string|null;
  cancellation_reason:BookingOperationReceipt['cancellationReason'];requires_review:number;review_reason:string|null;
  fecha:string;hora:string;hora_fin:string|null;estado:string;created:string;expires:string|null;turn_expires:string|null;
  mascota_id:number|null;estilista_id:number|null;
}
export function utcMillis(value:string):string {
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value))throw new Error('PET_OPERATION_CLOCK_INVALID');
  return value.replace(/(\.\d{3})\d{3}Z$/,'$1Z');
}
export function safeCheckoutUrl(value:unknown):string|null {
  if(typeof value!=='string'||value.length>4096)return null;
  try{const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&!url.hash
    &&['www.mercadopago.com.ar','sandbox.mercadopago.com.ar'].includes(url.hostname)?value:null;}catch{return null;}
}
export async function receiptClock(connection:PoolConnection):Promise<string>{
  const [rows]=await connection.query<RowDataPacket[]>("SELECT DATE_FORMAT(UTC_TIMESTAMP(3),'%Y-%m-%dT%H:%i:%s.%fZ') AS clock");
  return utcMillis(rows[0]?.clock);
}
/** Caller holds local/session. Turno precedes operation; no network or expiry mutation on read. */
export async function readReceiptRow(connection:PoolConnection,localId:number,clienteId:number,
  selector:{id:string}|{key:string},history?:HistoricalRecoveryScope):Promise<ReceiptRow|null>{
  const column='id'in selector?'id':'request_key',value='id'in selector?selector.id:selector.key;
  const refsFilter=bookingHistoryFilter(history,'',true);
  const [refs]=await connection.query<RowDataPacket[]>(`SELECT turno_id FROM pet_booking_operations
     WHERE local_id=? AND cliente_original_id=? AND ${column}=?${history?` AND ${refsFilter.sql}`:''}`,[localId,clienteId,value,...refsFilter.values]);
  if(refs.length!==1)return null;
  await connection.query('SELECT id FROM turnos WHERE id=? AND local_id=? FOR SHARE',[refs[0].turno_id,localId]);
  const filter=bookingHistoryFilter(history,'o',true);
  const [rows]=await connection.query<ReceiptRow[]>(`SELECT o.id,o.turno_id,o.request_payload_hash,o.deposit_required,
     o.external_reference,o.order_payload,o.order_payload_hash,
     o.amount,o.currency,o.checkout_state,o.payment_state,o.checkout_url,o.last_error_code,o.cancellation_reason,o.order_id,
     JSON_UNQUOTE(JSON_EXTRACT(o.financial_evidence,'$.initialNavigation')) AS initial_navigation,
    o.requires_review,o.review_reason,DATE_FORMAT(t.fecha,'%Y-%m-%d') AS fecha,TIME_FORMAT(t.hora,'%H:%i') AS hora,
    TIME_FORMAT(t.hora_fin,'%H:%i') AS hora_fin,t.estado,t.mascota_id,t.estilista_id,
    DATE_FORMAT(t.pet_deposit_expires_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS turn_expires,
    DATE_FORMAT(o.created_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS created,
    DATE_FORMAT(o.expires_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS expires
    FROM pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
     WHERE o.local_id=? AND o.cliente_original_id=? AND o.${column}=?${history?` AND ${filter.sql}`:''} FOR SHARE`,[localId,clienteId,value,...filter.values]);
  return rows[0]??null;
}
export function projectReceipt(row:ReceiptRow,clock:string):BookingOperationReceipt {
  if(!row.hora_fin||!['activo','pendiente_pago','cancelado','completado'].includes(row.estado)
    ||![null,'expired','admin','provider'].includes(row.cancellation_reason))throw new Error('PET_OPERATION_INTEGRITY_INVALID');
  const receipt:BookingOperationReceipt={operationId:row.id,id:row.turno_id,fecha:row.fecha,hora:row.hora,horaFin:row.hora_fin,
    estado:row.estado as BookingOperationReceipt['estado'],cancellationReason:row.cancellation_reason,
    createdAt:utcMillis(row.created),serverTime:clock,
    deposit:{required:false,amount:null,currency:'ARS',expiresAt:null,paymentStatus:null,requiresReview:false,reviewCode:null},
    checkout:{status:'not_required',url:null,code:null}};
  if(row.deposit_required===0){
    if(row.checkout_state!=='not_required'||row.payment_state!=='none'||row.estado==='pendiente_pago')throw new Error('PET_OPERATION_INTEGRITY_INVALID');
    return receipt;
  }
  if(row.deposit_required!==1||row.currency!=='ARS'||!/^\d{1,8}\.\d{2}$/.test(row.amount)||!row.expires
    ||row.turn_expires!==row.expires||row.mascota_id===null||row.estilista_id!==null
    ||!['none','pending','processing','paid','closed_unpaid','refunded','disputed'].includes(row.payment_state)
    ||!['prepared','dispatched','ready','rejected','uncertain'].includes(row.checkout_state))throw new Error('PET_OPERATION_INTEGRITY_INVALID');
  const expires=utcMillis(row.expires),expired=expires<=clock;
  if(expired&&receipt.estado==='pendiente_pago'){receipt.estado='cancelado';receipt.cancellationReason='expired';}
  const reviewCode=REVIEW_CODES.find(code=>code===row.review_reason)??(row.requires_review?'UNKNOWN_PROVIDER_STATE':null);
  receipt.deposit={required:true,amount:row.amount,currency:'ARS',expiresAt:expires,paymentStatus:row.payment_state,
    requiresReview:row.requires_review===1,reviewCode};
  const closed=expired||receipt.estado!=='pendiente_pago'||['paid','closed_unpaid','refunded','disputed'].includes(row.payment_state);
  if(closed){receipt.checkout={status:'closed',url:null,code:reviewCode?'PET_PAYMENT_REQUIRES_REVIEW':null};return receipt;}
  // Read scope governs visibility, not whether the persisted Order can authorize Checkout.
  if(row.external_reference!==row.id||!resolveOrderAuthority(row)){
    receipt.checkout={status:'unavailable',url:null,code:'PET_PAYMENT_VERIFICATION_DELAYED'};return receipt;
  }
  if(row.requires_review){receipt.checkout={status:'unavailable',url:null,code:reviewCode==='CREDENTIAL_UNAVAILABLE'?'PET_MP_CREDENTIAL_UNAVAILABLE':'PET_PAYMENT_REQUIRES_REVIEW'};return receipt;}
  if(!['none','pending'].includes(row.payment_state)){
    receipt.checkout={status:'unavailable',url:null,code:'PET_PAYMENT_VERIFICATION_DELAYED'};return receipt;
  }
  const url=safeCheckoutUrl(row.checkout_url);
  receipt.checkout=row.checkout_state==='ready'&&row.order_id&&url&&row.initial_navigation!=='blocked'?{status:'ready',url,code:null}
    :row.checkout_state==='rejected'||row.initial_navigation==='blocked'?{status:'unavailable',url:null,code:'PET_PAYMENT_VERIFICATION_DELAYED'}
      :{status:'generating',url:null,code:row.last_error_code?'PET_PAYMENT_VERIFICATION_DELAYED':null};
  return receipt;
}
