import type { PoolConnection,RowDataPacket } from 'mysql2/promise';
import { validId } from '../../mercadopago/oauth/oauth.types';
import { validPilotOperationLimit,type ProductionPilotContract } from './financial.policy';
import { amountInCents,financialEvidenceObject,type OrderSnapshot } from './orders.gateway';
import { provesAppliedCredit } from './orders.evidence';
import { assessOrder } from './orders.reconcile';

export interface PilotQuotaOperation{
  id:string;local_id:number;turn_state:string;amount:string;currency:string;
  application_id:string;seller_id:string;external_reference:string;
  create_admitted_at:unknown;credential_revision_used:number|null;cancel_idempotency_key:string|null;
  order_id:string|null;checkout_state:string;checkout_url:string|null;
  payment_state:string;accredited_amount:string;refunded_amount:string;financial_evidence:unknown;
  provider_status:string|null;provider_status_detail:string|null;provider_updated_at:string|null;
  verified_at:unknown;paid_at:unknown;cancellation_reason:string|null;
  requires_review:number;review_reason:string|null;last_error_code:string|null;next_reconcile_at:unknown;
  claim_id:string|null;claim_action:string|null;claim_expires_at:unknown;mutation_started:number;
}
export type PilotResolution='paid'|'closed_unpaid'|'refunded'|'never_sent'|'blocked';
const transactionFields=new Set(['id','payment_id','transaction_id','case_id','reference_id','status','status_detail',
  'amount','paid_amount','refunded_amount','currency']);
function transactions(value:unknown):Record<string,string>[]|null{
  if(!Array.isArray(value)||value.length>100)return null;
  const out:Record<string,string>[]=[];
  for(const item of value){
    const row=financialEvidenceObject(item);if(!row)return null;
    const safe:Record<string,string>={};
    for(const [key,entry] of Object.entries(row)){
      if(!transactionFields.has(key)||typeof entry!=='string'||!/^[A-Za-z0-9_.:-]{1,64}$/.test(entry))return null;
      safe[key]=entry;
    }
    out.push(safe);
  }
  return out;
}
function storedRoot(row:PilotQuotaOperation){
  const saved=financialEvidenceObject(row.financial_evidence);
  if(!saved||'lastObservation'in saved||'truncated'in saved)return null;
  const order=financialEvidenceObject(saved.order),presence=financialEvidenceObject(saved.evidencePresence);
  if(!order||!presence||order.id!==row.order_id||row.external_reference!==row.id||order.currency!=='ARS'
    ||typeof order.status!=='string'||order.status!==row.provider_status||order.status_detail!==row.provider_status_detail
    ||!(order.status_detail===null||typeof order.status_detail==='string')
    ||amountInCents(order.total_amount)!==amountInCents(row.amount))return null;
  if(order.updated_at!==null&&(typeof order.updated_at!=='string'||!Number.isFinite(Date.parse(order.updated_at))))return null;
  if(row.provider_updated_at!==null&&(typeof order.updated_at!=='string'
    ||Date.parse(order.updated_at)!==Date.parse(row.provider_updated_at)))return null;
  return {saved,presence,status:order.status,detail:order.status_detail,updatedAt:order.updated_at,totalPaid:order.total_paid_amount};
}
type StoredRoot=NonNullable<ReturnType<typeof storedRoot>>;

/** The stored presence bits describe the provider reading, not the normalized array length. */
function normalizedCreditRoot({saved,presence,updatedAt}:StoredRoot,row:PilotQuotaOperation):boolean{
  if(typeof saved.order!=='object'||typeof saved.evidencePresence!=='object'
    ||(updatedAt===null)!==(row.provider_updated_at===null)||presence.payments!==true)return false;
  return ['payments','refunds','chargebacks'].every(key=>{
    const explicit=presence[key],list=saved[key];
    if(typeof explicit!=='boolean')return false;
    if(!explicit&&!(key in saved))return true;
    return Array.isArray(list)&&(explicit||list.length===0)&&list.every(item=>typeof item==='object')
      &&transactions(list)!==null;
  });
}

