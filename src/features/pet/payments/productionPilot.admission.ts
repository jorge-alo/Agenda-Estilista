import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { OAuthMetadataReceiver } from '../../mercadopago/oauth/oauth.metadata';
import { financialScopeFilter, type FinancialOperationPhase, type ProductionPilotContract } from './financial.policy';
import { validId } from '../../mercadopago/oauth/oauth.types';

export class ProductionPilotAdmissionError extends Error {
  constructor(){super('PET_DEPOSIT_NOT_READY');}
}

/** Metadata-only authority for an EXISTING operation. Not readiness, a payload approval or a gate override.
 * Before token access it requires prepared work; before POST it requires durable admission/claim.
 * Recovery deliberately never uses this guard (settings, dates and active binding must not abandon money). */
export async function productionPilotCreationAllowed(reader:Pick<PoolConnection,'query'>,pilot:ProductionPilotContract,
  localId:number,operationId:string,phase:Exclude<FinancialOperationPhase,'reconciliation'>,claimId?:string):Promise<boolean>{
  const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  if(!validId(localId)||localId!==pilot.localId||!uuid.test(operationId)||pilot.slug!=='pelu2'||pilot.operationLimit!==1
    ||!['creation_credentials','creation_dispatch'].includes(phase)||(claimId!==undefined&&!uuid.test(claimId)))return false;
  const filter=financialScopeFilter({applicationId:pilot.applicationId,environment:'production',
    local:{localId:pilot.localId,bindingId:pilot.bindingId,sellerId:pilot.sellerId},
    pilot:{clienteId:pilot.clienteId,slug:pilot.slug,amount:pilot.amount}},'o',phase);
  const credential=phase==='creation_dispatch'
    ? "AND a.credential_state='ready' AND a.credential_revision=o.credential_revision_used AND a.expires_at>UTC_TIMESTAMP(3)" : '';
  const [rows]=await reader.query<RowDataPacket[]>(`SELECT o.id FROM pet_booking_operations o
    JOIN locales l ON l.id=o.local_id AND l.business_type='PET_GROOMING'
    JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
    JOIN mp_oauth_bindings b ON b.id=o.binding_id AND b.local_id=o.local_id AND b.account_id=o.account_id
      AND b.application_id=o.application_id AND b.environment=o.environment AND b.disconnected_at IS NULL
    JOIN mp_oauth_accounts a ON a.id=o.account_id AND a.application_id=o.application_id
      AND a.environment=o.environment AND a.seller_id=o.seller_id
    WHERE o.id=? AND o.local_id=? AND o.deposit_required=1 AND ${filter.sql}
      AND l.pet_deposit_enabled=1 AND l.pet_deposit_amount=o.amount
      AND t.estado='pendiente_pago' AND t.mascota_id IS NOT NULL AND t.estilista_id IS NULL
      AND t.pet_deposit_expires_at=o.expires_at AND o.expires_at>UTC_TIMESTAMP(3)
      AND o.order_id IS NULL AND o.cancellation_reason IS NULL AND o.requires_review=0
      AND o.payment_state='none' AND o.accredited_amount=0 AND o.refunded_amount=0 AND o.financial_evidence IS NULL
      AND NOT EXISTS(SELECT 1 FROM mp_oauth_bindings shared WHERE shared.account_id=o.account_id AND shared.local_id<>o.local_id)
      AND NOT EXISTS(SELECT 1 FROM pet_booking_operations occupied WHERE occupied.local_id=o.local_id
        AND occupied.deposit_required=1 AND occupied.id<>o.id)
      AND UTC_TIMESTAMP(3)>=CAST(? AS DATETIME(3)) AND UTC_TIMESTAMP(3)<CAST(? AS DATETIME(3))
      ${credential} ${claimId===undefined?'':'AND o.claim_id=?'}`,
  [operationId,localId,...filter.values,pilot.startsAt.replace('T',' ').replace('Z',''),pilot.endsAt.replace('T',' ').replace('Z',''),
    ...(claimId===undefined?[]:[claimId])]);
  return rows.length===1;
}

/** Caller holds local -> turno -> operation locks. The sole quota row must be this operation, not zero. */
export async function assertProductionPilotDispatch(connection:PoolConnection,pilot:ProductionPilotContract,
  localId:number,operationId:string):Promise<void>{
  if(!await productionPilotCreationAllowed(connection,pilot,localId,operationId,'creation_credentials'))throw new ProductionPilotAdmissionError();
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
