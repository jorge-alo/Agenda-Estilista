import { createHash } from 'node:crypto';
import type { CreateOrderRequest } from 'mercadopago/dist/clients/order/create/types';
import { FinancialCredential } from './financialCredential';
import { providerDiagnostic, type FinancialAttempt, type FinancialDiagnostics, type AttemptKind } from './financial.diagnostics';
import { isPilotPaymentMethod,type PilotPaymentMethod } from './financial.policy';

const API = 'https://api.mercadopago.com/v1/orders';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ORDER_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const ORDERS_MAX_BYTES = 65536, ORDERS_TIMEOUT_MS = 5000;
/** Shared bounded response reader; callers own timeout and HTTP error mapping. */
export async function readBoundedGatewayJson(response:Response,strictUtf8:boolean,facts:Record<string,unknown>,
  read:<T>(promise:Promise<T>)=>Promise<T>,httpError:()=>Error):Promise<unknown>{
  let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
  const reject=(outcome:string,bodyRule:string)=>{
    facts.outcome=outcome;facts.bodyRule=bodyRule;
    throw response.ok?new OrdersGatewayError('PET_ORDER_INVALID_RESPONSE',null,'body'):httpError();
  };
  try{
    const length=response.headers.get('content-length');
    if(length&&!/^\d+$/.test(length))return reject('body_limit','content_length_invalid');
    if(length&&Number(length)>ORDERS_MAX_BYTES)return reject('body_limit','content_length_over_limit');
    if(!response.body)return reject(response.ok?'parser_rejected':'http_error','body_missing');
    reader=response.body.getReader();
    const chunks:Buffer[]=[];
    let bytes=0;
    for(;;){
      const chunk=await read(reader.read());
      if(chunk.done)break;
      bytes+=chunk.value.byteLength;facts.bodyBytes=bytes;
      if(bytes>ORDERS_MAX_BYTES)return reject('body_limit','body_over_limit');
      chunks.push(Buffer.from(chunk.value));
    }
    const raw=Buffer.concat(chunks);
    let text:string;
    try{text=strictUtf8?new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(raw):raw.toString('utf8');}
    catch{return reject('invalid_json','utf8_invalid');}
    try{return JSON.parse(text);}catch{return reject('invalid_json','json_invalid');}
  }finally{
    if(reader){void reader.cancel().catch(()=>undefined);reader.releaseLock();}
    else if(response.body)void response.body.cancel().catch(()=>undefined);
  }
}
const LEGACY_BLOCKED_TYPES = ['ticket','atm','bank_transfer','digital_currency','voucher','consumer_credits'] as const;
const COMMERCIAL_BLOCKED_TYPES = ['ticket','atm','bank_transfer','digital_currency'] as const;
const LOCAL_TEST_BLOCKED_TYPES = ['ticket'] as const;

