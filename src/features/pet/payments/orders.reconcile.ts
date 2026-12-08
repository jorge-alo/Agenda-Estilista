import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { FinancialCredentialResolver } from './credentials';
import { amountInCents, hasCompleteOrderEvidence, hasVerifiedUnpaidEvidence, orderSearchRange, OrdersGatewayError,
  boundedOrderObservation,financialEvidenceObject,checkoutAlreadyBlocked,isAwaitingPayerObservation,
  isProductionPilotOrderPayload,orderObservation,withInitialNavigation,
  type InitialNavigationHistory,type OrderSnapshot,type OrdersGateway } from './orders.gateway';
import { financialScopeFilter, matchesFinancialScope, type FinancialOperationScope } from './financial.policy';
import type { FinancialDiagnostics } from './financial.diagnostics';
import { safeCheckoutUrl } from './receipt';
import { isPetRolloutLocal, readPetRolloutLocal, resolvePetRolloutLocalId } from '../shared/rolloutScope';
type RolloutEnvironment = Readonly<Record<string,string|undefined>>;

const PAGE_LOCALS = 20, PAGE_OPERATIONS = 10, CLAIM_SECONDS = 30;
type Database = Pick<Pool, 'query' | 'getConnection'>;
type PaymentState = 'pending' | 'processing' | 'paid' | 'closed_unpaid' | 'refunded' | 'disputed';
type ReviewCode = 'FINANCIAL_MISMATCH' | 'UNKNOWN_PROVIDER_STATE' | 'DISPUTED' | 'PARTIAL_REFUND'
  | 'PAYMENT_LATE' | 'PAYMENT_WITHOUT_ACTIVE_RESERVATION' | 'REMOTE_UNCERTAIN' | 'CREDENTIAL_UNAVAILABLE';
interface Candidate extends RowDataPacket { local_id: number; id: string; }
interface Claimed extends RowDataPacket,InitialNavigationHistory {
  cliente_original_id: number;
  id: string; local_id: number; turno_id: number; amount: string; created_at: string; expires_at: string;
  created_iso: string; create_admitted_iso: string | null;
  application_id: string; environment: 'test' | 'production'; seller_id: string; account_id: number; binding_id: number;
  external_reference: string; order_id: string | null; checkout_state: string; payment_state: PaymentState;
  accredited_amount: string; refunded_amount: string; financial_evidence: unknown; provider_status: string | null;
  provider_status_detail: string | null; provider_updated_at: string | null; create_admitted_at: string | null;
  cancel_idempotency_key: string | null; cancellation_reason: string | null; requires_review: number;
  review_reason: string | null; next_reconcile_at: string | null; reconcile_generation: number;
  review_acknowledged_at:string|null;
  claim_id: string | null; claim_action: string | null; turn_state: string; last_attempt_at: string | null;
  previous_delay_seconds: number | null;
  order_payload:string;order_payload_hash:Buffer;checkout_url:string|null;
}
interface Work extends Claimed { claim_id: string; claim_action: 'get' | 'search' | 'cancel'; }
export interface FinancialOrderDispatcher { dispatchCreation(localId: number, operationId: string): Promise<{ status: string; code?: string }> }
export interface ReconcileCycleResult { locals: number; processed: number; deferred: number; failures: number; nextLocalId: number }