/** Project only complete normalized evidence for the strict unpaid/refund assessor. */
function storedSnapshot(row:PilotQuotaOperation,root:StoredRoot):OrderSnapshot|null{
  const {saved,presence,status,detail,updatedAt,totalPaid}=root;
  if(!['payments','refunds','chargebacks'].every(key=>presence[key]===true)||typeof totalPaid!=='string')return null;
  const payments=transactions(saved.payments),refunds=transactions(saved.refunds),chargebacks=transactions(saved.chargebacks);
  if(!payments||!refunds||!chargebacks)return null;
  return {id:row.order_id!,sellerId:row.seller_id,applicationId:row.application_id,externalReference:row.external_reference,
    amount:row.amount,currency:'ARS',status,statusDetail:detail,checkoutUrl:null,
    updatedAt,totalPaidAmount:totalPaid,
    evidencePresence:{payments:true,refunds:true,chargebacks:true},transactions:{payments,refunds,chargebacks}};
}

/** Financial resolution, not an acknowledgement, UI state or permission to reopen the old Checkout. */
export function classifyPilotResolution(row:PilotQuotaOperation):PilotResolution{
  try{
    if(row.currency!=='ARS'||amountInCents(row.amount)<=0n||row.requires_review!==0||row.review_reason!==null
      ||row.claim_id!==null||row.claim_action!==null||row.claim_expires_at!==null||row.checkout_url!==null)return 'blocked';
    const accredited=amountInCents(row.accredited_amount),refunded=amountInCents(row.refunded_amount);
    if(row.create_admitted_at===null){
      // A residual queue timestamp from hold cancellation has no remote authority for never-admitted work.
      return row.turn_state==='cancelado'&&['admin','expired'].includes(row.cancellation_reason??'')
        &&row.checkout_state==='rejected'&&row.order_id===null&&row.mutation_started===0
        &&row.credential_revision_used===null&&row.cancel_idempotency_key===null
        &&row.payment_state==='none'&&accredited===0n&&refunded===0n&&row.financial_evidence===null
        &&row.provider_status===null&&row.provider_status_detail===null&&row.provider_updated_at===null
        &&row.verified_at===null&&row.paid_at===null
        &&(row.last_error_code===null||row.last_error_code==='PET_INTEGRATION_UNAVAILABLE')?'never_sent':'blocked';
    }
    if(row.order_id===null||row.verified_at==null||row.next_reconcile_at!==null||row.last_error_code!==null
      ||!['ready','rejected'].includes(row.checkout_state))return 'blocked';
    const root=storedRoot(row);if(!root)return 'blocked';
    const expected=amountInCents(row.amount);
    if(row.payment_state==='paid'){
      return accredited===expected&&refunded===0n&&row.paid_at!=null&&row.cancellation_reason===null
        &&['activo','completado'].includes(row.turn_state)&&normalizedCreditRoot(root,row)
        &&provesAppliedCredit(root.saved,row.amount,row.order_id)?'paid':'blocked';
    }
    const snapshot=storedSnapshot(row,root);if(!snapshot)return 'blocked';
    const assessment=assessOrder(snapshot,row.amount);
    if(assessment.open||assessment.incomplete||assessment.review!==null||assessment.paymentState!==row.payment_state
      ||assessment.accredited!==accredited||assessment.refunded!==refunded)return 'blocked';
    // The financial assessor preserves history; eligibility additionally rejects another pending/partial capture.
    if(!snapshot.transactions.payments.every(payment=>
      !['in_process','pending','pending_capture'].includes(payment.status_detail??'')&&(
      payment.status==='processed'&&payment.status_detail==='accredited'
        ?amountInCents(payment.paid_amount)===amountInCents(payment.amount)
        :['rejected','canceled','cancelled'].includes(payment.status??''))))return 'blocked';
    if(row.payment_state==='closed_unpaid'&&accredited===0n&&refunded===0n&&row.turn_state==='cancelado')return 'closed_unpaid';
    const closedOrder=['refunded','canceled','cancelled'].includes(snapshot.status)
      ||snapshot.status==='processed'&&snapshot.statusDetail==='accredited';
    if(row.payment_state==='refunded'&&accredited===expected&&refunded===expected&&row.paid_at!=null
      &&closedOrder&&['cancelado','completado'].includes(row.turn_state))return 'refunded';
    return 'blocked';
  }catch{return 'blocked';}
}

