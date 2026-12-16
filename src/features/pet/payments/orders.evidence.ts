import { amountInCents, boundedOrderObservation, financialEvidenceObject, type OrderSnapshot } from './orders.gateway';

type Evidence = Record<string,unknown>;
interface EvidenceRow {
  amount:string; payment_state:string; accredited_amount:string; refunded_amount:string; financial_evidence:unknown;
}

function cents(value:unknown):bigint|null {
  try{return amountInCents(value);}catch{return null;}
}
function money(value:unknown) {
  if(value===undefined)return {kind:'absent'} as const;
  const parsed=cents(value);
  return parsed===null?{kind:'malformed'} as const:{kind:'value',cents:parsed} as const;
}
type Money=ReturnType<typeof money>;
const equals=(field:Money,expected:bigint|null)=>field.kind==='value'&&field.cents===expected;
const differs=(field:Money,expected:bigint|null)=>field.kind!=='absent'&&!equals(field,expected);
const positive=(field:Money)=>field.kind==='value'&&field.cents>0n;
const liveStatuses=new Set(['pending','authorized','processing','in_process']);
const liveOrderStatuses=new Set(['created',...liveStatuses]);
const liveOrderDetails=new Set([...liveOrderStatuses,'pending_capture']);
const livePaymentDetails=new Set([...liveStatuses,'pending_capture']);
const unpaidStatuses=new Set(['canceled','cancelled','rejected']);
const adverseStatuses=new Set(['refunded','charged_back']);
const references=['payment_id','transaction_id','case_id','reference_id'] as const;
const observationKeys=['order','evidencePresence','payments','refunds','chargebacks','truncated','observedCounts'] as const;
const evidenceVersion=1;

function tag(value:unknown):value is string {
  return typeof value==='string'&&/^[a-zA-Z0-9_.:-]{1,64}$/.test(value);
}
function observationOnly(value:Evidence):Evidence {
  return Object.fromEntries(observationKeys.filter(key=>key in value).map(key=>[key,value[key]]));
}

/** Read presence independently of value. Legacy arrays without a presence bit prove entries, not emptiness. */
function read(raw:Evidence) {
  const order=financialEvidenceObject(raw.order),present=financialEvidenceObject(raw.evidencePresence);
  const truncated=raw.truncated===true,counts=financialEvidenceObject(raw.observedCounts);
  function list(key:'payments'|'refunds'|'chargebacks') {
    const value=raw[key],items=Array.isArray(value)?value:[];
    const count=counts?.[key];
    const explicit=present?.[key]===true;
    return {items,explicit,empty:explicit&&Array.isArray(value)&&items.length===0,
      count:truncated&&explicit&&typeof count==='number'&&Number.isSafeInteger(count)?count:items.length,
      malformed:(value!==undefined&&!Array.isArray(value))||(explicit&&!truncated&&!Array.isArray(value))};
  }
  const payments=list('payments'),refunds=list('refunds'),chargebacks=list('chargebacks');
  const entry=payments.items.length===1?payments.items[0]:null;
  const payment=typeof entry==='object'?financialEvidenceObject(entry):null;
  const paymentId=tag(payment?.id)?payment.id:null;
  const orderStatus=order?.status,orderDetail=order?.status_detail??undefined;
  const paymentStatus=payment?.status,paymentDetail=payment?.status_detail;
  const total=money(order?.total_paid_amount??undefined),nominal=money(payment?.amount);
  const paid=money(payment?.paid_amount),refunded=money(payment?.refunded_amount);
  const unpaid=unpaidStatuses.has(String(orderStatus)),attemptUnpaid=unpaidStatuses.has(String(paymentStatus));
  const adverse=adverseStatuses.has(String(orderStatus))||adverseStatuses.has(String(paymentStatus))
    ||refunds.count>0||chargebacks.count>0||positive(refunded);
  const dispute=orderStatus==='charged_back'||paymentStatus==='charged_back'||chargebacks.count>0;
  const at=typeof order?.updated_at==='string'?Date.parse(order.updated_at):NaN;
  return {raw,order,payment,paymentId,orderStatus,orderDetail,paymentStatus,paymentDetail,total,nominal,paid,refunded,
    payments,refunds,chargebacks,truncated,unpaid,attemptUnpaid,adverse,dispute,at,
    terminal:unpaid||adverseStatuses.has(String(orderStatus)),live:liveStatuses.has(String(paymentStatus))};
}
type Reading=ReturnType<typeof read>;

/** A local credit declaration can explain exact money before the reading proves who was paid. */
function declaresCredit(r:Reading,expected:bigint|null):boolean {
  return r.orderDetail==='accredited'||r.paymentDetail==='accredited'
    ||(r.orderStatus==='processed'&&(r.paymentStatus==='processed'||(r.paymentId!==null&&positive(r.paid)&&equals(r.paid,expected))));
}