function cents(value: unknown): bigint | null {
  try { return amountInCents(value); } catch { return null; }
}
function uniqueEvidence(items: Record<string,string>[]): Record<string,string>[] | null {
  const byId = new Map<string,string>();
  const unique: Record<string,string>[] = [];
  for (const item of items) {
    const id = item.id;
    if (!id) return null;
    const encoded = JSON.stringify(Object.keys(item).sort().map(key => [key,item[key]]));
    const previous = byId.get(id);
    if (previous !== undefined) { if (previous !== encoded) return null; continue; }
    byId.set(id,encoded); unique.push(item);
  }
  return unique;
}
function canonicalJson(value:unknown):string{
  if(Array.isArray(value))return`[${value.map(canonicalJson).join(',')}]`;
  if(value&&typeof value==='object')return`{${Object.keys(value as Record<string,unknown>).sort()
    .map(key=>`${JSON.stringify(key)}:${canonicalJson((value as Record<string,unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
function evidenceChanged(previous:unknown,currentJson:string):boolean{
  if(previous===null)return true;
  try{const old=typeof previous==='string'?JSON.parse(previous):previous;return canonicalJson(old)!==canonicalJson(JSON.parse(currentJson));}
  catch{return true;}
}
/** One bounded latest observation, never a recursive history or a replacement for verified facts. */
function retainEvidence(previous:unknown,observation:string):string{
  let saved:unknown=previous;
  try{if(typeof saved==='string')saved=JSON.parse(saved) as unknown;}catch{saved=null;}
  const base=saved&&typeof saved==='object'&&!Array.isArray(saved)?{...saved as Record<string,unknown>}:{};
  delete base.lastObservation;
  return JSON.stringify({...base,lastObservation:JSON.parse(observation) as unknown});
}
interface Assessment {
  paymentState: PaymentState | null; accredited: bigint | null; refunded: bigint | null;
  review: ReviewCode | null; open: boolean; safeEvidence: string; incomplete?: boolean;
}
export function assessOrder(snapshot: OrderSnapshot, expectedAmount: string): Assessment {
  const expected = cents(expectedAmount), payments = uniqueEvidence(snapshot.transactions.payments);
  const refunds = uniqueEvidence(snapshot.transactions.refunds), chargebacks = uniqueEvidence(snapshot.transactions.chargebacks);
  const raw=orderObservation(snapshot);
  const safeEvidence = JSON.stringify(raw);
  if (expected === null) {
    return { paymentState:null,accredited:null,refunded:null,review:'FINANCIAL_MISMATCH',open:true,safeEvidence:'{}' };
  }
  if (!hasCompleteOrderEvidence(snapshot)) {
    // The evidence budget must not bypass preservation of prior verified facts on a partial response.
    const observation=safeEvidence.length<=60000?safeEvidence:JSON.stringify({order:raw.order,evidencePresence:raw.evidencePresence,
      truncated:true,observedCounts:{payments:snapshot.evidencePresence?.payments?snapshot.transactions.payments.length:null,
        refunds:snapshot.evidencePresence?.refunds?snapshot.transactions.refunds.length:null,
        chargebacks:snapshot.evidencePresence?.chargebacks?snapshot.transactions.chargebacks.length:null}});
    return { paymentState:null,accredited:null,refunded:null,review:'UNKNOWN_PROVIDER_STATE',open:true,safeEvidence:observation,incomplete:true };
  }
  if (safeEvidence.length > 60000) {
    return { paymentState:null,accredited:null,refunded:null,review:'FINANCIAL_MISMATCH',open:true,safeEvidence:'{}' };
  }
  if (payments === null || refunds === null || chargebacks === null) {
    return { paymentState:null,accredited:null,refunded:null,review:'FINANCIAL_MISMATCH',open:true,safeEvidence };
  }
  const paymentIds = new Set(payments.map(payment => payment.id));
  let accredited = 0n, processing = false, pending = false;
  for (const payment of payments) {
    if ((payment.currency !== undefined && payment.currency !== 'ARS')) {
      return { paymentState:null,accredited:null,refunded:null,review:'FINANCIAL_MISMATCH',open:true,safeEvidence };
    }
    if (payment.status === 'processed' && payment.status_detail === 'accredited') {
      const paid = cents(payment.paid_amount), amount = cents(payment.amount);
      if (paid === null || amount === null || paid <= 0n || paid > amount) {
        return { paymentState:null,accredited:null,refunded:null,review:'FINANCIAL_MISMATCH',open:true,safeEvidence };
      }
      accredited += paid;
    } else if (['processing','in_process'].includes(payment.status ?? '') || ['in_process','pending'].includes(payment.status_detail ?? '')) {
      processing = true;
    } else if (['pending','authorized'].includes(payment.status ?? '') || payment.status_detail === 'pending_capture') {
      pending = true;
    } else if (['rejected','cancelled','canceled'].includes(payment.status ?? '')) {
      // A rejected attempt is activity, not proof that the complete history is unpaid.
    } else if (payment.status !== undefined) {
      return { paymentState:null,accredited:null,refunded:null,review:'UNKNOWN_PROVIDER_STATE',open:true,safeEvidence };
    }
  }
  if (cents(snapshot.totalPaidAmount) !== accredited) {
    return { paymentState:null,accredited:null,refunded:null,review:'FINANCIAL_MISMATCH',open:true,safeEvidence };
  }
  let refundTotal = 0n, pendingRefund = false;
  for (const refund of refunds) {
    if (!refund.transaction_id || !paymentIds.has(refund.transaction_id)) {
      return { paymentState:null,accredited:null,refunded:null,review:'FINANCIAL_MISMATCH',open:true,safeEvidence };
    }
    if (refund.status === 'approved') {
      const amount = cents(refund.amount);
      if (amount === null || amount <= 0n) return { paymentState:null,accredited:null,refunded:null,review:'FINANCIAL_MISMATCH',open:true,safeEvidence };
      refundTotal += amount;
    } else if (refund.status === 'pending' || refund.status === 'processing') pendingRefund = true;
    else return { paymentState:null,accredited:null,refunded:null,review:'UNKNOWN_PROVIDER_STATE',open:true,safeEvidence };
  }
  if (chargebacks.length) {
    const disputed = chargebacks.every(item => item.status && ['opened','pending','in_review','closed'].includes(item.status));
    return { paymentState:disputed?'disputed':null,accredited,refunded:refundTotal,
      review:disputed?'DISPUTED':'UNKNOWN_PROVIDER_STATE',open:true,safeEvidence };
  }
  if (payments.some(payment => payment.refunded_amount !== undefined)) {
    const aggregate = payments.reduce<bigint | null>((sum,payment) => {
      const value = payment.refunded_amount === undefined ? 0n : cents(payment.refunded_amount);
      return sum === null || value === null ? null : sum + value;
    },0n);
    if (aggregate === null || (refunds.length > 0 && aggregate !== refundTotal)) {
      return { paymentState:null,accredited:null,refunded:null,review:'FINANCIAL_MISMATCH',open:true,safeEvidence };
    }
    refundTotal = aggregate;
  }
  if (refundTotal > accredited) return { paymentState:null,accredited:null,refunded:null,review:'FINANCIAL_MISMATCH',open:true,safeEvidence };
  if (refundTotal > 0n && refundTotal < accredited) {
    return { paymentState:'paid',accredited,refunded:refundTotal,review:'PARTIAL_REFUND',open:true,safeEvidence };
  }
  if (refundTotal === accredited && accredited > 0n) {
    return { paymentState:'refunded',accredited,refunded:refundTotal,review:null,open:pendingRefund,safeEvidence };
  }
  if (snapshot.status === 'processed' && snapshot.statusDetail === 'accredited') {
    if (accredited !== expected) return { paymentState:accredited>0n?'processing':null,accredited,
      refunded:refundTotal,review:'FINANCIAL_MISMATCH',open:true,safeEvidence };
    return { paymentState:'paid',accredited,refunded:refundTotal,review:null,open:pendingRefund,safeEvidence };
  }
  if (accredited > 0n) return { paymentState:'processing',accredited,refunded:refundTotal,
    review:accredited > expected ? 'FINANCIAL_MISMATCH' : null,open:true,safeEvidence };
  if (['cancelled','canceled','rejected'].includes(snapshot.status)) {
    return hasVerifiedUnpaidEvidence(snapshot)
      ? { paymentState:'closed_unpaid',accredited:0n,refunded:0n,review:null,open:false,safeEvidence }
      : { paymentState:null,accredited:null,refunded:null,review:'UNKNOWN_PROVIDER_STATE',open:true,safeEvidence };
  }
  if (processing || snapshot.status === 'processing') return { paymentState:'processing',accredited:0n,refunded:0n,review:null,open:true,safeEvidence };
  if (pending || snapshot.status === 'created' || snapshot.status === 'processed') {
    return { paymentState:'pending',accredited:0n,refunded:0n,review:null,open:true,safeEvidence };
  }
  return { paymentState:null,accredited:null,refunded:null,review:'UNKNOWN_PROVIDER_STATE',open:true,safeEvidence };
}

export function calculateReconcileBackoffMs(prior: number | null, retryAfterMs = 0): number {
  const intervals = [15,30,60,120,300];
  const next = prior === null ? 15 : intervals.find(value => value > prior) ?? 300;
  return Math.max(next * 1000, retryAfterMs);
}
function dbDateToIso(value: string): string {
  const iso = value.includes('T') ? value : `${value.replace(' ','T')}Z`;
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) throw new OrdersGatewayError('PET_ORDER_INVALID_RESPONSE');
  return new Date(time).toISOString();
}

/** Locks always local -> turno -> operation; discovery is read-only and bounded. */
export function createPetOrderReconciler(input: {
  db: Database; gateway: OrdersGateway; resolver: FinancialCredentialResolver; dispatcher: FinancialOrderDispatcher;
  scope?: FinancialOperationScope;
  diagnostics?:FinancialDiagnostics;
  rolloutEnv?:RolloutEnvironment;
}) {
  const { db,gateway,resolver,dispatcher } = input;
  // Runtime composition always supplies this; protocol-only test factories retain their contract.
  const transaction = <T>(localId:number,action:(connection:PoolConnection)=>Promise<T>) =>
    withLocalTransaction(db,localId,action,input.rolloutEnv);
  const filter = financialScopeFilter(input.scope, '');
  const claimFilter=input.scope?.pilot?financialScopeFilter(input.scope,'o'):{sql:'1=1',values:[]};
  const canonicalB1=(row:Claimed)=>row.environment==='production'&&isProductionPilotOrderPayload({externalReference:row.external_reference,
    amount:row.amount,payload:row.order_payload,payloadHash:row.order_payload_hash});
  // Every writer preserves the latch, even a recovery composition without initial-navigation permission.
  const isB1Operation=(row:Claimed)=>{
    const marker=financialEvidenceObject(row.financial_evidence)?.initialNavigation;
    return row.environment==='production'&&(canonicalB1(row)||marker==='blocked'||marker==='awaiting_payer');
  };
  const sameOrigin=(row:Claimed,work:Work)=>row.local_id===work.local_id&&row.id===work.id&&row.account_id===work.account_id
    &&row.binding_id===work.binding_id&&row.seller_id===work.seller_id&&row.application_id===work.application_id
    &&row.environment===work.environment&&row.external_reference===work.external_reference&&row.amount===work.amount
    &&row.cliente_original_id===work.cliente_original_id;
  /** A stale/lost monetary result cannot apply money, but must not forget observed activity for navigation. */
  async function blockInitialNavigation(connection:PoolConnection,row:Claimed,observation:string):Promise<void>{
    const previous=financialEvidenceObject(row.financial_evidence);
    if(previous?.initialNavigation==='blocked'&&row.checkout_url===null&&row.checkout_state==='rejected')return;
    const evidence=withInitialNavigation(retainEvidence(row.financial_evidence,observation),true);
    await connection.query(`UPDATE pet_booking_operations SET financial_evidence=CAST(? AS JSON),checkout_url=NULL,
      checkout_state='rejected',requires_review=1,
      review_reason=COALESCE(review_reason,'UNKNOWN_PROVIDER_STATE'),review_opened_at=COALESCE(review_opened_at,UTC_TIMESTAMP(3)),
      next_reconcile_at=UTC_TIMESTAMP(3),reconcile_generation=reconcile_generation+1,updated_at=UTC_TIMESTAMP(3),version=version+1
      WHERE id=? AND local_id=?`,[evidence,row.id,row.local_id]);
  }
  async function deferPrepared(localId:number,operationId:string):Promise<void> {
    await finishWithoutClaim(localId,operationId,'PET_INTEGRATION_UNAVAILABLE',15000);
  }
  async function finishWithoutClaim(localId:number,operationId:string,code:string,delayMs:number):Promise<void> {
    await transaction(localId,async(connection)=>{
      const [rows]=await connection.query<RowDataPacket[]>(`SELECT id FROM pet_booking_operations WHERE id=? AND local_id=?
        AND deposit_required=1 AND create_admitted_at IS NULL AND checkout_state='prepared' AND ${filter.sql}`,
      [operationId,localId,...filter.values]);
      if (!rows.length) return;
      const [refs]=await connection.query<RowDataPacket[]>('SELECT turno_id FROM pet_booking_operations WHERE id=? AND local_id=?',[operationId,localId]);
      if(refs.length!==1)return;
      await connection.query('SELECT id FROM turnos WHERE id=? AND local_id=? FOR UPDATE',[refs[0].turno_id,localId]);
      const [locked]=await connection.query<RowDataPacket[]>(`SELECT id FROM pet_booking_operations WHERE id=? AND local_id=?
        AND deposit_required=1 AND create_admitted_at IS NULL AND checkout_state='prepared' AND ${filter.sql} FOR UPDATE`,
      [operationId,localId,...filter.values]);
      if(!locked.length)return;
      await connection.query(`UPDATE pet_booking_operations SET last_error_code=?,last_attempt_at=UTC_TIMESTAMP(3),
        next_reconcile_at=TIMESTAMPADD(MICROSECOND,?,UTC_TIMESTAMP(3)),updated_at=UTC_TIMESTAMP(3),version=version+1
        WHERE id=? AND local_id=? AND create_admitted_at IS NULL`,[code,delayMs*1000,operationId,localId]);
    });
  }
  async function claim(localId:number,operationId:string):Promise<Work|null|Claimed> {
    return transaction(localId,async(connection)=>{
      const [refs]=await connection.query<RowDataPacket[]>('SELECT turno_id FROM pet_booking_operations WHERE id=? AND local_id=?',[operationId,localId]);
      if(refs.length!==1)return null;
      await connection.query('SELECT id FROM turnos WHERE id=? AND local_id=? FOR UPDATE',[refs[0].turno_id,localId]);
      const [rows]=await connection.query<Claimed[]>(`SELECT o.*,t.estado AS turn_state,
        DATE_FORMAT(o.created_at,'%Y-%m-%d %H:%i:%s.%f') AS created_iso,
        DATE_FORMAT(o.create_admitted_at,'%Y-%m-%d %H:%i:%s.%f') AS create_admitted_iso,
        IF(o.last_attempt_at IS NULL,NULL,TIMESTAMPDIFF(SECOND,o.last_attempt_at,o.next_reconcile_at)) AS previous_delay_seconds
        FROM pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
        WHERE o.id=? AND o.local_id=? AND o.deposit_required=1 AND ${claimFilter.sql} FOR UPDATE`,
      [operationId,localId,...claimFilter.values]);
      if(rows.length!==1)return null;
      const row=rows[0];
      if(input.scope && !matchesFinancialScope(input.scope,row))return null;
      const [due]=await connection.query<RowDataPacket[]>(`SELECT (
        ((o.next_reconcile_at IS NOT NULL AND o.next_reconcile_at<=UTC_TIMESTAMP(3))
          OR (o.next_reconcile_at IS NULL AND (o.checkout_state='prepared'
            OR (o.create_admitted_at IS NOT NULL AND o.payment_state IN ('none','pending','processing','disputed')))))
        AND (o.claim_id IS NULL OR o.claim_expires_at<=UTC_TIMESTAMP(3))) AS due
        FROM pet_booking_operations o WHERE o.id=? AND o.local_id=?`,[operationId,localId]);
      if(due[0]?.due!==1)return null;
      if(row.create_admitted_at===null && row.checkout_state==='prepared'){
        if(row.claim_id!==null)await connection.query(`UPDATE pet_booking_operations SET claim_id=NULL,claim_action=NULL,
          claim_expires_at=NULL,version=version+1 WHERE id=? AND local_id=? AND claim_id=?`,[operationId,localId,row.claim_id]);
        return {...row,claim_id:null,claim_action:null};
      }
      const shouldCancel = Boolean(row.order_id) && (row.turn_state==='cancelado' || row.cancellation_reason!==null
        || (await databaseExpired(connection,operationId,localId)))
        && !['paid','refunded','disputed'].includes(row.payment_state);
      const action: Work['claim_action']=shouldCancel?'cancel':row.order_id?'get':'search';
      const claimId=randomUUID();
      const cancelKey=action==='cancel'?(row.cancel_idempotency_key??randomUUID()):row.cancel_idempotency_key;
      const [updated]=await connection.query<ResultSetHeader>(`UPDATE pet_booking_operations SET claim_id=?,claim_action=?,
        claim_expires_at=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)),cancel_idempotency_key=COALESCE(cancel_idempotency_key,?),
        last_attempt_at=UTC_TIMESTAMP(3),updated_at=UTC_TIMESTAMP(3),version=version+1
        WHERE id=? AND local_id=? AND (claim_id IS NULL OR claim_expires_at<=UTC_TIMESTAMP(3))`,
        [claimId,action,CLAIM_SECONDS,cancelKey,operationId,localId]);
      if(updated.affectedRows!==1)return null;
      return { ...row,claim_id:claimId,claim_action:action,cancel_idempotency_key:cancelKey??null } as Work;
    });
  }
  async function fail(work:Work,code:string,retryAfterMs=0,snapshot?:OrderSnapshot):Promise<void>{
    await transaction(work.local_id,async(connection)=>{
      const [refs]=await connection.query<RowDataPacket[]>('SELECT turno_id FROM pet_booking_operations WHERE id=? AND local_id=?',[work.id,work.local_id]);
      if(refs.length!==1)return;
      await connection.query('SELECT id FROM turnos WHERE id=? AND local_id=? FOR UPDATE',[refs[0].turno_id,work.local_id]);
      const [rows]=await connection.query<Claimed[]>(`SELECT o.*,t.estado AS turn_state,
        DATE_FORMAT(o.create_admitted_at,'%Y-%m-%d %H:%i:%s.%f') AS create_admitted_iso,
        IF(o.last_attempt_at IS NULL,NULL,TIMESTAMPDIFF(SECOND,o.last_attempt_at,o.next_reconcile_at)) AS previous_delay_seconds
        FROM pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
        WHERE o.id=? AND o.local_id=? FOR UPDATE`,[work.id,work.local_id]);
      const row=rows[0];if(!row||!sameOrigin(row,work))return;
      // The association may have changed between application rollback and error cleanup.
      if(snapshot&&row.order_id!==null&&snapshot.id!==row.order_id)code='PET_ORDER_IDENTITY_MISMATCH';
      const identityMismatch=code==='PET_ORDER_IDENTITY_MISMATCH';
      const observation=!identityMismatch&&snapshot?.id===row.order_id&&isB1Operation(row)
        &&!isAwaitingPayerObservation(snapshot)?boundedOrderObservation(snapshot):null;
      const now=await readClock(connection), admitted=row.create_admitted_iso?Date.parse(dbDateToIso(row.create_admitted_iso)):Date.parse(now);
      const uncertainFor=Date.parse(now)-admitted;
      const immediateReview=['PET_ORDER_IDENTITY_MISMATCH','PET_ORDER_INVALID_PAYLOAD','PET_ORDER_INVALID_RESPONSE'].includes(code);
      const openReview=immediateReview||uncertainFor>=60000||observation!==null;
      if(observation!==null)await blockInitialNavigation(connection,row,observation);
      if(row.claim_id!==work.claim_id)return;
      const reason:ReviewCode=code==='PET_MP_CREDENTIAL_UNAVAILABLE'?'CREDENTIAL_UNAVAILABLE'
        :code==='PET_ORDER_IDENTITY_MISMATCH'||code==='PET_ORDER_INVALID_PAYLOAD'?'FINANCIAL_MISMATCH'
        :code==='PET_ORDER_INVALID_RESPONSE'?'UNKNOWN_PROVIDER_STATE':'REMOTE_UNCERTAIN';
      const delay=calculateReconcileBackoffMs(work.previous_delay_seconds,retryAfterMs);
      const [gen]=await connection.query<RowDataPacket[]>('SELECT reconcile_generation FROM pet_booking_operations WHERE id=? AND local_id=?',[work.id,work.local_id]);
      const newer=Number(gen[0]?.reconcile_generation)!==Number(work.reconcile_generation);
      await connection.query(`UPDATE pet_booking_operations SET claim_id=NULL,claim_action=NULL,claim_expires_at=NULL,
        checkout_state=IF(order_id IS NULL AND checkout_state='dispatched','uncertain',checkout_state),last_error_code=?,
        next_reconcile_at=IF(?,UTC_TIMESTAMP(3),TIMESTAMPADD(MICROSECOND,?,UTC_TIMESTAMP(3))),
        requires_review=IF(?,1,requires_review),review_reason=IF(?,IF(review_reason IN ('DISPUTED','FINANCIAL_MISMATCH')
          OR (? AND review_reason IN ('PAYMENT_LATE','PAYMENT_WITHOUT_ACTIVE_RESERVATION','PARTIAL_REFUND')),review_reason,?),review_reason),
        review_opened_at=IF(?,COALESCE(review_opened_at,UTC_TIMESTAMP(3)),review_opened_at),
        reconcile_generation=IF(?,reconcile_generation+1,reconcile_generation),updated_at=UTC_TIMESTAMP(3),version=version+1
        WHERE id=? AND local_id=? AND claim_id=?`,
        [code,newer,delay*1000,openReview,openReview,reason!=='FINANCIAL_MISMATCH',reason,openReview,newer,work.id,work.local_id,work.claim_id]);
    });
  }
  async function apply(work:Work,snapshot:OrderSnapshot):Promise<'applied'|'stale'|'lost'>{
    return transaction(work.local_id,async(connection)=>{
      const [refs]=await connection.query<RowDataPacket[]>('SELECT turno_id FROM pet_booking_operations WHERE id=? AND local_id=?',[work.id,work.local_id]);
      if(refs.length!==1)return 'lost';
      await connection.query('SELECT id FROM turnos WHERE id=? AND local_id=? FOR UPDATE',[refs[0].turno_id,work.local_id]);
      const [rows]=await connection.query<Claimed[]>(`SELECT o.*,t.estado AS turn_state,
        DATE_FORMAT(o.provider_updated_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS provider_updated_iso,
        IF(o.last_attempt_at IS NULL,NULL,TIMESTAMPDIFF(SECOND,o.last_attempt_at,o.next_reconcile_at)) AS previous_delay_seconds
        FROM pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
        WHERE o.id=? AND o.local_id=? FOR UPDATE`,[work.id,work.local_id]);
      const row=rows[0];if(!row||!sameOrigin(row,work))return 'lost';
      if(row.order_id!==null&&snapshot.id!==row.order_id)throw new OrdersGatewayError('PET_ORDER_IDENTITY_MISMATCH');
      const b1=isB1Operation(row),contradiction=b1&&!isAwaitingPayerObservation(snapshot);
      if(row.claim_id!==work.claim_id||row.reconcile_generation!==work.reconcile_generation){
        if(contradiction&&row.order_id!==null)await blockInitialNavigation(connection,row,boundedOrderObservation(snapshot));
        if(row.claim_id!==work.claim_id)return 'lost';
        await connection.query(`UPDATE pet_booking_operations SET claim_id=NULL,claim_action=NULL,claim_expires_at=NULL,
          next_reconcile_at=UTC_TIMESTAMP(3),updated_at=UTC_TIMESTAMP(3),version=version+1 WHERE id=? AND local_id=? AND claim_id=?`,
          [work.id,work.local_id,work.claim_id]);return 'stale';
      }
      const [clockRows]=await connection.query<RowDataPacket[]>(`SELECT DATE_FORMAT(UTC_TIMESTAMP(3),'%Y-%m-%dT%H:%i:%s.%fZ') AS now,
        (o.expires_at<=UTC_TIMESTAMP(3)) AS expired,(t.pet_deposit_expires_at=o.expires_at) AS coherent
        FROM pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id WHERE o.id=? AND o.local_id=?`,[work.id,work.local_id]);
      const now=String(clockRows[0]?.now),expired=clockRows[0]?.expired===1;
      const blocked=b1&&(contradiction||checkoutAlreadyBlocked(row)||expired||row.turn_state!=='pendiente_pago'||row.cancellation_reason!==null);
      const waiting=b1&&!blocked&&canonicalB1(row)&&Boolean(input.scope?.pilot)&&row.create_admitted_at!==null&&clockRows[0]?.coherent===1;
      const remoteTime=snapshot.updatedAt?Date.parse(snapshot.updatedAt):null;
      const storedTime=row.provider_updated_iso?Date.parse(row.provider_updated_iso):null;
      const technicalReview=row.requires_review===1
        &&['REMOTE_UNCERTAIN','CREDENTIAL_UNAVAILABLE','UNKNOWN_PROVIDER_STATE'].includes(row.review_reason??'');
      const navigationRecovery=remoteTime===null&&storedTime!==null&&waiting&&!contradiction&&work.claim_action==='get'
        &&row.order_id===snapshot.id&&technicalReview;
      const fillMissingUrl=remoteTime===null&&waiting&&row.requires_review===0&&work.claim_action==='get'
        &&row.order_id===snapshot.id&&row.checkout_url===null&&snapshot.checkoutUrl!==null;
      if(fillMissingUrl||navigationRecovery||(storedTime!==null&&(remoteTime===null||remoteTime<storedTime))){
        if(contradiction&&row.order_id!==null)await blockInitialNavigation(connection,row,boundedOrderObservation(snapshot));
        else if(fillMissingUrl){
          // An undated GET can fill a missing link, never replace one or apply financial evidence.
          await connection.query(`UPDATE pet_booking_operations SET checkout_url=?,checkout_state='ready'
            WHERE id=? AND local_id=? AND order_id=? AND checkout_url IS NULL AND claim_id=? AND reconcile_generation=?
            AND expires_at>UTC_TIMESTAMP(3)`,[snapshot.checkoutUrl,row.id,work.local_id,snapshot.id,work.claim_id,work.reconcile_generation]);
        }else if(navigationRecovery){
          const pollSeconds=await nextPollSeconds(connection,row.id,work.local_id);
          await connection.query(`UPDATE pet_booking_operations SET checkout_url=COALESCE(checkout_url,?),
            checkout_state=IF(COALESCE(checkout_url,?) IS NOT NULL,'ready',checkout_state),
            requires_review=0,review_reason=NULL,review_opened_at=NULL,review_acknowledged_at=NULL,review_actor_user_id=NULL,
            review_resolved_at=UTC_TIMESTAMP(3),last_error_code=NULL
            WHERE id=? AND local_id=? AND order_id=? AND claim_id=? AND reconcile_generation=?
              AND checkout_state IN ('dispatched','uncertain','ready') AND expires_at>UTC_TIMESTAMP(3)`,
            [snapshot.checkoutUrl,snapshot.checkoutUrl,row.id,work.local_id,snapshot.id,work.claim_id,work.reconcile_generation]);
          await scheduleSuccessfulClaim(connection,row,work,pollSeconds,false);return 'stale';
        }
        await scheduleSuccessfulClaim(connection,row,work,15,false);return 'stale';
      }
      // A compatible initial observation is navigation information only, regardless of an open review or missing URL.
      let assessment:Assessment=waiting?{paymentState:null,accredited:null,refunded:null,review:null,open:true,
        safeEvidence:boundedOrderObservation(snapshot),incomplete:!hasCompleteOrderEvidence(snapshot)}:assessOrder(snapshot,row.amount);
      const contradictsHistory=assessment.paymentState==='closed_unpaid'
        && ((cents(row.accredited_amount)??0n)>0n||(cents(row.refunded_amount)??0n)>0n
          ||['paid','refunded','disputed'].includes(row.payment_state));
      if(contradictsHistory)assessment={...assessment,paymentState:null,accredited:null,refunded:null,
        review:'FINANCIAL_MISMATCH',open:true};
      let safeEvidence=assessment.incomplete||contradictsHistory
        ? retainEvidence(row.financial_evidence,assessment.safeEvidence):assessment.safeEvidence;
      if(snapshot.observedPaymentMethod&&assessment.paymentState==='paid'&&!assessment.review&&!assessment.open
        &&assessment.accredited===cents(row.amount)&&assessment.refunded===0n){
        safeEvidence=JSON.stringify({...financialEvidenceObject(safeEvidence),observedPaymentMethod:snapshot.observedPaymentMethod});
      }
      if(b1)safeEvidence=withInitialNavigation(safeEvidence,blocked);
      const financialMismatch=assessment.review==='FINANCIAL_MISMATCH';
      let paymentState=assessment.paymentState??row.payment_state;
      let accredited=assessment.accredited??cents(row.accredited_amount)??0n;
      let refunded=assessment.refunded??cents(row.refunded_amount)??0n;
      if(row.payment_state==='disputed')paymentState='disputed';
      else if(row.payment_state==='refunded'&&paymentState==='paid')paymentState='refunded';
      else if(['paid','refunded'].includes(row.payment_state)&&!['paid','refunded','disputed'].includes(paymentState))paymentState=row.payment_state;
      else if(row.payment_state==='closed_unpaid'&&['pending','processing'].includes(paymentState))paymentState='closed_unpaid';
      if(['paid','refunded','disputed'].includes(row.payment_state)&&accredited<(cents(row.accredited_amount)??0n))accredited=cents(row.accredited_amount)??accredited;
      if(refunded<(cents(row.refunded_amount)??0n))refunded=cents(row.refunded_amount)??refunded;
      let review=assessment.review;
      let lateReason:string|null=null;
      const expectedCents=cents(row.amount);
      const freshFullPayment=assessment.paymentState==='paid'&&assessment.review===null
        &&assessment.accredited!==null&&assessment.accredited===expectedCents&&assessment.refunded===0n;
      const canCloseTechnical=Boolean(row.requires_review&&['REMOTE_UNCERTAIN','CREDENTIAL_UNAVAILABLE','UNKNOWN_PROVIDER_STATE'].includes(row.review_reason??'')
        &&!review);
      const mayConfirm=freshFullPayment&&(!row.requires_review||canCloseTechnical);
      const expiredPending=row.turn_state==='pendiente_pago'&&expired;
      if(expiredPending){
        const [turnUpdate]=await connection.query<ResultSetHeader>(`UPDATE turnos SET estado='cancelado'
          WHERE id=? AND local_id=? AND estado='pendiente_pago' AND pet_deposit_expires_at<=UTC_TIMESTAMP(3)`,[row.turno_id,work.local_id]);
        if(turnUpdate.affectedRows===1&&paymentState==='paid')lateReason='PAYMENT_LATE';
      }else if(mayConfirm&&row.turn_state==='pendiente_pago'){
        const [turnUpdate]=await connection.query<ResultSetHeader>(`UPDATE turnos SET estado='activo'
          WHERE id=? AND local_id=? AND mascota_id IS NOT NULL AND estado='pendiente_pago'
            AND pet_deposit_expires_at>UTC_TIMESTAMP(3)`,[row.turno_id,work.local_id]);
        if(turnUpdate.affectedRows!==1){
          const [state]=await connection.query<RowDataPacket[]>('SELECT estado FROM turnos WHERE id=? AND local_id=?',[row.turno_id,work.local_id]);
          if(state[0]?.estado==='cancelado')lateReason=row.cancellation_reason==='expired'?'PAYMENT_LATE':'PAYMENT_WITHOUT_ACTIVE_RESERVATION';
        }
      }else if(paymentState==='paid'&&row.turn_state==='cancelado'){
        lateReason=row.cancellation_reason==='expired'?'PAYMENT_LATE':'PAYMENT_WITHOUT_ACTIVE_RESERVATION';
      }
      if(lateReason)review=lateReason as ReviewCode;
      if(paymentState==='disputed')review='DISPUTED';
      if(refunded>accredited){paymentState=row.payment_state;accredited=cents(row.accredited_amount)??0n;refunded=cents(row.refunded_amount)??0n;review='FINANCIAL_MISMATCH';}
      const keepCommercialReview=assessment.incomplete&&['PAYMENT_LATE','PAYMENT_WITHOUT_ACTIVE_RESERVATION','PARTIAL_REFUND'].includes(row.review_reason??'');
      const reviewPriority = row.review_reason==='DISPUTED'||row.review_reason==='FINANCIAL_MISMATCH'||keepCommercialReview
        ? row.review_reason : review??lateReason??null;
      const clearTechnicalReview=Boolean(row.requires_review&&['REMOTE_UNCERTAIN','CREDENTIAL_UNAVAILABLE','UNKNOWN_PROVIDER_STATE'].includes(row.review_reason??'')
        &&!reviewPriority);
      const resolvedRefund=Boolean(row.requires_review&&['PAYMENT_LATE','PAYMENT_WITHOUT_ACTIVE_RESERVATION','PARTIAL_REFUND'].includes(row.review_reason??'')
        &&assessment.paymentState==='refunded'&&assessment.review===null&&assessment.accredited!==null
        &&assessment.accredited>0n&&assessment.accredited===assessment.refunded
        &&assessment.accredited===accredited&&assessment.refunded===refunded&&refunded===accredited
        &&assessment.accredited===expectedCents&&!reviewPriority);
      const finalReviewReason=reviewPriority??(clearTechnicalReview||resolvedRefund?null:row.review_reason);
      const finalReviewRequired=finalReviewReason===null?0:1;
      const newReview=finalReviewReason!==null&&(finalReviewReason!==row.review_reason
        ||Boolean(row.requires_review&&row.review_acknowledged_at&&reviewPriority&&evidenceChanged(row.financial_evidence,safeEvidence)));
      const due=assessment.open||['FINANCIAL_MISMATCH','UNKNOWN_PROVIDER_STATE','DISPUTED','PARTIAL_REFUND'].includes(review??'');
      const pollSeconds=due?await nextPollSeconds(connection,row.id,work.local_id):null;
      const checkoutClosed=['paid','refunded','closed_unpaid','disputed'].includes(paymentState)
        ||row.turn_state==='cancelado'||expiredPending;
      const priorUrl=row.order_id===snapshot.id?safeCheckoutUrl(row.checkout_url):null;
      const publish=waiting&&!finalReviewRequired;
      let checkoutUrl=snapshot.checkoutUrl??row.checkout_url;
      if(b1){
        checkoutUrl=blocked?null:priorUrl;
        if(publish&&snapshot.checkoutUrl&&(remoteTime!==null||!priorUrl))checkoutUrl=snapshot.checkoutUrl;
      }
      const checkoutState=blocked||paymentState==='closed_unpaid'?'rejected':publish&&checkoutUrl?'ready':row.checkout_state;
      const providerTime=remoteTime===null?null:new Date(remoteTime).toISOString();
      const providerTimeDb=providerTime===null?null:providerTime.slice(0,23).replace('T',' ');
      const [updated]=await connection.query<ResultSetHeader>(`UPDATE pet_booking_operations SET
        order_id=COALESCE(order_id,?),provider_status=?,provider_status_detail=?,
        provider_updated_at=COALESCE(CAST(? AS DATETIME(3)),provider_updated_at),
        payment_state=?,accredited_amount=?,refunded_amount=?,financial_evidence=CAST(? AS JSON),
        verified_at=UTC_TIMESTAMP(3),paid_at=IF(?=1,COALESCE(paid_at,UTC_TIMESTAMP(3)),paid_at),
         checkout_url=?,checkout_state=?,
        cancellation_reason=IF(?=1,COALESCE(cancellation_reason,'expired'),cancellation_reason),
        requires_review=?,review_reason=?,
        review_opened_at=IF(?,IF(?,UTC_TIMESTAMP(3),COALESCE(review_opened_at,UTC_TIMESTAMP(3))),IF(?,NULL,review_opened_at)),
        review_acknowledged_at=IF(?,NULL,IF(?,NULL,review_acknowledged_at)),
        review_actor_user_id=IF(?,NULL,IF(?,NULL,review_actor_user_id)),
        review_resolved_at=IF(?,NULL,IF(?,UTC_TIMESTAMP(3),IF(?,NULL,review_resolved_at))),last_error_code=?,
        claim_id=NULL,claim_action=NULL,claim_expires_at=NULL,
        next_reconcile_at=IF(?,TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)),NULL),
        updated_at=UTC_TIMESTAMP(3),version=version+1
        WHERE id=? AND local_id=? AND claim_id=? AND reconcile_generation=?`,
        [snapshot.id,snapshot.status,snapshot.statusDetail,providerTimeDb,paymentState,formatCents(accredited),formatCents(refunded),safeEvidence,
           accredited>0n?1:0,checkoutClosed?null:checkoutUrl,checkoutState,
          expiredPending?1:0,finalReviewRequired,finalReviewReason,finalReviewRequired,newReview?1:0,clearTechnicalReview?1:0,
          newReview?1:0,clearTechnicalReview?1:0,newReview?1:0,clearTechnicalReview?1:0,newReview?1:0,resolvedRefund?1:0,clearTechnicalReview?1:0,
           financialMismatch?'PET_PAYMENT_FINANCIAL_MISMATCH':assessment.incomplete&&!waiting?'PET_ORDER_INVALID_RESPONSE':null,due,pollSeconds??0,
          row.id,work.local_id,work.claim_id,work.reconcile_generation]);
      if(updated.affectedRows!==1)return 'lost';
      return 'applied';
    });
  }
  async function process(work:Work):Promise<void>{
    const credentialResult=await resolver.resolveForReconciliation(work.local_id,work.id);
    if(!credentialResult.available){await fail(work,credentialResult.code);return;}
    const credential=credentialResult.credential,expected={externalReference:work.external_reference,amount:work.amount};
    let snapshot:OrderSnapshot|undefined;
    try{
      if(work.claim_action==='search'){
        const {begin,end}=orderSearchRange(dbDateToIso(work.created_iso));
        const search=await gateway.search(credential,expected,begin,end);
        if(search.kind!=='found'){await fail(work,search.kind==='ambiguous'?'PET_ORDER_AMBIGUOUS':'PET_ORDER_NOT_FOUND');return;}
        snapshot=search.order;
      }else if(work.claim_action==='cancel'){
        if(!work.order_id||!work.cancel_idempotency_key){await fail(work,'PET_ORDER_INVALID_PAYLOAD');return;}
        snapshot=await gateway.cancel(credential,expected,work.order_id,work.cancel_idempotency_key);
      }else{
        if(!work.order_id){await fail(work,'PET_ORDER_INVALID_PAYLOAD');return;}
        snapshot=await gateway.get(credential,expected,work.order_id);
      }
      const applied=await apply(work,snapshot);
      if(snapshot.diagnosticAttemptId)await input.diagnostics?.application?.(credential,snapshot.diagnosticAttemptId,applied).catch(()=>undefined);
    }catch(error){
      if(snapshot?.diagnosticAttemptId)await input.diagnostics?.application?.(credential,snapshot.diagnosticAttemptId,'application_failed').catch(()=>undefined);
      const code=error instanceof OrdersGatewayError?error.code:'PET_ORDER_UNAVAILABLE';
      const retry=error instanceof OrdersGatewayError?error.retryAfterMs??0:0;
      await fail(work,code,retry,snapshot);
    }
  }
  async function processOperation(localId:number,operationId:string):Promise<'processed'|'deferred'>{
    const claimed=await claim(localId,operationId);
    if(!claimed)return 'deferred';
    if(!claimed.claim_id){
      const result=await dispatcher.dispatchCreation(localId,claimed.id);
      if(result.status==='disabled'||result.status==='not_admitted')await deferPrepared(localId,claimed.id);
    }else await process(claimed as Work);
    return 'processed';
  }
  /** One UUID, same scope/due/backoff/claims/CAS; no queue discovery or scheduler. */
  async function runOperation(localId:number,operationId:string):Promise<{status:'processed'|'deferred'|'failed'}>{
    if(!Number.isSafeInteger(localId)||localId<=0||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(operationId)){
      throw new Error('PET_RECONCILE_OPERATION_INVALID');
    }
    if(input.scope?.local&&input.scope.local.localId!==localId)return {status:'deferred'};
    try{return {status:await processOperation(localId,operationId)};}catch{return {status:'failed'};}
  }
  async function runCycle(afterLocalId=0):Promise<ReconcileCycleResult>{
    if(!Number.isSafeInteger(afterLocalId)||afterLocalId<0)throw new Error('PET_RECONCILE_CURSOR_INVALID');
    if (input.rolloutEnv) {
      const localId = resolvePetRolloutLocalId(input.rolloutEnv);
      if (localId === null || input.scope?.local?.localId !== localId
        || !isPetRolloutLocal(await readPetRolloutLocal(db,localId,input.rolloutEnv),input.rolloutEnv)) {
        return {locals:0,processed:0,deferred:0,failures:0,nextLocalId:0};
      }
    }
    const locals=await dueLocals(db,afterLocalId,input.scope);
    let processed=0,deferred=0,failures=0,nextLocalId=0;
    for(const localId of locals){
      nextLocalId=localId;
      let candidates:Candidate[];
      try{[candidates]=await db.query<Candidate[]>(`SELECT local_id,id FROM pet_booking_operations
        WHERE local_id=? AND deposit_required=1 AND ((next_reconcile_at IS NOT NULL AND next_reconcile_at<=UTC_TIMESTAMP(3))
          OR (next_reconcile_at IS NULL AND (checkout_state='prepared'
            OR (create_admitted_at IS NOT NULL AND payment_state IN ('none','pending','processing','disputed')))))
          AND (claim_id IS NULL OR claim_expires_at<=UTC_TIMESTAMP(3)) AND ${filter.sql}
        ORDER BY next_reconcile_at,id LIMIT ${PAGE_OPERATIONS}`,[localId,...filter.values]);}
      catch{failures++;continue;}
      for(const candidate of candidates){
        try{
          if(await processOperation(localId,candidate.id)==='deferred')deferred++;
          else processed++;
        }catch{failures++;}
      }
    }
    return {locals:locals.length,processed,deferred,failures,nextLocalId};
  }
  return { runCycle, runOperation };
}

async function withLocalTransaction<T>(db:Database,localId:number,action:(connection:PoolConnection)=>Promise<T>,env?:RolloutEnvironment):Promise<T>{
  if(env && localId!==resolvePetRolloutLocalId(env))return undefined as T;
  const connection=await db.getConnection();
  try{
    await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');await connection.beginTransaction();
    const [locals]=await connection.query<RowDataPacket[]>("SELECT id,slug,business_type FROM locales WHERE id=? AND business_type='PET_GROOMING' FOR UPDATE",[localId]);
    if(locals.length!==1){await connection.commit();return undefined as T;}
    if(env&&!isPetRolloutLocal(locals[0] as RowDataPacket & {id:number;slug:string;business_type:string},env)){
      await connection.commit();return undefined as T;
    }
    const result=await action(connection);await connection.commit();return result;
  }catch(error){try{await connection.rollback();}catch{/* safe rollback */}throw error;}
  finally{connection.release();}
}
async function databaseExpired(connection:PoolConnection,operationId:string,localId:number):Promise<boolean>{
  const [rows]=await connection.query<RowDataPacket[]>('SELECT expires_at<=UTC_TIMESTAMP(3) AS expired FROM pet_booking_operations WHERE id=? AND local_id=?',[operationId,localId]);
  return rows[0]?.expired===1;
}
async function readClock(connection:PoolConnection):Promise<string>{
  const [rows]=await connection.query<RowDataPacket[]>("SELECT DATE_FORMAT(UTC_TIMESTAMP(3),'%Y-%m-%dT%H:%i:%s.%fZ') AS now");
  if(typeof rows[0]?.now!=='string')throw new Error('PET_RECONCILE_CLOCK_UNAVAILABLE');return rows[0].now;
}
async function dueLocals(db:Database,after:number,scope?:FinancialOperationScope):Promise<number[]>{
  const filter=financialScopeFilter(scope);
  const select=async(cursor:number)=> (await db.query<(RowDataPacket&{local_id:number})[]>(`SELECT DISTINCT o.local_id
    FROM pet_booking_operations o JOIN locales l ON l.id=o.local_id
    WHERE o.deposit_required=1 AND l.business_type='PET_GROOMING'
      AND ((o.next_reconcile_at IS NOT NULL AND o.next_reconcile_at<=UTC_TIMESTAMP(3))
        OR (o.next_reconcile_at IS NULL AND (o.checkout_state='prepared'
          OR (o.create_admitted_at IS NOT NULL AND o.payment_state IN ('none','pending','processing','disputed')))))
      AND (o.claim_id IS NULL OR o.claim_expires_at<=UTC_TIMESTAMP(3)) AND o.local_id>? AND ${filter.sql}
    ORDER BY o.local_id LIMIT ${PAGE_LOCALS}`,[cursor,...filter.values]))[0].map(row=>Number(row.local_id));
  const locals=await select(after);return !locals.length&&after>0?select(0):locals;
}
async function nextPollSeconds(connection:PoolConnection,id:string,localId:number):Promise<number>{
  const [rows]=await connection.query<RowDataPacket[]>(`SELECT expires_at<=UTC_TIMESTAMP(3) AS expired,
    TIMESTAMPDIFF(SECOND,UTC_TIMESTAMP(3),expires_at) AS remaining FROM pet_booking_operations WHERE id=? AND local_id=?`,[id,localId]);
  return rows[0]?.expired===1||Number(rows[0]?.remaining)<=120?15:60;
}
async function scheduleSuccessfulClaim(connection:PoolConnection,row:Claimed,work:Work,seconds:number,immediate:boolean):Promise<void>{
  await connection.query(`UPDATE pet_booking_operations SET claim_id=NULL,claim_action=NULL,claim_expires_at=NULL,
    next_reconcile_at=IF(?,UTC_TIMESTAMP(3),TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3))),updated_at=UTC_TIMESTAMP(3),version=version+1
    WHERE id=? AND local_id=? AND claim_id=?`,[immediate,seconds,row.id,work.local_id,work.claim_id]);
}
function formatCents(value:bigint):string{return `${value/100n}.${String(value%100n).padStart(2,'0')}`;}