const review421Operation='0f5e184b-89d5-46a7-be12-a81d29732524';
const review421Order='ORD01M998F2GTZRRTCE5WF7AVBQR0';
const review421Request='1a2065d8-d12e-4d90-89aa-efa5e229aa3d';
const review421Sunset='2026-12-18 00:00:00.000'; // UTC; cannot be extended by the pilot window.

/** One additional test from the reviewed 2-row history. Never classifies the old Order as financially resolved. */
async function allowsReview421(reader:Pick<PoolConnection,'query'>,localId:number,total:number,
  blocked:PilotQuotaOperation,ownOperationId?:string,pilot?:ProductionPilotContract):Promise<boolean>{
  const pin=pilot?.review421EvidenceSha256;
  if(!pilot||!pin||localId!==8||pilot.localId!==8||pilot.slug!=='pelu2'||pilot.clienteId!==15||pilot.amount!=='100.00'
    ||total!==(ownOperationId===undefined?2:3)||blocked.id!==review421Operation||blocked.order_id!==review421Order)return false;

  // PET_FINANCIAL_PILOT_REVIEW_421_EVIDENCE_SHA256 must be the SHA2 below from the
  // independently reviewed persisted snapshot; do not repin to bypass a subsequent observation.
  // Queue/attempt clocks, claims, generation and version are excluded from the pin.
  // An outstanding claim fails closed. A canceled, expired turn cannot expose Checkout via receipt.ts,
  // even if the pre-existing hold closure left a stored URL; the pin binds that residual state too.
  // A later Order response in the append-only journal vetoes even before evidence is applied.
  const [approved]=await reader.query<RowDataPacket[]>(`SELECT o.id FROM pet_booking_operations o
    JOIN locales l ON l.id=o.local_id AND l.slug='pelu2' AND l.business_type='PET_GROOMING'
    JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
    WHERE o.local_id=? AND o.id=? AND o.order_id=? AND o.turno_id=421 AND o.cliente_original_id=15
      AND o.deposit_required=1 AND o.environment='production' AND o.amount=100.00 AND o.currency='ARS'
      AND o.application_id=? AND o.seller_id=? AND o.binding_id=? AND o.external_reference=o.id
      AND o.create_admitted_at IS NOT NULL AND t.estado='cancelado' AND o.expires_at<=UTC_TIMESTAMP(3)
      AND o.checkout_state IN ('dispatched','ready','rejected','uncertain') AND o.payment_state='none'
      AND o.accredited_amount=0 AND o.refunded_amount=0 AND o.paid_at IS NULL
      AND o.requires_review=1 AND o.review_reason='REMOTE_UNCERTAIN' AND o.last_error_code='PET_ORDER_NOT_FOUND'
      AND o.claim_id IS NULL AND o.claim_action IS NULL AND o.claim_expires_at IS NULL
      AND UTC_TIMESTAMP(3)>=CAST(? AS DATETIME(3)) AND UTC_TIMESTAMP(3)<CAST(? AS DATETIME(3))
      AND UTC_TIMESTAMP(3)<CAST(? AS DATETIME(3))
      AND SHA2(CAST(JSON_ARRAY(o.provider_status,o.provider_status_detail,o.provider_updated_at,
        o.verified_at,o.financial_evidence,o.checkout_state,o.checkout_url,o.cancellation_reason) AS CHAR),256)=?
      AND EXISTS (SELECT 1 FROM pet_financial_attempt_events a
        WHERE a.local_id=o.local_id AND a.operation_id=o.id AND a.kind IN ('get','cancel') AND a.phase='headers'
          AND JSON_EXTRACT(a.facts,'$.httpStatus')=404 AND JSON_UNQUOTE(JSON_EXTRACT(a.facts,'$.requestId'))=?
          AND NOT EXISTS (SELECT 1 FROM pet_financial_attempt_events e
            WHERE e.local_id=o.local_id AND e.operation_id=o.id AND e.created_at>=a.created_at
              AND e.phase IN ('headers','result') AND (
                JSON_EXTRACT(e.facts,'$.httpStatus') BETWEEN 200 AND 299
                OR JSON_CONTAINS_PATH(e.facts,'one','$.verifiedOrderId','$.candidateOrderId','$.providerOrder',
                  '$.providerTransactions','$.evidencePresence'))))`,
  [localId,review421Operation,review421Order,pilot.applicationId,pilot.sellerId,pilot.bindingId,
    pilot.startsAt.replace('T',' ').replace('Z',''),pilot.endsAt.replace('T',' ').replace('Z',''),review421Sunset,
    pin,review421Request]);
  return approved.length===1&&approved[0]?.id===review421Operation;
}