export class OrdersGatewayError extends Error {
  constructor(readonly code: 'PET_ORDER_UNAVAILABLE' | 'PET_ORDER_TIMEOUT' | 'PET_ORDER_NOT_FOUND'
    | 'PET_ORDER_CONFLICT' | 'PET_ORDER_INVALID_RESPONSE' | 'PET_ORDER_IDENTITY_MISMATCH'
    | 'PET_ORDER_INVALID_PAYLOAD' | 'PET_ORDER_DIAGNOSTIC_UNAVAILABLE', readonly retryAfterMs: number | null = null,
    readonly field?:string, public diagnosticAttemptId?:string) { super(code); }
}
/** The identity read succeeded, but local authorization no longer permits the mutation. */
export class OrderCancelDeferred extends OrdersGatewayError {
  constructor() { super('PET_ORDER_UNAVAILABLE'); }
}
export function amountInCents(value: unknown): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,7})(\.[0-9]{1,2})?$/.test(value)) {
    throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
  }
  const [whole, cents = ''] = value.split('.');
  return BigInt(whole) * 100n + BigInt(cents.padEnd(2, '0'));
}
export function orderPayloadHash(payload: string): Buffer { return createHash('sha256').update(payload, 'utf8').digest(); }
type OrderPayloadInput = { operationId: string; amount: string; frontendOrigin: string; slug: string };
function buildOrderPayloadForTypes(input: OrderPayloadInput, blockedTypes: readonly string[],includeCurrency=true): string {
  if (!UUID.test(input.operationId) || !/^[a-z0-9-]{1,160}$/.test(input.slug) || amountInCents(input.amount) <= 0n
    || !/^(0|[1-9][0-9]{0,7})\.[0-9]{2}$/.test(input.amount)) throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
  let origin: URL;
  try { origin = new URL(input.frontendOrigin); } catch { throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD'); }
  if (origin.protocol !== 'https:' || origin.origin !== input.frontendOrigin || origin.username || origin.password) {
    throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
  }
  const back = new URL(`/${input.slug}`, origin);
  back.searchParams.set('pet_operation', input.operationId);
  // Field names are checked against the installed Orders SDK types; no SDK request/retry is used.
  const payload = {
    type: 'online', processing_mode: 'manual', capture_mode: 'automatic', ...(includeCurrency?{currency:'ARS'}:{}),
    total_amount: input.amount, external_reference: input.operationId, expiration_time: 'PT15M',
    items: [{ title: 'Seña de reserva PET', quantity: 1, unit_price: input.amount }],
    config: { online: { success_url: back.toString(), failure_url: back.toString(), pending_url: back.toString(),
      retries: { allowed: false } }, payment_method: { max_installments: 1, not_allowed_types: [...blockedTypes] } },
  } satisfies CreateOrderRequest;
  return JSON.stringify(payload);
}
/** Historical canonical payload retained for persisted operations. */
export function buildOrderPayload(input: OrderPayloadInput): string {
  return buildOrderPayloadForTypes(input, LEGACY_BLOCKED_TYPES);
}
/** Distinct durable profile without adding fields to the provider contract. */
export function buildCommercialOrderPayload(input: OrderPayloadInput): string {
  return JSON.stringify(JSON.parse(buildOrderPayloadForTypes(input, COMMERCIAL_BLOCKED_TYPES)), null, 2);
}
/** Recognition only: the original commercial bytes are not valid for new Orders API requests. */
function buildLegacyCommercialOrderPayload(input: OrderPayloadInput): string {
  return JSON.stringify(JSON.parse(buildOrderPayload(input)), null, 2);
}
/** E2-validated payload shape; only the explicitly authorized local-test runtime may dispatch it. */
export function buildLocalTestOrderPayload(input: OrderPayloadInput): string {
  return buildOrderPayloadForTypes(input, LOCAL_TEST_BLOCKED_TYPES);
}
/** B1 canonical form only. No public preparation/readiness or production dispatch is enabled. */
export function buildProductionPilotOrderPayload(input:OrderPayloadInput):string{
  if(input.slug!=='pelu2')throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
  return buildOrderPayloadForTypes(input,LOCAL_TEST_BLOCKED_TYPES,false);
}

export interface OrderExpectation { externalReference: string; amount: string; payload?: string; payloadHash?: Buffer }
export type OrderSearchResult=({kind:'inconclusive_empty'|'ambiguous'}|{kind:'found';order:OrderSnapshot})&{diagnosticAttemptId?:string};
export type ObservedPaymentMethod='account_money'|'other'|'indeterminate';
export interface OrderSnapshot {
  diagnosticAttemptId?: string;
  id: string; sellerId: string; applicationId: string; externalReference: string; amount: string; currency: 'ARS';
  status: string; statusDetail: string | null; checkoutUrl: string | null; updatedAt: string | null;
  totalPaidAmount: string | null;
  observedPaymentMethod?:ObservedPaymentMethod;
  unexpectedMarketplaceFee?:boolean;
  processingMode?:string|null; captureMode?:string|null;
  // Empty normalized arrays are NOT proof of absence unless their presence is explicit.
  evidencePresence: { payments: boolean; refunds: boolean; chargebacks: boolean };
  transactions: { payments: Record<string, string>[]; refunds: Record<string, string>[]; chargebacks: Record<string, string>[] };
}
export interface InitialNavigationHistory {
  checkout_state:string;
  financial_evidence:unknown;provider_status:string|null;provider_status_detail:string|null;
  payment_state:string;accredited_amount:string;refunded_amount:string;paid_at?:unknown;
}
export function financialEvidenceObject(value:unknown):Record<string,unknown>|null{
  try{const parsed:unknown=typeof value==='string'?JSON.parse(value):value;
    return parsed!==null&&typeof parsed==='object'&&!Array.isArray(parsed)?parsed as Record<string,unknown>:null;
  }catch{return null;}
}
export function checkoutAlreadyBlocked(row:InitialNavigationHistory):boolean{
  return row.checkout_state==='rejected'||financialEvidenceObject(row.financial_evidence)?.initialNavigation==='blocked'
    ||row.paid_at!=null||!['none','pending'].includes(row.payment_state)||amountInCents(row.accredited_amount)>0n||amountInCents(row.refunded_amount)>0n
    ||(row.provider_status!==null&&row.provider_status!=='created')||(row.provider_status_detail!==null&&row.provider_status_detail!=='created');
}
/** Capability to await the buyer, NEVER evidence of no payment, capture, cancellation or closure. */
export function isAwaitingPayerObservation(order:OrderSnapshot):boolean{
  try{return order.currency==='ARS'&&amountInCents(order.amount)>0n&&order.status==='created'
    &&(order.statusDetail===null||order.statusDetail==='created')
    &&!order.unexpectedMarketplaceFee
    &&(order.totalPaidAmount===null||amountInCents(order.totalPaidAmount)===0n)
    &&order.transactions.payments.length===0&&order.transactions.refunds.length===0&&order.transactions.chargebacks.length===0;
  }catch{return false;}
}
export function orderObservation(order:OrderSnapshot){
  return {order:{id:order.id,status:order.status,status_detail:order.statusDetail,total_amount:order.amount,
    total_paid_amount:order.totalPaidAmount,currency:order.currency,updated_at:order.updatedAt,
    processing_mode:['manual','automatic'].includes(order.processingMode??'')?order.processingMode:null,
    capture_mode:['manual','automatic','automatic_async'].includes(order.captureMode??'')?order.captureMode:null},evidencePresence:order.evidencePresence,
    payments:order.transactions.payments,refunds:order.transactions.refunds,chargebacks:order.transactions.chargebacks};
}
export function boundedOrderObservation(order:OrderSnapshot):string{
  const raw=orderObservation(order),json=JSON.stringify(raw);
  return json.length<=60000?json:JSON.stringify({order:raw.order,evidencePresence:raw.evidencePresence,truncated:true,
    observedCounts:{payments:order.evidencePresence.payments?order.transactions.payments.length:null,
      refunds:order.evidencePresence.refunds?order.transactions.refunds.length:null,
      chargebacks:order.evidencePresence.chargebacks?order.transactions.chargebacks.length:null}});
}
/** blocked is absorbing. All B1 writers carry this marker even when replacing/retaining financial facts. */
export function withInitialNavigation(evidence:string,blocked:boolean):string{
  return JSON.stringify({...financialEvidenceObject(evidence),initialNavigation:blocked?'blocked':'awaiting_payer'});
}
export function hasCompleteOrderEvidence(order: OrderSnapshot): boolean {
  return typeof order.totalPaidAmount === 'string'
    && /^(0|[1-9][0-9]{0,7})(\.[0-9]{1,2})?$/.test(order.totalPaidAmount)
    && order.evidencePresence?.payments === true && order.evidencePresence?.refunds === true
    && order.evidencePresence?.chargebacks === true;
}
export function hasVerifiedUnpaidEvidence(order: OrderSnapshot): boolean {
  return hasCompleteOrderEvidence(order) && amountInCents(order.totalPaidAmount) === 0n
    && order.transactions.payments.length === 0 && order.transactions.refunds.length === 0
    && order.transactions.chargebacks.length === 0;
}
function evidenceDiagnosticFacts(order: OrderSnapshot): Record<string, unknown> {
  return { evidencePresence: { ...order.evidencePresence, totalPaidAmount: order.totalPaidAmount !== null },
    paymentEvidenceComplete: hasCompleteOrderEvidence(order),initialNavigationCandidate:isAwaitingPayerObservation(order),
    processingMode:order.processingMode,captureMode:order.captureMode };
}
export interface InspectionDiagnosticOptions { includeOrderSummary?: boolean }
const MAX_INSPECTION_TRANSACTION_STATES=20;
function inspectionDiagnosticFacts(order:OrderSnapshot):Record<string,unknown>{
  const states=(rows:Record<string,string>[])=>rows.slice(0,MAX_INSPECTION_TRANSACTION_STATES).map(row=>({
    ...(row.status?{status:row.status}:{}),...(row.status_detail?{status_detail:row.status_detail}:{})}));
  const payments=order.transactions.payments,refunds=order.transactions.refunds,chargebacks=order.transactions.chargebacks;
  return {providerOrder:{status:order.status,...(order.statusDetail?{status_detail:order.statusDetail}:{})},
    providerTransactions:{paymentCount:order.evidencePresence.payments?payments.length:null,payments:states(payments),
      refundCount:order.evidencePresence.refunds?refunds.length:null,refunds:states(refunds),
      chargebackCount:order.evidencePresence.chargebacks?chargebacks.length:null,chargebacks:states(chargebacks),
      truncated:payments.length>MAX_INSPECTION_TRANSACTION_STATES||refunds.length>MAX_INSPECTION_TRANSACTION_STATES
        ||chargebacks.length>MAX_INSPECTION_TRANSACTION_STATES}};
}
function object(value: unknown,field='body'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new OrdersGatewayError('PET_ORDER_INVALID_RESPONSE',null,field);
  return value as Record<string, unknown>;
}
function providerId(value: unknown,field:string): string {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== 'string' || !/^[1-9][0-9]{0,31}$/.test(text)) throw new OrdersGatewayError('PET_ORDER_INVALID_RESPONSE',null,field);
  return text;
}
function tag(value: unknown, max: number,field='body'): string {
  if (typeof value !== 'string' || value.length > max || !/^[a-zA-Z0-9_.:-]+$/.test(value)) {
    throw new OrdersGatewayError('PET_ORDER_INVALID_RESPONSE',null,field);
  }
  return value;
}
function checkoutUrl(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > 4096) throw new OrdersGatewayError('PET_ORDER_INVALID_RESPONSE',null,'checkout_url');
  let url: URL;
  try { url = new URL(value); } catch { throw new OrdersGatewayError('PET_ORDER_INVALID_RESPONSE',null,'checkout_url'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash
    || !['www.mercadopago.com.ar','sandbox.mercadopago.com.ar'].includes(url.hostname)) {
    throw new OrdersGatewayError('PET_ORDER_INVALID_RESPONSE',null,'checkout_url.host');
  }
  return value;
}
function evidence(value: unknown,field:string): Record<string, string>[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 100) throw new OrdersGatewayError('PET_ORDER_INVALID_RESPONSE',null,field);
  return value.map(item => {
    const record = object(item,field), result: Record<string, string> = {};
    for (const key of ['id','payment_id','transaction_id','case_id','reference_id','status','status_detail',
      'amount','paid_amount','refunded_amount','currency']) {
      if (record[key] !== undefined) {
        const text = typeof record[key] === 'number' && Number.isSafeInteger(record[key]) ? String(record[key]) : record[key];
        result[key] = tag(text, 64,field);
      }
    }
    return result;
  });
}
const rejectionDetails=new Set(['rejected','rejected_by_issuer','rejected_by_bank','high_risk','insufficient_amount',
  'cc_rejected_bad_filled_card_number','cc_rejected_bad_filled_date','cc_rejected_bad_filled_other',
  'cc_rejected_bad_filled_security_code','cc_rejected_blacklist','cc_rejected_call_for_authorize',
  'cc_rejected_card_disabled','cc_rejected_card_error','cc_rejected_duplicated_payment','cc_rejected_high_risk',
  'cc_rejected_insufficient_amount','cc_rejected_invalid_installments','cc_rejected_max_attempts',
  'cc_rejected_other_reason','cc_rejected_time_out']);
