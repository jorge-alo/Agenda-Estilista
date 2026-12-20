import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { FinancialCredentialResolver } from './credentials';
import { amountInCents, hasCompleteOrderEvidence, hasVerifiedUnpaidEvidence, orderSearchRange, OrderCancelDeferred, OrdersGatewayError,
  financialEvidenceObject,checkoutAlreadyBlocked,isAwaitingPayerObservation,
   isCommercialOrderPayload,isProductionPilotOrderPayload,orderObservation,withInitialNavigation,
  type InitialNavigationHistory,type OrderSnapshot,type OrdersGateway } from './orders.gateway';
import { financialScopeFilter, matchesFinancialScope, type FinancialOperationScope } from './financial.policy';
import { ORDER_CONTRACT_COLUMNS, orderAuthorityGates, permitsOrderAuthority, resolveOrderAuthority, type PersistedOrderContract } from './orders.authority';
import type { FinancialDiagnostics } from './financial.diagnostics';
import { safeCheckoutUrl } from './receipt';
import { inspectEvidence, requiresReadOnlyReconciliation, retainEvidence } from './orders.evidence';
import { activeReconcileBackoff, noJournalRetryAfter, preserveJournalRetryAfter, preserveLateRetryAfter, prioritizeReconcile,
  reconcileError, reconcileFailureClock } from './orders.schedule';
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
  previous_attempt_after_expiry: number | null; previous_was_backoff: number;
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
// Compare only financial content from the existing observation. This projection never decides
// whether a payment can be applied; it only determines the next normal read interval.
function financialObservationKey(observation: Record<string,unknown> | null): string {
  const fields=(value:unknown,keys:string[])=>{
    const obj=financialEvidenceObject(value);
    return keys.map(key=>{
      const field=obj?.[key]??null;
      return key.endsWith('amount')?cents(field)?.toString()??field:field;
    });
  };
  const list=(key:string)=>{
    const value=observation?.[key];
    return Array.isArray(value)?[...new Set(value.map(item=>canonicalJson(fields(item,
      ['id','payment_id','transaction_id','case_id','reference_id','status','status_detail','amount','paid_amount','refunded_amount','currency']))))].sort():null;
  };
  return canonicalJson([
    fields(observation?.order,['id','status','status_detail','total_amount','total_paid_amount','currency']),
    list('payments'),list('refunds'),list('chargebacks'),
    fields(observation?.observedCounts,['payments','refunds','chargebacks']),
  ]);
}
function financialObservationChanged(inspected:ReturnType<typeof inspectEvidence>):boolean {
  // A compatible predecessor does not replace the observation anchored to a retained credit.
  if(inspected.priorLive&&!inspected.complex&&inspected.facts.held)return inspected.hasNewFacts;
  const previous=financialEvidenceObject(inspected.previous?.lastObservation)??inspected.previous;
  return financialObservationKey(previous)!==financialObservationKey(inspected.latest);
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
  const historical=input.scope?.historicalRecovery===true;
  const authorityGates=orderAuthorityGates(input.scope);
  // Walk past blocked rows without touching their evidence or retry schedule, including backlogs larger than a page.
  const operationCursor=new Map<number,string>();
  const claimFilter=input.scope?.pilot||historical?financialScopeFilter(input.scope,'o'):{sql:'1=1',values:[]};
  const applyGuard=historical?` AND ${claimFilter.sql}`:'';
  const applyValues=historical?claimFilter.values:[];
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
    &&row.cliente_original_id===work.cliente_original_id
    &&(!authorityGates||(permitsOrderAuthority(input.scope,row)&&row.order_payload===work.order_payload
      &&row.order_payload_hash.equals(work.order_payload_hash)));
  /** No provider clock, money, agenda or claim writes from a result that cannot be applied. */
  async function retainFencedEvidence(connection:PoolConnection,row:Claimed,snapshot:OrderSnapshot,blockNavigation:boolean):Promise<boolean>{
    if(row.order_id!==snapshot.id)return false;
    const inspected=inspectEvidence(row,snapshot);
    const {previous,complex,hasNewFacts,disputed}=inspected;
    const closeNavigation=blockNavigation&&(previous?.initialNavigation!=='blocked'||row.checkout_url!==null||row.checkout_state!=='rejected');
    const promoteDispute=disputed&&row.review_reason!=='DISPUTED';
    if(!closeNavigation&&!hasNewFacts&&!promoteDispute)return false;
    const retained=retainEvidence(inspected),evidence=blockNavigation?withInitialNavigation(retained,true):retained;
    const review=complex||blockNavigation;
    await connection.query(`UPDATE pet_booking_operations SET financial_evidence=CAST(? AS JSON),
      checkout_url=IF(?,NULL,checkout_url),checkout_state=IF(?,'rejected',checkout_state),requires_review=IF(?,1,requires_review),
      review_reason=IF(?,'DISPUTED',IF(?,COALESCE(review_reason,'UNKNOWN_PROVIDER_STATE'),review_reason)),
      review_opened_at=IF(?,UTC_TIMESTAMP(3),IF(?,COALESCE(review_opened_at,UTC_TIMESTAMP(3)),review_opened_at)),
      review_acknowledged_at=IF(?,NULL,review_acknowledged_at),review_actor_user_id=IF(?,NULL,review_actor_user_id),
      review_resolved_at=IF(?,NULL,review_resolved_at),
       next_reconcile_at=${prioritizeReconcile},reconcile_generation=reconcile_generation+?,updated_at=UTC_TIMESTAMP(3),version=version+1
      WHERE id=? AND local_id=?`,[evidence,blockNavigation,blockNavigation,review,promoteDispute,review,promoteDispute,review,
      promoteDispute,promoteDispute,promoteDispute,blockNavigation?1:0,row.id,row.local_id]);
    return true;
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
        TIMESTAMPDIFF(SECOND,o.last_attempt_at,o.next_reconcile_at) AS previous_delay_seconds,
        (o.last_attempt_at>=o.expires_at) AS previous_attempt_after_expiry,${reconcileError('o.')} AS previous_was_backoff
        FROM pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
        WHERE o.id=? AND o.local_id=? AND o.deposit_required=1 AND ${claimFilter.sql} FOR UPDATE`,
      [operationId,localId,...claimFilter.values]);
      if(rows.length!==1)return null;
      const row=rows[0];
      if(input.scope && (!matchesFinancialScope(input.scope,row)||!permitsOrderAuthority(input.scope,row)))return null;
      const [due]=await connection.query<RowDataPacket[]>(`SELECT (
        ((o.next_reconcile_at IS NOT NULL AND o.next_reconcile_at<=UTC_TIMESTAMP(3))
          OR (o.next_reconcile_at IS NULL AND (o.checkout_state='prepared'
            OR (o.create_admitted_at IS NOT NULL AND o.payment_state IN ('none','pending','processing','disputed')))))
        AND (o.claim_id IS NULL OR o.claim_expires_at<=UTC_TIMESTAMP(3))) AS due
        FROM pet_booking_operations o WHERE o.id=? AND o.local_id=?`,[operationId,localId]);
      if(due[0]?.due!==1)return null;
      // Repair a due row once (e.g. after read-only inspection or an interrupted error cleanup).
      // Persisting the date keeps discovery from returning the same operation every cycle.
      if(row.create_admitted_at!==null&&await preserveJournalRetryAfter(connection,localId,operationId))return null;
      if(row.create_admitted_at===null && row.checkout_state==='prepared'){
        if(row.claim_id!==null)await connection.query(`UPDATE pet_booking_operations SET claim_id=NULL,claim_action=NULL,
          claim_expires_at=NULL,version=version+1 WHERE id=? AND local_id=? AND claim_id=?`,[operationId,localId,row.claim_id]);
        return {...row,claim_id:null,claim_action:null};
      }
      const shouldCancel = row.order_id!==null && (row.turn_state==='cancelado' || row.cancellation_reason!==null
        || (await databaseExpired(connection,operationId,localId)))
        && !['paid','refunded','disputed'].includes(row.payment_state)
        && cents(row.accredited_amount)===0n && cents(row.refunded_amount)===0n
        && !requiresReadOnlyReconciliation(row.financial_evidence,row.amount,row.order_id);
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
  async function deferCancel(work:Work):Promise<void>{
    await transaction(work.local_id,async connection=>{
      const [refs]=await connection.query<RowDataPacket[]>('SELECT turno_id FROM pet_booking_operations WHERE id=? AND local_id=?',[work.id,work.local_id]);
      if(refs.length!==1)return;
      await connection.query('SELECT id FROM turnos WHERE id=? AND local_id=? FOR UPDATE',[refs[0].turno_id,work.local_id]);
      const [owned]=await connection.query<(RowDataPacket & PersistedOrderContract)[]>(`SELECT id${authorityGates?`,${ORDER_CONTRACT_COLUMNS}`:''} FROM pet_booking_operations
        WHERE id=? AND local_id=? AND claim_id=?${historical?` AND ${filter.sql}`:''} FOR UPDATE`,
        [work.id,work.local_id,work.claim_id,...(historical?filter.values:[])]);
      if(owned.length!==1||!permitsOrderAuthority(input.scope,owned[0]))return;
      await preserveJournalRetryAfter(connection,work.local_id,work.id);
      await connection.query(`UPDATE pet_booking_operations SET claim_id=NULL,claim_action=NULL,claim_expires_at=NULL,
        updated_at=UTC_TIMESTAMP(3),version=version+1 WHERE id=? AND local_id=? AND claim_id=?`,[work.id,work.local_id,work.claim_id]);
    });
  }
  async function fail(work:Work,code:string,retry?:{delayMs:number;revision:number},snapshot?:OrderSnapshot):Promise<void>{
    await transaction(work.local_id,async(connection)=>{
      const [refs]=await connection.query<RowDataPacket[]>('SELECT turno_id FROM pet_booking_operations WHERE id=? AND local_id=?',[work.id,work.local_id]);
      if(refs.length!==1)return;
      await connection.query('SELECT id FROM turnos WHERE id=? AND local_id=? FOR UPDATE',[refs[0].turno_id,work.local_id]);
      const [rows]=await connection.query<Claimed[]>(`SELECT o.*,t.estado AS turn_state,
        DATE_FORMAT(o.create_admitted_at,'%Y-%m-%d %H:%i:%s.%f') AS create_admitted_iso
        FROM pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
         WHERE o.id=? AND o.local_id=?${applyGuard} FOR UPDATE`,[work.id,work.local_id,...applyValues]);
      const row=rows[0];if(!row||!sameOrigin(row,work))return;
      const lostClaim=row.claim_id!==work.claim_id;
      if(lostClaim&&retry)await preserveLateRetryAfter(connection,row.local_id,row.id,retry.delayMs,work.claim_action,retry.revision);
      await preserveJournalRetryAfter(connection,row.local_id,row.id,lostClaim&&row.claim_id!==null,lostClaim);
      // The association may have changed between application rollback and error cleanup.
      if(snapshot&&row.order_id!==null&&snapshot.id!==row.order_id)code='PET_ORDER_IDENTITY_MISMATCH';
      const identityMismatch=code==='PET_ORDER_IDENTITY_MISMATCH';
      const observation=!identityMismatch&&snapshot?.id===row.order_id?snapshot:null;
      const blockNavigation=observation!==null&&isB1Operation(row)&&!isAwaitingPayerObservation(observation);
      const now=await readClock(connection), admitted=row.create_admitted_iso?Date.parse(dbDateToIso(row.create_admitted_iso)):Date.parse(now);
      const uncertainFor=Date.parse(now)-admitted;
      const immediateReview=['PET_ORDER_IDENTITY_MISMATCH','PET_ORDER_INVALID_PAYLOAD','PET_ORDER_INVALID_RESPONSE'].includes(code);
      const retained=observation!==null&&await retainFencedEvidence(connection,row,observation,blockNavigation);
      const openReview=immediateReview||uncertainFor>=60000||blockNavigation||retained;
      if(row.claim_id!==work.claim_id)return;
      const reason:ReviewCode=code==='PET_MP_CREDENTIAL_UNAVAILABLE'?'CREDENTIAL_UNAVAILABLE'
        :code==='PET_ORDER_IDENTITY_MISMATCH'||code==='PET_ORDER_INVALID_PAYLOAD'?'FINANCIAL_MISMATCH'
        :code==='PET_ORDER_INVALID_RESPONSE'?'UNKNOWN_PROVIDER_STATE':'REMOTE_UNCERTAIN';
      const delay=calculateReconcileBackoffMs(work.previous_was_backoff===1?work.previous_delay_seconds:null,retry?.delayMs);
      await connection.query(`UPDATE pet_booking_operations SET claim_id=NULL,claim_action=NULL,claim_expires_at=NULL,
        checkout_state=IF(order_id IS NULL AND checkout_state='dispatched','uncertain',checkout_state),
        next_reconcile_at=GREATEST(${prioritizeReconcile},TIMESTAMPADD(MICROSECOND,?,${reconcileFailureClock})),
        last_attempt_at=${reconcileFailureClock},last_error_code=?,
        requires_review=IF(?,1,requires_review),review_reason=IF(?,IF(review_reason IN ('DISPUTED','FINANCIAL_MISMATCH')
          OR (? AND review_reason IN ('PAYMENT_LATE','PAYMENT_WITHOUT_ACTIVE_RESERVATION','PARTIAL_REFUND')),review_reason,?),review_reason),
        review_opened_at=IF(?,COALESCE(review_opened_at,UTC_TIMESTAMP(3)),review_opened_at),
        updated_at=UTC_TIMESTAMP(3),version=version+1
        WHERE id=? AND local_id=? AND claim_id=?`,
        [delay*1000,code,openReview,openReview,reason!=='FINANCIAL_MISMATCH',reason,openReview,work.id,work.local_id,work.claim_id]);
    });
  }
  async function apply(work:Work,snapshot:OrderSnapshot):Promise<'applied'|'stale'|'lost'>{
    return transaction(work.local_id,async(connection)=>{
      const [refs]=await connection.query<RowDataPacket[]>('SELECT turno_id FROM pet_booking_operations WHERE id=? AND local_id=?',[work.id,work.local_id]);
      if(refs.length!==1)return 'lost';
      await connection.query('SELECT id FROM turnos WHERE id=? AND local_id=? FOR UPDATE',[refs[0].turno_id,work.local_id]);
      const [rows]=await connection.query<Claimed[]>(`SELECT o.*,t.estado AS turn_state,
        DATE_FORMAT(o.provider_updated_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS provider_updated_iso
        FROM pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
         WHERE o.id=? AND o.local_id=?${applyGuard} FOR UPDATE`,[work.id,work.local_id,...applyValues]);
      const row=rows[0];if(!row||!sameOrigin(row,work))return 'lost';
      if(row.order_id!==null&&snapshot.id!==row.order_id)throw new OrdersGatewayError('PET_ORDER_IDENTITY_MISMATCH');
      const b1=isB1Operation(row),blocksNavigation=b1&&!isAwaitingPayerObservation(snapshot);
      if(row.claim_id!==work.claim_id||row.reconcile_generation!==work.reconcile_generation){
        await retainFencedEvidence(connection,row,snapshot,blocksNavigation);
        if(row.claim_id!==work.claim_id)return 'lost';
        await connection.query(`UPDATE pet_booking_operations SET claim_id=NULL,claim_action=NULL,claim_expires_at=NULL,
          next_reconcile_at=${prioritizeReconcile},updated_at=UTC_TIMESTAMP(3),version=version+1 WHERE id=? AND local_id=? AND claim_id=?`,
          [work.id,work.local_id,work.claim_id]);return 'stale';
      }
      const [clockRows]=await connection.query<RowDataPacket[]>(`SELECT DATE_FORMAT(UTC_TIMESTAMP(3),'%Y-%m-%dT%H:%i:%s.%fZ') AS now,
        (o.expires_at<=UTC_TIMESTAMP(3)) AS expired,(t.pet_deposit_expires_at=o.expires_at) AS coherent,
        (o.expires_at<=TIMESTAMPADD(SECOND,120,UTC_TIMESTAMP(3))) AS near_deadline
        FROM pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id WHERE o.id=? AND o.local_id=?`,[work.id,work.local_id]);
      const now=String(clockRows[0]?.now),expired=clockRows[0]?.expired===1;
      const blocked=b1&&(blocksNavigation||checkoutAlreadyBlocked(row)||expired||row.turn_state!=='pendiente_pago'||row.cancellation_reason!==null);
       const waiting=b1&&!blocked&&canonicalB1(row)&&(Boolean(input.scope?.pilot)||historical)
         &&row.create_admitted_at!==null&&clockRows[0]?.coherent===1;
      const remoteTime=snapshot.updatedAt?Date.parse(snapshot.updatedAt):null;
      const storedTime=row.provider_updated_iso?Date.parse(row.provider_updated_iso):null;
      const technicalReview=row.requires_review===1
        &&['REMOTE_UNCERTAIN','CREDENTIAL_UNAVAILABLE','UNKNOWN_PROVIDER_STATE'].includes(row.review_reason??'');
      const previous=financialEvidenceObject(row.financial_evidence);
      const reviewObservation=financialEvidenceObject(previous?.reviewObservation);
      const navigationRecovery=remoteTime===null&&storedTime!==null&&waiting&&work.claim_action==='get'
        &&row.order_id===snapshot.id&&technicalReview&&!reviewObservation;
      const fillMissingUrl=remoteTime===null&&waiting&&row.requires_review===0&&work.claim_action==='get'
        &&row.order_id===snapshot.id&&row.checkout_url===null&&snapshot.checkoutUrl!==null;
      const inspected=inspectEvidence(row,snapshot);
      if(fillMissingUrl||navigationRecovery||(storedTime!==null&&(remoteTime===null||remoteTime<storedTime))){
        const retained=await retainFencedEvidence(connection,row,snapshot,blocksNavigation);
        // An old or otherwise unusable response cannot resolve the pending follow-up. Keep the
        // requested read even when a previous verification had closed the financial case, so a
        // webhook wakeup is never silently erased by the next older observation.
        const staleSeconds=expired?nextPollSeconds(work,true,false,
          retained&&inspected.hasNewFacts&&financialObservationChanged(inspected)):15;
        if(retained){await scheduleSuccessfulClaim(connection,work,staleSeconds);return 'stale';}
        if(fillMissingUrl){
          // An undated GET can fill a missing link, never replace one or apply financial evidence.
          await connection.query(`UPDATE pet_booking_operations SET checkout_url=?,checkout_state='ready'
            WHERE id=? AND local_id=? AND order_id=? AND checkout_url IS NULL AND claim_id=? AND reconcile_generation=?
            AND expires_at>UTC_TIMESTAMP(3)`,[snapshot.checkoutUrl,row.id,work.local_id,snapshot.id,work.claim_id,work.reconcile_generation]);
        }else if(navigationRecovery){
          const pollSeconds=nextPollSeconds(work,expired,clockRows[0]?.near_deadline===1,false);
          await connection.query(`UPDATE pet_booking_operations SET checkout_url=COALESCE(checkout_url,?),
            checkout_state=IF(COALESCE(checkout_url,?) IS NOT NULL,'ready',checkout_state),
            requires_review=0,review_reason=NULL,review_opened_at=NULL,review_acknowledged_at=NULL,review_actor_user_id=NULL,
            review_resolved_at=UTC_TIMESTAMP(3),last_error_code=NULL
            WHERE id=? AND local_id=? AND order_id=? AND claim_id=? AND reconcile_generation=?
              AND checkout_state IN ('dispatched','uncertain','ready') AND expires_at>UTC_TIMESTAMP(3)`,
            [snapshot.checkoutUrl,snapshot.checkoutUrl,row.id,work.local_id,snapshot.id,work.claim_id,work.reconcile_generation]);
          await scheduleSuccessfulClaim(connection,work,pollSeconds);return 'stale';
        }
        await scheduleSuccessfulClaim(connection,work,staleSeconds);return 'stale';
      }
      const {observed,accredited:accreditedBefore,refunded,complex,disputed}=inspected;
      const commercial=row.requires_review===1&&!technicalReview;
      const credit=observed.credit&&!complex&&!commercial;
      const unpaid=observed.unpaid&&!complex&&!commercial&&accreditedBefore===0n&&row.payment_state!=='paid';
      const accredited=credit?cents(row.amount)!:accreditedBefore;
      const processing=!complex&&!commercial&&['none','pending'].includes(row.payment_state)
        &&(snapshot.status==='processing'||observed.payment&&['processing','in_process'].includes(observed.payment.status));
      const paymentState=credit?'paid':unpaid?'closed_unpaid':processing?'processing':row.payment_state;
      let safeEvidence=retainEvidence(inspected,credit?'credit':unpaid?'unpaid':undefined);
      if(snapshot.observedPaymentMethod&&credit){
        safeEvidence=JSON.stringify({...financialEvidenceObject(safeEvidence),observedPaymentMethod:snapshot.observedPaymentMethod});
      }
      if(b1)safeEvidence=withInitialNavigation(safeEvidence,blocked);
      let lateReason:string|null=null;
      const mayConfirm=credit&&clockRows[0]?.coherent===1;
      let expiredPending=row.turn_state==='pendiente_pago'&&expired;
      if(expiredPending){
        const [turnUpdate]=await connection.query<ResultSetHeader>(`UPDATE turnos SET estado='cancelado'
          WHERE id=? AND local_id=? AND estado='pendiente_pago' AND pet_deposit_expires_at<=UTC_TIMESTAMP(3)`,[row.turno_id,work.local_id]);
        if(turnUpdate.affectedRows===1&&credit)lateReason='PAYMENT_LATE';
      }else if(mayConfirm&&row.turn_state==='pendiente_pago'){
        const [turnUpdate]=await connection.query<ResultSetHeader>(`UPDATE turnos SET estado='activo'
          WHERE id=? AND local_id=? AND mascota_id IS NOT NULL AND estado='pendiente_pago'
            AND pet_deposit_expires_at>UTC_TIMESTAMP(3)`,[row.turno_id,work.local_id]);
        if(turnUpdate.affectedRows!==1){
          const [expiredUpdate]=await connection.query<ResultSetHeader>(`UPDATE turnos SET estado='cancelado'
            WHERE id=? AND local_id=? AND estado='pendiente_pago' AND pet_deposit_expires_at<=UTC_TIMESTAMP(3)`,[row.turno_id,work.local_id]);
          if(expiredUpdate.affectedRows===1){expiredPending=true;lateReason='PAYMENT_LATE';}
          else lateReason='PAYMENT_WITHOUT_ACTIVE_RESERVATION';
        }
      }else if(credit&&row.turn_state==='cancelado'){
        lateReason=row.cancellation_reason==='expired'?'PAYMENT_LATE':'PAYMENT_WITHOUT_ACTIVE_RESERVATION';
      }else if(credit&&row.turn_state==='pendiente_pago'){
        lateReason='PAYMENT_WITHOUT_ACTIVE_RESERVATION';
      }
      const review=disputed?'DISPUTED':complex
        ?observed.unpaidOrder&&accreditedBefore>0n
          ?'FINANCIAL_MISMATCH':row.review_reason??'UNKNOWN_PROVIDER_STATE'
        :lateReason??((observed.terminal&&!unpaid||observed.incompleteCredit)
          ?'UNKNOWN_PROVIDER_STATE':null);
      const clearTechnicalReview=technicalReview&&!complex&&(waiting||credit||unpaid);
      const finalReviewReason=disputed?'DISPUTED':commercial?row.review_reason:review??(clearTechnicalReview?null:row.review_reason);
      const finalReviewRequired=finalReviewReason===null?0:1;
      const newReview=finalReviewReason!==null&&(finalReviewReason!==row.review_reason
        ||Boolean(row.requires_review&&row.review_acknowledged_at&&review&&evidenceChanged(row.financial_evidence,safeEvidence)));
      const due=complex||(!credit&&!unpaid);
      const changed=financialObservationChanged(inspected)||paymentState!==row.payment_state||accredited!==accreditedBefore;
      const pollSeconds=due?nextPollSeconds(work,expired,clockRows[0]?.near_deadline===1,changed):null;
      const checkoutClosed=['paid','refunded','closed_unpaid','disputed'].includes(paymentState)
        ||observed.terminal||row.turn_state==='cancelado'||expiredPending;
       const priorUrl=row.order_id===snapshot.id?safeCheckoutUrl(row.checkout_url):null;
       const publish=waiting&&!finalReviewRequired;
       // A search may associate the ID, but only a current GET of that ID can recover its link.
       // Keep this separate from B1: its navigation latch also participates in review resolution.
       const commercialCheckout=historical&&!b1&&isCommercialOrderPayload({externalReference:row.external_reference,
         amount:row.amount,payload:row.order_payload,payloadHash:row.order_payload_hash});
       const mayNavigate=commercialCheckout&&work.claim_action==='get'&&work.order_id===snapshot.id&&row.order_id===snapshot.id
         &&row.create_admitted_at!==null&&row.turn_state==='pendiente_pago'&&row.cancellation_reason===null
         &&clockRows[0]?.expired===0&&clockRows[0]?.coherent===1&&row.requires_review===0&&!finalReviewRequired
         &&!checkoutAlreadyBlocked(row)&&!checkoutClosed&&!complex&&!inspected.facts.terminal&&!inspected.facts.attempt
         &&!inspected.facts.held&&['none','pending'].includes(paymentState)&&isAwaitingPayerObservation(snapshot);
       const recoveredUrl=mayNavigate&&row.checkout_state==='uncertain'?safeCheckoutUrl(snapshot.checkoutUrl):null;
       let checkoutUrl=snapshot.checkoutUrl??row.checkout_url;
       if(b1){
         checkoutUrl=blocked?null:priorUrl;
         if(publish&&snapshot.checkoutUrl&&(remoteTime!==null||!priorUrl))checkoutUrl=snapshot.checkoutUrl;
       }
       if(commercialCheckout){
         // Do not promote a stored URL or replace a published URL based on a later observation.
         checkoutUrl=recoveredUrl??(row.checkout_state==='ready'&&mayNavigate?priorUrl:null);
       }
      const checkoutState=blocked||paymentState==='closed_unpaid'?'rejected':publish&&checkoutUrl?'ready':row.checkout_state;
      const providerTime=remoteTime===null?null:new Date(remoteTime).toISOString();
      const providerTimeDb=providerTime===null?null:providerTime.slice(0,23).replace('T',' ');
      const [updated]=await connection.query<ResultSetHeader>(`UPDATE pet_booking_operations SET
        order_id=COALESCE(order_id,?),provider_status=?,provider_status_detail=?,
        provider_updated_at=COALESCE(CAST(? AS DATETIME(3)),provider_updated_at),
        payment_state=?,accredited_amount=?,refunded_amount=?,financial_evidence=CAST(? AS JSON),
        verified_at=UTC_TIMESTAMP(3),last_attempt_at=UTC_TIMESTAMP(3),paid_at=IF(?=1,COALESCE(paid_at,UTC_TIMESTAMP(3)),paid_at),
          checkout_url=IF(? AND (expires_at<=UTC_TIMESTAMP(3) OR claim_expires_at IS NULL OR claim_expires_at<=UTC_TIMESTAMP(3)),NULL,?),
          checkout_state=IF(? AND expires_at>UTC_TIMESTAMP(3) AND claim_expires_at>UTC_TIMESTAMP(3),'ready',?),
        cancellation_reason=IF(?=1,COALESCE(cancellation_reason,'expired'),cancellation_reason),
        requires_review=?,review_reason=?,
        review_opened_at=IF(?,IF(?,UTC_TIMESTAMP(3),COALESCE(review_opened_at,UTC_TIMESTAMP(3))),IF(?,NULL,review_opened_at)),
        review_acknowledged_at=IF(?,NULL,IF(?,NULL,review_acknowledged_at)),
        review_actor_user_id=IF(?,NULL,IF(?,NULL,review_actor_user_id)),
         review_resolved_at=IF(? OR ?,NULL,review_resolved_at),last_error_code=?,
        claim_id=NULL,claim_action=NULL,claim_expires_at=NULL,
        next_reconcile_at=IF(?,TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)),NULL),
        updated_at=UTC_TIMESTAMP(3),version=version+1
        WHERE id=? AND local_id=? AND claim_id=? AND reconcile_generation=?`,
        [snapshot.id,snapshot.status,snapshot.statusDetail,providerTimeDb,paymentState,formatCents(accredited),formatCents(refunded),safeEvidence,
            accredited>0n?1:0,Boolean(recoveredUrl),checkoutClosed?null:checkoutUrl,Boolean(recoveredUrl),checkoutState,
          expiredPending?1:0,finalReviewRequired,finalReviewReason,finalReviewRequired,newReview?1:0,clearTechnicalReview?1:0,
           newReview?1:0,clearTechnicalReview?1:0,newReview?1:0,clearTechnicalReview?1:0,newReview?1:0,clearTechnicalReview?1:0,
           review==='FINANCIAL_MISMATCH'?'PET_PAYMENT_FINANCIAL_MISMATCH':review==='UNKNOWN_PROVIDER_STATE'?'PET_ORDER_INVALID_RESPONSE':null,due,pollSeconds??0,
          row.id,work.local_id,work.claim_id,work.reconcile_generation]);
      if(updated.affectedRows!==1)return 'lost';
      return 'applied';
    });
  }
  async function process(work:Work):Promise<'processed'|'deferred'>{
    const credentialResult=await resolver.resolveForReconciliation(work.local_id,work.id);
    if(!credentialResult.available){await fail(work,credentialResult.code);return 'processed';}
    const credential=credentialResult.credential,expected={externalReference:work.external_reference,amount:work.amount};
    let snapshot:OrderSnapshot|undefined;
    try{
      // Credential resolution can outlive a lease. Recheck before sending, including a
      // durable restriction established by a response from a previous owner in the meantime.
      const canSend=async()=>{
        const [rows]=await db.query<(RowDataPacket & PersistedOrderContract)[]>(`SELECT id${authorityGates?`,${ORDER_CONTRACT_COLUMNS}`:''} FROM pet_booking_operations WHERE id=? AND local_id=?
          AND claim_id=? AND claim_expires_at>UTC_TIMESTAMP(3) AND NOT ${activeReconcileBackoff}`,[work.id,work.local_id,work.claim_id]);
        return rows.length===1&&permitsOrderAuthority(input.scope,rows[0]);
      };
      if(!await canSend())return 'deferred';
      if(work.claim_action==='search'){
        const {begin,end}=orderSearchRange(dbDateToIso(work.created_iso));
        const search=await gateway.search(credential,expected,begin,end);
        if(search.kind!=='found'){await fail(work,search.kind==='ambiguous'?'PET_ORDER_AMBIGUOUS':'PET_ORDER_NOT_FOUND');return 'processed';}
        snapshot=search.order;
      }else if(work.claim_action==='cancel'){
        if(!work.order_id||!work.cancel_idempotency_key){await fail(work,'PET_ORDER_INVALID_PAYLOAD');return 'processed';}
        const canCancel=async()=>{
          const [rows]=await db.query<(RowDataPacket & PersistedOrderContract)[]>(`SELECT 1 AS permitted${authorityGates?`,${ORDER_CONTRACT_COLUMNS}`:''} FROM pet_booking_operations o WHERE o.id=? AND o.local_id=?
            AND o.claim_id=? AND o.claim_action='cancel' AND o.claim_expires_at>UTC_TIMESTAMP(3) AND o.reconcile_generation=?
            AND NOT ${activeReconcileBackoff} AND ${noJournalRetryAfter}`,[work.id,work.local_id,work.claim_id,work.reconcile_generation]);
          return rows.length===1&&permitsOrderAuthority(input.scope,rows[0]);
        };
        snapshot=await gateway.cancel(credential,expected,work.order_id,work.cancel_idempotency_key,canCancel);
      }else{
        if(!work.order_id){await fail(work,'PET_ORDER_INVALID_PAYLOAD');return 'processed';}
        snapshot=await gateway.get(credential,expected,work.order_id);
      }
      const applied=await apply(work,snapshot);
      if(snapshot.diagnosticAttemptId)await input.diagnostics?.application?.(credential,snapshot.diagnosticAttemptId,applied).catch(()=>undefined);
    }catch(error){
      if(error instanceof OrderCancelDeferred){await deferCancel(work);return 'processed';}
      if(snapshot?.diagnosticAttemptId)await input.diagnostics?.application?.(credential,snapshot.diagnosticAttemptId,'application_failed').catch(()=>undefined);
      const code=error instanceof OrdersGatewayError?error.code:'PET_ORDER_UNAVAILABLE';
      const retry=error instanceof OrdersGatewayError&&error.retryAfterMs?{delayMs:error.retryAfterMs,revision:credential.credentialRevision}:undefined;
      await fail(work,code,retry,snapshot);
    }
    return 'processed';
  }
  async function processOperation(localId:number,operationId:string):Promise<'processed'|'deferred'>{
    const claimed=await claim(localId,operationId);
    if(!claimed)return 'deferred';
    if(!claimed.claim_id){
      if(historical)return 'deferred';
      const result=await dispatcher.dispatchCreation(localId,claimed.id);
      if(result.status==='disabled'||result.status==='not_admitted')await deferPrepared(localId,claimed.id);
    }else return process(claimed as Work);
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
    let processed=0,deferred=0,failures=0,nextLocalId=0,authorityBlocked=false;
    for(const localId of locals){
      nextLocalId=localId;
      let candidates:(Candidate & PersistedOrderContract)[];
      const after=operationCursor.get(localId)??'';
      try{[candidates]=await db.query<(Candidate & PersistedOrderContract)[]>(`SELECT local_id,id${authorityGates?`,${ORDER_CONTRACT_COLUMNS}`:''} FROM pet_booking_operations
        WHERE local_id=? AND deposit_required=1 AND ((next_reconcile_at IS NOT NULL AND next_reconcile_at<=UTC_TIMESTAMP(3))
          OR (next_reconcile_at IS NULL AND (checkout_state='prepared'
            OR (create_admitted_at IS NOT NULL AND payment_state IN ('none','pending','processing','disputed')))))
          AND (claim_id IS NULL OR claim_expires_at<=UTC_TIMESTAMP(3)) AND ${filter.sql}
         ${authorityGates?'AND id>? ORDER BY id':'ORDER BY next_reconcile_at,id'} LIMIT ${PAGE_OPERATIONS}`,
        [localId,...filter.values,...(authorityGates?[after]:[])]);}
      catch{failures++;continue;}
      if(authorityGates){
        if(candidates.length===PAGE_OPERATIONS)operationCursor.set(localId,candidates[candidates.length-1].id);
        else operationCursor.delete(localId);
      }
      for(const candidate of candidates){
        if(authorityGates){
          const authority=resolveOrderAuthority(candidate);
          if(!authority){authorityBlocked=true;continue;}
          if(!authorityGates[authority])continue;
        }
        try{
          if(await processOperation(localId,candidate.id)==='deferred')deferred++;
          else processed++;
        }catch{failures++;}
      }
    }
    if(authorityBlocked)console.warn('PET financial operation authority unavailable',{class:'ORDER_AUTHORITY_UNCLASSIFIED'});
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
function nextPollSeconds(work:Work,expired:boolean,nearDeadline:boolean,changed:boolean):number{
  if(!expired)return nearDeadline?15:60;
  if(changed||work.previous_attempt_after_expiry!==1||work.previous_was_backoff===1)return 60;
  if(work.previous_delay_seconds===60)return 120;
  return work.previous_delay_seconds===120||work.previous_delay_seconds===300?300:60;
}
async function scheduleSuccessfulClaim(connection:PoolConnection,work:Work,seconds:number|null):Promise<void>{
  await connection.query(`UPDATE pet_booking_operations SET claim_id=NULL,claim_action=NULL,claim_expires_at=NULL,
    next_reconcile_at=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)),last_attempt_at=UTC_TIMESTAMP(3),last_error_code=NULL,
    updated_at=UTC_TIMESTAMP(3),version=version+1 WHERE id=? AND local_id=? AND claim_id=?`,[seconds,work.id,work.local_id,work.claim_id]);
}
function formatCents(value:bigint):string{return `${value/100n}.${String(value%100n).padStart(2,'0')}`;}