/** A proof never depends on fields from another reading, including a retained declaration. */
function provesCredit(r:Reading,expected:bigint|null,id:string):boolean {
  return expected!==null&&expected>0n&&r.order?.id===id&&r.order.currency==='ARS'
    &&cents(r.order.total_amount)===expected&&!r.truncated&&r.payments.explicit&&r.paymentId!==null
    &&r.orderStatus==='processed'&&r.orderDetail==='accredited'&&r.paymentStatus==='processed'&&r.paymentDetail==='accredited'
    &&equals(r.nominal,expected)&&equals(r.paid,expected)&&!differs(r.total,expected)
    &&!r.adverse&&!differs(r.refunded,0n)&&(r.payment?.currency===undefined||r.payment.currency==='ARS');
}

function provesUnpaid(r:Reading,expected:bigint|null,id:string):boolean {
  return expected!==null&&r.order?.id===id&&r.order.currency==='ARS'&&cents(r.order.total_amount)===expected
    &&r.unpaid&&!r.truncated&&equals(r.total,0n)&&r.payments.empty&&r.refunds.empty&&r.chargebacks.empty;
}

interface Facts {
  attempt:Evidence|null;
  terminal:boolean;
  held:Reading|null;
  review:Evidence|null;
  dispute:Evidence|null;
}
interface Context {
  id:string;
  expected:bigint|null;
  applied:boolean;
  appliedReading:Reading|null;
  processing:boolean;
}

/** A predecessor can omit state fields, but every supplied state must fit the pre-credit lifecycle. */
function isLivePredecessor(r:Reading,attempt:Evidence|null,credit:Reading|null):boolean {
  const compatible=(value:unknown,allowed:Set<string>)=>value===undefined||typeof value==='string'&&allowed.has(value);
  return r.paymentId!==null&&r.paymentId===attempt?.id&&credit!==null&&r.at<credit.at
    &&compatible(r.orderStatus,liveOrderStatuses)&&compatible(r.orderDetail,liveOrderDetails)
    &&compatible(r.paymentStatus,liveStatuses)&&compatible(r.paymentDetail,livePaymentDetails);
}

/** Compare only facts actually supplied. A live predecessor is not an accredited payment with wrong fields. */
function contradictions(r:Reading,facts:Facts,context:Context) {
  const {id,expected,applied,appliedReading,processing}=context;
  const claimsCredit=declaresCredit(r,expected);
  const creditHistory=applied||facts.held!==null;
  const creditReading=appliedReading??facts.held;
  const attempt=facts.attempt;
  const priorLive=creditHistory&&isLivePredecessor(r,attempt,creditReading);
  const creditContext=claimsCredit||(creditHistory&&!priorLive&&(r.orderStatus==='processed'||r.payment!==null));
  const listMalformed=r.payments.malformed||r.refunds.malformed||r.chargebacks.malformed
    ||(r.payments.items.length===1&&!r.payment);
  const malformed=listMalformed||[r.total,r.nominal,r.paid,r.refunded].some(field=>field.kind==='malformed')
    ||[r.orderStatus,r.orderDetail,r.paymentStatus,r.paymentDetail,r.payment?.id,r.payment?.currency,
      ...references.map(key=>r.payment?.[key])].some(value=>value!==undefined&&!tag(value));
  const wrongIdentity=(r.order?.id!==undefined&&r.order.id!==id)||(r.order?.currency!==undefined&&r.order.currency!=='ARS')
    ||(r.order?.total_amount!==undefined&&cents(r.order.total_amount)!==expected);
  const wrongAttempt=r.paymentId!==null&&tag(attempt?.id)&&(r.paymentId!==attempt.id
    ||references.some(key=>r.payment?.[key]!==undefined&&attempt[key]!==undefined&&r.payment[key]!==attempt[key]));
  const terminalAttempt=unpaidStatuses.has(String(attempt?.status));
  const wrongCredit=creditContext&&((r.orderStatus!==undefined&&r.orderStatus!=='processed')
    ||(r.orderDetail!==undefined&&r.orderDetail!=='accredited')||r.payments.empty
    ||(r.paymentStatus!==undefined&&r.paymentStatus!=='processed')
    ||(r.paymentDetail!==undefined&&r.paymentDetail!=='accredited')||differs(r.total,expected)||differs(r.paid,expected));
  const unknownAttempt=r.paymentStatus!==undefined&&!r.live&&!r.attemptUnpaid&&r.paymentStatus!=='processed';
  const inconsistentTerminal=r.unpaid&&(r.payments.count>0||creditHistory||positive(r.total)
    ||(provesUnpaid(r,expected,id)&&(attempt!==null||processing)));
  const conflict=malformed||wrongIdentity||wrongAttempt||wrongCredit||unknownAttempt||inconsistentTerminal
    ||r.payments.count>1||(r.payment?.currency!==undefined&&r.payment.currency!=='ARS')||differs(r.nominal,expected)
    ||(r.attemptUnpaid&&r.paymentDetail!==undefined&&r.paymentDetail!==r.paymentStatus)
    ||(claimsCredit&&(facts.terminal||terminalAttempt))||(creditHistory&&r.attemptUnpaid);
  // A positive total without a credit context (or positive paid amount on a non-credit attempt) is not an omission.
  const unattributed=!creditContext&&(positive(r.total)||positive(r.paid));
  return {claimsCredit,priorLive,conflict,review:conflict||r.adverse||r.truncated||unattributed};
}