const cancellationDetails=new Set(['canceled','cancelled','expired']);
function isClosedUnpaidMethodAttempt(payment:Record<string,string>):boolean{
  // Only recognized terminal pairs may be ignored for method attribution. A missing detail
  // is supported for a terminal status, but an explicit unknown or incompatible detail is not.
  const {status,status_detail:detail,paid_amount:paid,refunded_amount:refunded}=payment;
  const allowed=status==='rejected'?rejectionDetails:status==='canceled'||status==='cancelled'?cancellationDetails:null;
  return allowed!==null&&(detail===undefined||allowed.has(detail))
    &&[paid,refunded].every(amount=>amount===undefined||/^0(?:\.0{1,2})?$/.test(amount));
}
function observedAccreditedMethod(raw:unknown, payments:Record<string,string>[]):ObservedPaymentMethod{
  if(!Array.isArray(raw)||raw.length!==payments.length)return 'indeterminate';
  let observed:ObservedPaymentMethod|undefined;
  for(const [index,payment] of payments.entries()){
    if(payment.status!=='processed'||payment.status_detail!=='accredited'){
      if(!isClosedUnpaidMethodAttempt(payment))return 'indeterminate';
      continue;
    }
    const rawMethod=(raw[index] as Record<string,unknown>).payment_method;
    const method=rawMethod&&typeof rawMethod==='object'&&!Array.isArray(rawMethod)?rawMethod as Record<string,unknown>:null;
    const id=method?.id,type=method?.type;
    if(typeof id!=='string'||typeof type!=='string'||!methodTag.test(id)||!methodTag.test(type))return 'indeterminate';
    if((id==='account_money')!==(type==='account_money'))return 'indeterminate';
    const current=id==='account_money'?'account_money':'other';
    if(observed!==undefined&&observed!==current)return 'indeterminate';
    observed=current;
  }
  return observed??'indeterminate';
}
const methodTag=/^[a-z0-9_]{1,64}$/;
const catalogueFields=new Set(['id','name','payment_type_id','status','secure_thumbnail','thumbnail','deferred_capture',
  'settings','additional_info_needed','min_allowed_amount','max_allowed_amount','accreditation_time','financial_institutions','processing_modes']);
