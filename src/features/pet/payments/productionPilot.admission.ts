import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { OAuthMetadataReceiver } from '../../mercadopago/oauth/oauth.metadata';
import type { ProductionPilotContract } from './financial.policy';

export class ProductionPilotAdmissionError extends Error {
  constructor(){super('PET_DEPOSIT_NOT_READY');}
}

/** Runs in the SAME transaction as the operation INSERT. Never a counter in memory or a remote call.
 * The local lock serializes all reservations. Every financial operation of this local consumes the
 * sole slot, even if canceled, rejected, expired, unadmitted or from an earlier configured window.
 * Changing customer/seller/binding/window cannot manufacture another slot. */
export async function assertProductionPilotSlot(connection:PoolConnection,pilot:ProductionPilotContract,input:{
  localId:number;clienteId:number;amount:string;receiver:OAuthMetadataReceiver;
}):Promise<void>{
  const receiver=input.receiver;
  if(input.localId!==pilot.localId||input.clienteId!==pilot.clienteId||input.amount!==pilot.amount
    ||receiver.applicationId!==pilot.applicationId||receiver.environment!=='production'
    ||receiver.bindingId!==pilot.bindingId||receiver.sellerId!==pilot.sellerId)throw new ProductionPilotAdmissionError();
  const [locals]=await connection.query<RowDataPacket[]>(`SELECT id,slug,business_type,pet_deposit_enabled,pet_deposit_amount
    FROM locales WHERE id=? FOR UPDATE`,[pilot.localId]);
  const local=locals[0];
  if(locals.length!==1||local.slug!=='pelu2'||local.business_type!=='PET_GROOMING'||local.pet_deposit_enabled!==1
    ||local.pet_deposit_amount!==pilot.amount)throw new ProductionPilotAdmissionError();
  const [slots]=await connection.query<RowDataPacket[]>(`SELECT id FROM pet_booking_operations
    WHERE local_id=? AND deposit_required=1 LIMIT 1 FOR UPDATE`,[pilot.localId]);
  if(slots.length)throw new ProductionPilotAdmissionError();
  // Read DB time AFTER taking the local lock, not the process clock or the client's timestamp.
  const [clock]=await connection.query<RowDataPacket[]>(`SELECT (UTC_TIMESTAMP(3)>=CAST(? AS DATETIME(3))
    AND UTC_TIMESTAMP(3)<CAST(? AS DATETIME(3))) AS within_window`,
  [pilot.startsAt.replace('T',' ').replace('Z',''),pilot.endsAt.replace('T',' ').replace('Z','')]);
  if(clock[0]?.within_window!==1)throw new ProductionPilotAdmissionError();
}