/** Caller owns local X for admission; unlocked callers only obtain a non-durable readiness snapshot.
 * Count ALL historical financial rows of the local, not a resettable window/customer/receiver subset. */
export async function productionPilotQuotaAvailable(reader:Pick<PoolConnection,'query'>,localId:number,limit:number,
  ownOperationId?:string,pilot?:ProductionPilotContract):Promise<boolean>{
  if(!validId(localId)||!validPilotOperationLimit(limit))return false;
  const [counts]=await reader.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM pet_booking_operations
    WHERE local_id=? AND deposit_required=1`,[localId]);
  const total=Number(counts[0]?.total);
  if(!Number.isSafeInteger(total)||total<0||(ownOperationId===undefined?total>=limit:total===0||total>limit))return false;
  if(total===0)return true;
  const [rows]=await reader.query<(PilotQuotaOperation&RowDataPacket)[]>(`SELECT o.id,o.local_id,t.estado AS turn_state,o.amount,o.currency,
    o.application_id,o.seller_id,o.external_reference,o.create_admitted_at,o.credential_revision_used,o.cancel_idempotency_key,
    o.order_id,o.checkout_state,o.checkout_url,o.payment_state,o.accredited_amount,o.refunded_amount,o.financial_evidence,
    o.provider_status,o.provider_status_detail,DATE_FORMAT(o.provider_updated_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS provider_updated_at,
    o.verified_at,o.paid_at,o.cancellation_reason,o.requires_review,o.review_reason,o.last_error_code,o.next_reconcile_at,
    o.claim_id,o.claim_action,o.claim_expires_at,
    EXISTS(SELECT 1 FROM pet_financial_attempt_events e WHERE e.local_id=o.local_id AND e.operation_id=o.id
      AND e.kind IN ('create','cancel') AND e.phase='started') AS mutation_started
    FROM pet_booking_operations o LEFT JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
    WHERE o.local_id=? AND o.deposit_required=1`,[localId]);
  if(rows.length!==total||rows.some(row=>row.local_id!==localId)
    ||(ownOperationId!==undefined&&rows.filter(row=>row.id===ownOperationId).length!==1))return false;
  const blocked=rows.filter(row=>row.id!==ownOperationId&&classifyPilotResolution(row)==='blocked');
  return blocked.length===0||(blocked.length===1&&await allowsReview421(reader,localId,total,blocked[0]!,ownOperationId,pilot));
}