function catalogueLimit(value:unknown):bigint{
  const text=typeof value==='number'&&Number.isFinite(value)&&Math.abs(value)<=Number.MAX_SAFE_INTEGER?String(value):value;
  if(typeof text!=='string'||!/^(0|[1-9][0-9]{0,15})(\.[0-9]{1,2})?$/.test(text))throw new Error('INVALID_LIMIT');
  const [whole,fraction='']=text.split('.');return BigInt(whole)*100n+BigInt(fraction.padEnd(2,'0'));
}
type CatalogueRule='catalogue_not_array'|'catalogue_too_many_rows'|'catalogue_empty'|'row_not_object'|'row_id_invalid'
  |'row_type_invalid'|'row_status_invalid'|'balance_signal'|'duplicate_conflict'|'duplicate_range_inverted'|'unknown_field'|'field_type_invalid'
  |'accreditation_time_invalid'|'row_limit_invalid'|'row_limits_inverted'|'method_absent'|'method_duplicate'
  |'method_type_mismatch'|'method_inactive'|'method_limits_invalid'|'method_amount_outside_limits'
  |'experimental_disabled'|'http_not_200'|'content_type_not_json';
type CatalogueIssue={rule:CatalogueRule;rowIndex?:number;field?:string};
type CatalogueDiagnostics={issueCount:number;issuesByRule:Partial<Record<CatalogueRule,number>>;issues:CatalogueIssue[]};
type CatalogueAssessment={decision:'strict_pass'|'experimental_absence_allowed'|'rejected';rowCount:number|null;
  selectedCount:number|null;methodActive?:boolean;amountWithinLimits?:boolean;issue?:CatalogueIssue;diagnostics?:CatalogueDiagnostics};
const catalogueObject=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const emptyCatalogueObject=(value:unknown)=>catalogueObject(value)&&Object.keys(value).length===0;
const catalogueStatus=new Set(['active','inactive','deactive','temporally_deactive']);
const balanceTag=/account[_ -]*money/i;
function hasCatalogueBalanceSignal(entry:unknown):boolean{
  // Inspect decoded keys and values, even in fields the structural checks reject.
  const pending=[entry];
  while(pending.length){
    const value=pending.pop();
    if(typeof value==='string'&&balanceTag.test(value))return true;
    if(value&&typeof value==='object')for(const [key,child] of Object.entries(value)){
      if(balanceTag.test(key))return true;
      pending.push(child);
    }
  }
  return false;
}
function* absentCatalogueIssues(rows:unknown[]):Generator<CatalogueIssue>{
  const seen=new Map<string,{status:string;min:bigint|null;max:bigint|null}>();
  if(!rows.length)yield {rule:'catalogue_empty'};
  for(const [rowIndex,entry] of rows.entries()){
    const fail=(rule:CatalogueRule,field?:string)=>({rule,rowIndex,field});
    if(!catalogueObject(entry)){
      yield fail('row_not_object');
      if(hasCatalogueBalanceSignal(entry))yield fail('balance_signal');
      continue;
    }
    const row=entry,{id,payment_type_id:type,status}=row;
    const validId=typeof id==='string'&&methodTag.test(id),validType=typeof type==='string'&&methodTag.test(type);
    const validStatus=typeof status==='string'&&catalogueStatus.has(status);
    if(!validId)yield fail('row_id_invalid');
    if(!validType)yield fail('row_type_invalid');
    if(!validStatus)yield fail('row_status_invalid');
    if(hasCatalogueBalanceSignal(row))yield fail('balance_signal');
    // Do not treat unrecognized restriction metadata as absence or emit unknown field names.
    if(!Object.keys(row).every(key=>catalogueFields.has(key)))yield fail('unknown_field');
    for(const key of ['name','secure_thumbnail','thumbnail','deferred_capture']){
      if(row[key]!=null&&typeof row[key]!=='string')yield fail('field_type_invalid',key);
    }
    // Accept the object/empty-object forms illustrated in the official response alongside existing arrays.
    const {settings,financial_institutions:institutions,additional_info_needed:info,processing_modes:modes}=row;
    if(settings!=null&&!catalogueObject(settings)&&!(Array.isArray(settings)&&settings.every(catalogueObject)))
      yield fail('field_type_invalid','settings');
    if(institutions!=null&&!emptyCatalogueObject(institutions)&&!(Array.isArray(institutions)&&institutions.every(catalogueObject)))
      yield fail('field_type_invalid','financial_institutions');
    if(info!=null&&!(Array.isArray(info)&&(info.every(item=>typeof item==='string')||info.every(emptyCatalogueObject))))
      yield fail('field_type_invalid','additional_info_needed');
    if(modes!=null&&typeof modes!=='string'&&!(Array.isArray(modes)&&modes.every(item=>typeof item==='string')))
      yield fail('field_type_invalid','processing_modes');
    if(row.accreditation_time!=null&&!((typeof row.accreditation_time==='number'||typeof row.accreditation_time==='string')
        &&/^[0-9]{1,16}(?:\.[0-9]{1,2})?$/.test(String(row.accreditation_time))))yield fail('accreditation_time_invalid');
    let min:bigint|null=null,max:bigint|null=null,validLimits=true;
    try{if(row.min_allowed_amount!=null)min=catalogueLimit(row.min_allowed_amount);}
    catch{validLimits=false;yield fail('row_limit_invalid','min_allowed_amount');}
    try{if(row.max_allowed_amount!=null)max=catalogueLimit(row.max_allowed_amount);}
    catch{validLimits=false;yield fail('row_limit_invalid','max_allowed_amount');}
    if(min!==null&&max!==null&&min>max){validLimits=false;yield fail('row_limits_inverted');}
    if(!validId||!validType||!validStatus||!validLimits)continue;
    // Accumulate the intersection of explicit bounds for this id/type; no row wins.
    const key=`${id}:${type}`,previous=seen.get(key);
    if(!previous){seen.set(key,{status,min,max});continue;}
    if(previous.status!==status)yield fail('duplicate_conflict','status');
    if(previous.min!==null&&min!==null&&previous.min!==min)yield fail('duplicate_conflict','min_allowed_amount');
    if(previous.max!==null&&max!==null&&previous.max!==max)yield fail('duplicate_conflict','max_allowed_amount');
    const wasInverted=previous.min!==null&&previous.max!==null&&previous.min>previous.max;
    if(min!==null&&(previous.min===null||min>previous.min))previous.min=min;
    if(max!==null&&(previous.max===null||max<previous.max))previous.max=max;
    if(!wasInverted&&previous.min!==null&&previous.max!==null&&previous.min>previous.max)
      yield fail('duplicate_range_inverted');
  }
}