/** Replay the credit proof from an already validated, persisted root. History can veto, never supply proof. */
export function provesAppliedCredit(root:Evidence,amount:string,id:string):boolean {
  if(['lastObservation','unappliedCredit','reviewObservation','disputeObservation','truncated','observedCounts']
    .some(key=>key in root)||JSON.stringify(observationOnly(root)).length>60000)return false;
  if('terminalOrderObserved' in root&&typeof root.terminalOrderObserved!=='boolean')return false;
  const known=root.knownAttempt;
  const attempt=typeof known==='object'?financialEvidenceObject(known):null;
  if('knownAttempt' in root&&(!attempt||!tag(attempt.id)||Object.entries(attempt).some(([key,value])=>
    !['id','status',...references].includes(key)||!tag(value))
    ||(attempt.status!==undefined&&attempt.status!=='processed'&&!liveStatuses.has(String(attempt.status))
      &&!unpaidStatuses.has(String(attempt.status)))))return false;
  const reading=read(root),expected=cents(amount);
  const facts:Facts={attempt,terminal:root.terminalOrderObserved===true,held:null,review:null,dispute:null};
  const context:Context={id,expected,applied:false,appliedReading:null,processing:false};
  return provesCredit(reading,expected,id)&&!contradictions(reading,facts,context).review;
}

/** An applied closure cannot use a later diagnostic snapshot or hide prior financial facts. */
export function provesAppliedUnpaid(root:Evidence,amount:string,id:string):boolean {
  if(['lastObservation','knownAttempt','unappliedCredit','reviewObservation','disputeObservation','truncated','observedCounts']
    .some(key=>key in root)||JSON.stringify(observationOnly(root)).length>60000) return false;
  if('terminalOrderObserved' in root&&root.terminalOrderObserved!==true) return false;
  const reading=read(root);
  return (reading.orderDetail===undefined||['canceled','cancelled','rejected','expired'].includes(String(reading.orderDetail)))
    &&provesUnpaid(reading,cents(amount),id);
}

function rememberAttempt(previous:Evidence|null,r:Reading):Evidence|null {
  if(!r.payment||(tag(previous?.id)&&r.paymentId!==null&&previous.id!==r.paymentId))return previous;
  const attempt:Evidence=r.paymentId===null?{...previous}:{...previous,id:r.paymentId};
  if(tag(r.paymentStatus)&&(r.attemptUnpaid||attempt.status===undefined))attempt.status=r.paymentStatus;
  if(r.paymentId!==null)for(const key of references){
    const value=r.payment[key];
    if(attempt[key]===undefined&&tag(value))attempt[key]=value;
  }
  return attempt;
}

function record(facts:Facts,r:Reading,context:Context,decision=contradictions(r,facts,context)):Facts {
  const held=facts.held;
  // Upgrade a declaration to a proof, or to an identified declaration. Never splice evidence into a proof.
  const stronger=!held||(!provesCredit(held,context.expected,context.id)
    &&(provesCredit(r,context.expected,context.id)||held.paymentId===null&&r.paymentId!==null));
  return {attempt:rememberAttempt(facts.attempt,r),terminal:facts.terminal||r.terminal,
    held:!context.applied&&decision.claimsCredit&&!decision.review&&stronger?r:held,
    review:facts.review??(decision.review?r.raw:null),
    dispute:facts.dispute??(r.dispute&&r.order?.id===context.id?r.raw:null)};
}