export const PAYMENT_METHODS_URL='https://api.mercadopago.com/v1/payment_methods';
export function isExperimentalCatalogueRead(allow:boolean,method:PilotPaymentMethod,amount:string,environment:string):boolean{
  return allow&&method.type==='account_money'&&amount==='100.00'&&environment==='production';
}
export function evaluatePaymentCatalogue(data:unknown,method:PilotPaymentMethod,amount:string,experimental:boolean,
  httpStatus:unknown,contentType:unknown,collectIssues=false):CatalogueAssessment{
  const rowCount=Array.isArray(data)?data.length:null;
  if(!Array.isArray(data)||data.length>1000)return {decision:'rejected',rowCount,selectedCount:null,
    issue:{rule:Array.isArray(data)?'catalogue_too_many_rows':'catalogue_not_array'}};
  const selected=data.filter(row=>row&&typeof row==='object'&&!Array.isArray(row)&&(row as Record<string,unknown>).id===method.id);
  const selectedCount=selected.length;
  const row=selectedCount===1?selected[0] as Record<string,unknown>:null;
  let absenceIssue:CatalogueIssue|null=null;
  let diagnostics:CatalogueDiagnostics|undefined;
  if(selectedCount===0){
    absenceIssue=!experimental?{rule:'experimental_disabled'}:httpStatus!==200?{rule:'http_not_200'}:
      contentType!=='application/json'?{rule:'content_type_not_json'}:null;
    if(!absenceIssue){
      if(collectIssues)diagnostics={issueCount:0,issuesByRule:{},issues:[]};
      for(const issue of absentCatalogueIssues(data)){
        absenceIssue??=issue;
        if(!diagnostics)break;
        diagnostics.issueCount++;
        diagnostics.issuesByRule[issue.rule]=(diagnostics.issuesByRule[issue.rule]??0)+1;
        if(diagnostics.issues.length<32)diagnostics.issues.push(issue);
      }
    }
    if(!absenceIssue)return {decision:'experimental_absence_allowed',rowCount,selectedCount};
  }
  const active=!!row&&row.payment_type_id===method.type&&row.status==='active';
  let within=false,limitRule:CatalogueRule='method_limits_invalid';
  try{
    if(row){const min=catalogueLimit(row.min_allowed_amount),max=catalogueLimit(row.max_allowed_amount),wanted=amountInCents(amount);
      within=min<=max&&wanted>=min&&wanted<=max;
      if(min<=max)limitRule='method_amount_outside_limits';}
  }catch{/* Missing/invalid limits never imply unlimited. */}
  return {decision:active&&within?'strict_pass':'rejected',rowCount,selectedCount,
    methodActive:active,amountWithinLimits:within,...(diagnostics?{diagnostics}:{}),issue:active&&within?undefined:absenceIssue??{rule:
      !row?(selectedCount===0?'method_absent':'method_duplicate'):row.payment_type_id!==method.type?'method_type_mismatch':!active?'method_inactive':limitRule}};
}
function parseOrder(value: unknown, credential: FinancialCredential, expected: OrderExpectation, id?: string): OrderSnapshot {
  const row = object(value), integration = object(row.integration_data,'integration_data');
  const sellerId = providerId(row.user_id,'user_id'), applicationId = providerId(integration.application_id,'integration_data.application_id');
  if (typeof row.id !== 'string' || !ORDER_ID.test(row.id)) throw new OrdersGatewayError('PET_ORDER_INVALID_RESPONSE',null,'id');
  for(const [field,valid] of [['id',id===undefined||row.id===id],['user_id',sellerId===credential.sellerId],
    ['integration_data.application_id',applicationId===credential.applicationId],['external_reference',row.external_reference===expected.externalReference],
    ['currency',row.currency==='ARS'],['type',row.type==='online']] as const){
    if(!valid)throw new OrdersGatewayError('PET_ORDER_IDENTITY_MISMATCH',null,field);
  }
  let amount:bigint;
  // Preserve the prior financial-mismatch classification for malformed money, as well as rejection.
  try{amount=amountInCents(row.total_amount);}catch{throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD',null,'total_amount');}
  if(amount!==amountInCents(expected.amount))throw new OrdersGatewayError('PET_ORDER_IDENTITY_MISMATCH',null,'total_amount');
  const transactions = row.transactions == null ? {} : object(row.transactions,'transactions');
  let totalPaidAmount: string | null = null;
  if (row.total_paid_amount != null) {
    try { amountInCents(row.total_paid_amount); }
    catch { throw new OrdersGatewayError('PET_ORDER_INVALID_RESPONSE',null,'total_paid_amount'); }
    totalPaidAmount = row.total_paid_amount as string;
  }
  const updatedAt = row.last_updated_date;
  if (updatedAt !== undefined && (typeof updatedAt !== 'string' || updatedAt.length > 40
    || !Number.isFinite(Date.parse(updatedAt)))) throw new OrdersGatewayError('PET_ORDER_INVALID_RESPONSE',null,'last_updated_date');
  const fee=row.marketplace_fee;
  let feeCents=0n;
  // Fee is a checkout condition, not evidence for payment or refund decisions.
  try{if(row.status==='created'&&fee!=null)feeCents=amountInCents(typeof fee==='number'?String(fee):fee);}catch{throw new OrdersGatewayError('PET_ORDER_INVALID_RESPONSE',null,'marketplace_fee');}
  return { id: row.id, sellerId, applicationId, externalReference: expected.externalReference, amount: expected.amount,
    currency: 'ARS', status: tag(row.status, 32,'status'), statusDetail: row.status_detail == null ? null : tag(row.status_detail, 64,'status_detail'),
    checkoutUrl: checkoutUrl(row.checkout_url), updatedAt: typeof updatedAt === 'string' ? updatedAt : null,
    unexpectedMarketplaceFee:feeCents>0n,
    totalPaidAmount,processingMode:row.processing_mode==null?null:tag(row.processing_mode,32,'processing_mode'),
    captureMode:row.capture_mode==null?null:tag(row.capture_mode,32,'capture_mode'),
    evidencePresence: { payments: transactions.payments != null,
      refunds: transactions.refunds != null, chargebacks: transactions.chargebacks != null },
    transactions: { payments: evidence(transactions.payments,'transactions.payments'), refunds: evidence(transactions.refunds,'transactions.refunds'), chargebacks: evidence(transactions.chargebacks,'transactions.chargebacks') } };
}
export function isProductionPilotOrderPayload(expected:OrderExpectation):boolean{
  try{return validatePayload(expected,'production_pilot')===expected.payload;}catch{return false;}
}
export function isCommercialOrderPayload(expected: OrderExpectation): boolean {
  try { return validatePayload(expected,'commercial_persisted') === expected.payload; } catch { return false; }
}
export function isHistoricalOrderPayload(expected: OrderExpectation): boolean {
  try { return validatePayload(expected,'historical_with_local_test') === expected.payload; }
  catch { return isProductionPilotOrderPayload(expected); }
}
type CanonicalPayloadProfile = 'historical' | 'historical_with_local_test' | 'production_pilot' | 'commercial' | 'commercial_persisted';
function validatePayload(expected: OrderExpectation, profile: CanonicalPayloadProfile): string {
  try {
    if (!expected.payload || !Buffer.isBuffer(expected.payloadHash)
      || !orderPayloadHash(expected.payload).equals(expected.payloadHash)) throw new Error();
    const payload = object(JSON.parse(expected.payload)), config = object(payload.config), online = object(config.online);
    const url = new URL(String(online.success_url));
    const input = { operationId: expected.externalReference, amount: expected.amount,
      frontendOrigin: url.origin, slug: url.pathname.slice(1) };
    const matches = profile === 'production_pilot' ? buildProductionPilotOrderPayload(input) === expected.payload
      : profile === 'commercial' || profile === 'commercial_persisted' ? buildCommercialOrderPayload(input) === expected.payload
        || (profile === 'commercial_persisted' && buildLegacyCommercialOrderPayload(input) === expected.payload)
      : buildOrderPayload(input) === expected.payload
        || (profile === 'historical_with_local_test' && buildLocalTestOrderPayload(input) === expected.payload);
    if (!matches) throw new Error();
    return expected.payload;
  } catch { throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD',null,'payload'); }
}

/** Explicit injected transport, fixed API origin, no import-time calls and no retry loop. */
export function createOrdersGateway(fetchImpl: typeof fetch, timeoutMs = ORDERS_TIMEOUT_MS,
  beforeRequest?: (credential: FinancialCredential) => Promise<void>, diagnostics?:FinancialDiagnostics,
   options: { allowLocalTestPayload?: boolean; payloadProfile?:'production_pilot'|'commercial'; observeAccreditedMethod?:boolean;
     onAccessRejected?:(credential:FinancialCredential)=>Promise<void> } = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > ORDERS_TIMEOUT_MS) throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
  async function execute<T>(credential:FinancialCredential,kind:AttemptKind,work:(attempt:FinancialAttempt|undefined,facts:Record<string,unknown>)=>Promise<T>,reserved?:FinancialAttempt):Promise<T>{
    await beforeRequest?.(credential);
    let attempt:FinancialAttempt|undefined=reserved;
    if(!attempt&&diagnostics){try{attempt=await diagnostics.start(credential,kind);}catch{throw new OrdersGatewayError('PET_ORDER_DIAGNOSTIC_UNAVAILABLE');}}
    const facts:Record<string,unknown>={outcome:'blocked'},start=Date.now();
    try{
      const result=await work(attempt,facts);
      await attempt?.record('result',{...facts,elapsedMs:Date.now()-start}).catch(()=>undefined);
      return result;
    }catch(error){
      const safe=error instanceof OrdersGatewayError?error:new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
      if(safe.code==='PET_ORDER_TIMEOUT')facts.outcome='timeout';
      else if(safe.field&&facts.outcome!=='body_limit'&&facts.outcome!=='invalid_json')facts.outcome='parser_rejected';
      await attempt?.record('result',{...facts,code:safe.code,field:safe.field,elapsedMs:Date.now()-start}).catch(()=>undefined);
      safe.diagnosticAttemptId=attempt?.id;throw safe;
    }
  }
  async function request(path: string, credential: FinancialCredential, facts:Record<string,unknown>,attempt:FinancialAttempt|undefined,
    method = 'GET', body?: string, key?: string,resource:'orders'|'payment_methods'='orders',strictUtf8=false,
    canSend?: () => Promise<boolean>): Promise<unknown> {
    if (!(credential instanceof FinancialCredential)) throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
    // Also runs between cancel's identity GET and its POST; no remote request bypasses runtime scope.
    await beforeRequest?.(credential);
    // Scope and diagnostic preparation have completed. No further await before invoking transport.
    if(canSend && !await canSend())throw new OrderCancelDeferred();
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeoutMs);
    function limited<T>(promise: Promise<T>): Promise<T> {
      return new Promise((resolve, reject) => {
        const aborted = () => reject(new OrdersGatewayError('PET_ORDER_TIMEOUT'));
        controller.signal.addEventListener('abort', aborted, { once: true });
        promise.then(value => { controller.signal.removeEventListener('abort', aborted); resolve(value); },
          () => { controller.signal.removeEventListener('abort', aborted); reject(new OrdersGatewayError('PET_ORDER_UNAVAILABLE')); });
        if (controller.signal.aborted) aborted();
      });
    }
    let response: Response | undefined;
    try {
      facts.outcome='transport_error';
      response = await limited(fetchImpl(resource==='payment_methods'?PAYMENT_METHODS_URL:`${API}${path}`, { method, body, signal: controller.signal,
        redirect: 'error', credentials: 'omit', cache: 'no-store', headers: { Accept: 'application/json',
          Authorization: credential.authorization(), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(key ? { 'X-Idempotency-Key': key } : {}) } }));
      const retry=response.headers.get('retry-after');
      const milliseconds=retry&&/^\d+$/.test(retry)?Number(retry)*1000:retry?Math.max(0,Date.parse(retry)-Date.now()):NaN;
      Object.assign(facts,{outcome:'headers',httpStatus:response.status,contentType:response.headers.get('content-type')?.split(';')[0]??'unknown',
        requestId:response.headers.get('x-request-id'),correlationId:response.headers.get('x-correlation-id'),
        retryAfterMs:Number.isSafeInteger(milliseconds)?milliseconds:undefined});
      await attempt?.record('headers',facts).catch(()=>undefined);
      const httpError=()=>new OrdersGatewayError(response!.status===404?'PET_ORDER_NOT_FOUND':response!.status===409?'PET_ORDER_CONFLICT':'PET_ORDER_UNAVAILABLE',
        Number.isSafeInteger(milliseconds)?milliseconds:null);
      let parsed:unknown;
      try { parsed=await readBoundedGatewayJson(response,strictUtf8,facts,limited,httpError); }
      catch(error) {
        // Once an error response provides Retry-After, a failed body read must not discard it.
        if(!response.ok&&Number.isSafeInteger(milliseconds)&&error instanceof OrdersGatewayError&&error.retryAfterMs===null){
          throw new OrdersGatewayError(error.code,milliseconds,error.field);
        }
        throw error;
      }
      if(!response.ok){
        Object.assign(facts,providerDiagnostic(parsed),{outcome:'http_error'});
        const error=parsed && typeof parsed==='object' && !Array.isArray(parsed) ? (parsed as Record<string,unknown>).error : undefined;
        if(resource==='orders' && response.status===401 && (error==='invalid_token'||error==='invalid_access_token') && options.onAccessRejected){
          await options.onAccessRejected(credential);
          throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
        }
        throw httpError();
      }
      // Quarantined hint only. It is NOT used for association or money unless the complete parser succeeds.
      if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed))facts.candidateOrderId=(parsed as Record<string,unknown>).id;
      return parsed;
    } catch (error) { throw error instanceof OrdersGatewayError ? error : new OrdersGatewayError('PET_ORDER_INVALID_RESPONSE'); }
    finally {
      clearTimeout(timer);
      if(response?.body&&!response.bodyUsed&&!response.body.locked)void response.body.cancel().catch(()=>undefined);
    }
  }
  function validateReference(credential: FinancialCredential, expected: OrderExpectation) {
    if (!(credential instanceof FinancialCredential) || !UUID.test(expected.externalReference)
      || expected.externalReference !== credential.operationId || amountInCents(expected.amount) <= 0n) {
      throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
    }
  }
  async function get(credential:FinancialCredential,expected:OrderExpectation,id:string,inspection:InspectionDiagnosticOptions={}){
    validateReference(credential,expected);
    if(!ORDER_ID.test(id))throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
    return execute(credential,'get',async(attempt,facts)=>{
      const body=await request(`/${encodeURIComponent(id)}`,credential,facts,attempt);
      const result=parseOrder(body,credential,expected,id);
      if(options.observeAccreditedMethod&&credential.purpose==='reconciliation'){
        const transactions=object(body).transactions;
        result.observedPaymentMethod=observedAccreditedMethod(transactions==null?undefined:object(transactions).payments,result.transactions.payments);
      }
      Object.assign(facts,{outcome:'parsed',verifiedOrderId:result.id},evidenceDiagnosticFacts(result),
        inspection.includeOrderSummary?inspectionDiagnosticFacts(result):{});
      result.diagnosticAttemptId=attempt?.id;return result;
    });
  }
  return {
    /** Fixed metadata GET under prepared authority; no catalogue, credentials or arbitrary URLs escape. */
    async readPaymentMethod(credential:FinancialCredential,method:PilotPaymentMethod,amount:string,attempt:FinancialAttempt,
      allowAccountMoneyCatalogueAbsence=false):Promise<void>{
      if(credential.purpose!=='creation'||!isPilotPaymentMethod(method)
        ||amountInCents(amount)<=0n)throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
      return execute(credential,'get',async(reserved,facts)=>{
        Object.assign(facts,{stage:'payment_methods',selectedMethodId:method.id,selectedMethodType:method.type});
        const experimental=isExperimentalCatalogueRead(allowAccountMoneyCatalogueAbsence,method,amount,credential.environment);
        const data=await request('',credential,facts,reserved,'GET',undefined,undefined,'payment_methods',experimental);
        const assessment=evaluatePaymentCatalogue(data,method,amount,experimental,facts.httpStatus,facts.contentType);
        if(assessment.decision==='experimental_absence_allowed'){
          Object.assign(facts,{outcome:'parsed',catalogueConclusion:'not_verified_absent',catalogueDecision:'experimental_absence_allowed'});
          return;
        }
        if(assessment.selectedCount!==null)Object.assign(facts,{methodActive:assessment.methodActive,amountWithinLimits:assessment.amountWithinLimits});
        if(assessment.decision==='rejected')throw new OrdersGatewayError('PET_ORDER_INVALID_RESPONSE',null,
          assessment.methodActive?'payment_methods.limits':'payment_methods.selected');
        facts.outcome='parsed';
      },attempt);
    },
    async create(credential: FinancialCredential, expected: OrderExpectation, key: string) {
      validateReference(credential, expected);
      if (credential.purpose !== 'creation' || !UUID.test(key)) throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
      return execute(credential,'create',async(attempt,facts)=>{
        const result=parseOrder(await request('',credential,facts,attempt,'POST',
           validatePayload(expected, options.payloadProfile ?? (options.allowLocalTestPayload === true ? 'historical_with_local_test' : 'historical')),key),credential,expected);
        Object.assign(facts,{outcome:'parsed',verifiedOrderId:result.id},evidenceDiagnosticFacts(result));result.diagnosticAttemptId=attempt?.id;return result;
      });
    },
    get,
    async search(credential: FinancialCredential, expected: OrderExpectation, begin: string, end: string,
      options:InspectionDiagnosticOptions={}):Promise<OrderSearchResult> {
      validateReference(credential, expected);
      if (![begin,end].every(value => /^\d{4}-\d\d-\d\dT.*Z$/.test(value) && Number.isFinite(Date.parse(value)))
        || Date.parse(begin) > Date.parse(end)||Date.parse(end)-Date.parse(begin)>30*86400000) throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
      const params = new URLSearchParams({ external_reference: expected.externalReference, begin_date: begin,
        end_date: end, offset: '0', limit: '2' });
      return execute(credential,'search',async(attempt,facts)=>{
      const result = object(await request(`?${params.toString()}`,credential,facts,attempt)), paging = object(result.paging,'search.paging');
      if (!Array.isArray(result.data) || result.data.length > 2 || !/^\d+$/.test(String(paging.total))) {
        throw new OrdersGatewayError('PET_ORDER_INVALID_RESPONSE',null,'search.data');
      }
      const total = Number(paging.total);
      if(!Number.isSafeInteger(total))throw new OrdersGatewayError('PET_ORDER_INVALID_RESPONSE',null,'search.paging');
      Object.assign(facts,{matches:result.data.length,total});
      if (total === 0 && result.data.length === 0) {facts.outcome='empty';return { kind: 'inconclusive_empty' as const,diagnosticAttemptId:attempt?.id };}
      if (total !== 1 || result.data.length !== 1) {facts.outcome='ambiguous';return { kind: 'ambiguous' as const,diagnosticAttemptId:attempt?.id };}
      const order=parseOrder(result.data[0],credential,expected);order.diagnosticAttemptId=attempt?.id;
      Object.assign(facts,{outcome:'parsed',verifiedOrderId:order.id},evidenceDiagnosticFacts(order),
        options.includeOrderSummary?inspectionDiagnosticFacts(order):{});
      return { kind: 'found' as const, order,diagnosticAttemptId:attempt?.id };
      });
    },
    async cancel(credential: FinancialCredential, expected: OrderExpectation, id: string, persistedKey: string,
      canSend?: () => Promise<boolean>) {
      validateReference(credential, expected);
      if (!ORDER_ID.test(id) || !UUID.test(persistedKey)) throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
      // Check immutable receiver/reference BEFORE a destructive call, not only in its response.
      const before = await get(credential,expected,id);
      if (before.status !== 'created' || !hasVerifiedUnpaidEvidence(before)) return before;
      if(canSend && !await canSend())throw new OrderCancelDeferred();
      return execute(credential,'cancel',async(attempt,facts)=>{
        const result=parseOrder(await request(`/${encodeURIComponent(id)}/cancel`,credential,facts,attempt,'POST',undefined,persistedKey,
          'orders',false,canSend),credential,expected,id);
        Object.assign(facts,{outcome:'parsed',verifiedOrderId:result.id},evidenceDiagnosticFacts(result));result.diagnosticAttemptId=attempt?.id;return result;
      });
    },
  };
}
export type OrdersGateway = Omit<ReturnType<typeof createOrdersGateway>,'readPaymentMethod'>;

/** Orders search has a maximum fixed interval of 30 days; admission itself is bounded by the hold. */
export function orderSearchRange(created:string,now=Date.now()){
  const begin=Date.parse(created)-600000,end=Math.min(now,begin+30*86400000);
  if(!Number.isFinite(begin)||!Number.isFinite(end)||begin>end)throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
  return {begin:new Date(begin).toISOString(),end:new Date(end).toISOString()};
}