/** Import legacy root/last once. Current lastObservation is diagnostic, never a source of reconstructed facts. */
function readHistory(previous:Evidence|null,context:Context):Facts {
  const review=financialEvidenceObject(previous?.reviewObservation);
  const dispute=financialEvidenceObject(previous?.disputeObservation);
  const held=financialEvidenceObject(previous?.unappliedCredit);
  const known=financialEvidenceObject(previous?.knownAttempt);
  const current=previous?.orderEvidenceVersion===evidenceVersion;
  let facts:Facts={attempt:known,terminal:previous?.terminalOrderObserved===true,
    held:current&&held?read(held):null,review,
    dispute:dispute??(review&&read(review).order?.id===context.id&&read(review).dispute?review:null)};
  if(current)return facts;
  const root=previous?observationOnly(previous):null,last=financialEvidenceObject(previous?.lastObservation);
  // A materialized terminal flag or terminal attempt might have been recorded after the legacy root.
  // Import that earlier root before comparing it with the durable facts and the subsequent observations.
  if(root){
    const fromRoot=record({...facts,attempt:null,terminal:false},read(root),context);
    facts={...fromRoot,terminal:facts.terminal||fromRoot.terminal};
    if(known){
      if(tag(known.id)&&tag(facts.attempt?.id)&&facts.attempt.id!==known.id)facts.review??=root;
      facts.attempt={...facts.attempt,...known};
    }
  }
  for(const candidate of [held,last])if(candidate)facts=record(facts,read(observationOnly(candidate)),context);
  return facts;
}

/** The claim guard uses durable signals, independently of when (or whether) money may be applied. */
export function requiresReadOnlyReconciliation(value:unknown,amount:string,id:string):boolean {
  const facts=readHistory(financialEvidenceObject(value),{id,expected:cents(amount),applied:false,appliedReading:null,processing:false});
  return Boolean(facts.attempt||facts.terminal||facts.held||facts.review||facts.dispute);
}

/** Both writers consume the same facts. Only the reconciler can apply a current, admitted proof. */
export function inspectEvidence(row:EvidenceRow,snapshot:OrderSnapshot) {
  const latest=financialEvidenceObject(boundedOrderObservation(snapshot))!,incoming=read(latest);
  const previous=financialEvidenceObject(row.financial_evidence);
  const accredited=cents(row.accredited_amount)??0n,refunded=cents(row.refunded_amount)??0n;
  const applied=row.payment_state==='paid'||accredited>0n;
  const context:Context={id:snapshot.id,expected:cents(row.amount),applied,
    appliedReading:applied&&previous?read(previous):null,processing:row.payment_state==='processing'};
  const history=readHistory(previous,context),decision=contradictions(incoming,history,context);
  const facts=record(history,incoming,context,decision);
  const credit=provesCredit(incoming,context.expected,context.id),unpaid=provesUnpaid(incoming,context.expected,context.id);
  const incompatibleRow=row.payment_state==='disputed'||row.payment_state==='refunded'||refunded>0n
    ||(credit&&(row.payment_state==='closed_unpaid'||accredited>(context.expected??0n)));
  if(incompatibleRow)facts.review??=latest;
  const complex=Boolean(facts.review||facts.dispute);
  const changed=(!history.review&&facts.review!==null)||(!history.dispute&&facts.dispute!==null)
    ||facts.held!==history.held||facts.terminal!==history.terminal
    ||JSON.stringify(facts.attempt)!==JSON.stringify(history.attempt);
  // Fenced writers also promote previously unmaterialized legacy facts before any later omission.
  const hasNewFacts=changed||Boolean(previous?.orderEvidenceVersion!==evidenceVersion
    &&(history.review||history.dispute||history.held||history.attempt||history.terminal));
  return {previous,latest,facts,accredited,refunded,complex,hasNewFacts,disputed:facts.dispute!==null,
    priorLive:decision.priorLive,
    observed:{credit,unpaid,unpaidOrder:incoming.unpaid,terminal:incoming.terminal,
      incompleteCredit:!credit&&decision.claimsCredit,
      payment:snapshot.transactions.payments[0]}};
}

/** Fixed slots: current proof at the root for existing consumers; history contains only durable facts. */
export function retainEvidence(inspected:ReturnType<typeof inspectEvidence>,applied?:'credit'|'unpaid'):string {
  const {previous,latest,facts,priorLive,complex}=inspected;
  const base=applied?latest:{...previous};
  const dispute=facts.dispute&&!(facts.review&&read(facts.review).dispute)?facts.dispute:null;
  return JSON.stringify({...base,orderEvidenceVersion:evidenceVersion,
    ...(facts.attempt?{knownAttempt:facts.attempt}:{}),...(facts.terminal?{terminalOrderObserved:true}:{}),
    ...(!applied&&facts.held?{unappliedCredit:facts.held.raw}:{}),...(facts.review?{reviewObservation:facts.review}:{}),
    ...(dispute?{disputeObservation:dispute}:{}),
    ...(!applied?{lastObservation:priorLive&&!complex&&facts.held
      ?financialEvidenceObject(previous?.lastObservation)??facts.held.raw:latest}:{})});
}
