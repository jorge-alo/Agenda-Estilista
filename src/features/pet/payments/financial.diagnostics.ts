import { randomUUID } from 'node:crypto';
import type { Pool,PoolConnection, ResultSetHeader,RowDataPacket } from 'mysql2/promise';
import type { FinancialCredential } from './credentials';
import { isPilotPaymentMethod,isPilotPaymentType,type PilotPaymentMethod } from './financial.policy';

export type AttemptKind='create'|'get'|'search'|'cancel';
export type AttemptPhase='headers'|'result'|'association'|'application';
export interface FinancialAttempt { id:string; record(phase:AttemptPhase,facts:Record<string,unknown>):Promise<void> }
export interface FinancialDiagnostics {
  start(credential:FinancialCredential,kind:AttemptKind,options?:{reader?:Pick<PoolConnection,'query'>;facts?:Record<string,unknown>}):Promise<FinancialAttempt>;
  association(credential:FinancialCredential,id:string,outcome:'associated'|'association_failed'):Promise<void>;
  application?(credential:FinancialCredential,id:string,outcome:'applied'|'stale'|'lost'|'application_failed'):Promise<void>;
}
const outcomes=new Set(['started','headers','parsed','empty','ambiguous','http_error','timeout','transport_error',
  'invalid_json','body_limit','parser_rejected','blocked','associated','association_failed','applied','stale','lost','application_failed']);
const fields=new Set(['body','id','integration_data','integration_data.application_id','user_id','external_reference','currency',
  'total_amount','total_paid_amount','type','status','status_detail','checkout_url','checkout_url.host','last_updated_date','transactions',
  'transactions.payments','transactions.refunds','transactions.chargebacks','search.data','search.paging','payload',
  'capture_mode','processing_mode','payment_methods.selected','payment_methods.limits','expiration_time','items','payer','config.online.retries','config.online.retries.allowed',
  'items.title','items.quantity','items.unit_price','config.online','config.payment_method',
  'config.online.success_url','config.online.failure_url','config.online.pending_url','config.payment_method.max_installments',
  'config.payment_method.not_allowed_types','config.payment_method.not_allowed_ids']);
const providerCodes=new Set(['invalid_credentials','forbidden','PA_UNAUTHORIZED_RESULT_FROM_POLICIES','empty_required_header',
  'invalid_idempotency_key_length','required_properties','unsupported_properties','property_value','property_type',
  'order_items_total_amount_mismatch','invalid_total_amount','json_syntax_error','minimum_properties','idempotency_validation_failed',
  'idempotency_key_already_used','unprocessable_entity','resource_locked','too_many_requests','usage_quota_exceeded',
  'internal_error','missing_required_params','invalid_parameter','not_found']);
const localCodes=new Set(['PET_ORDER_UNAVAILABLE','PET_ORDER_TIMEOUT','PET_ORDER_NOT_FOUND','PET_ORDER_CONFLICT',
  'PET_ORDER_INVALID_RESPONSE','PET_ORDER_IDENTITY_MISMATCH','PET_ORDER_INVALID_PAYLOAD','PET_ORDER_DIAGNOSTIC_UNAVAILABLE']);
const MAX_ERRORS=8,MAX_NODES=32,MAX_DEPTH=4;
const MAX_TRANSACTION_STATES=20;
type ValidationRule='enum'|'format'|'range'|'required'|'type';
export interface ProviderValidationError {
  code?:string;field?:string;index?:number;rule?:ValidationRule;source:'structured'|'message';
}
const rules=new Set<ValidationRule>(['enum','format','range','required','type']);
function record(value:unknown):Record<string,unknown>|null{
  return value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:null;
}
function validationError(value:unknown):ProviderValidationError|null{
  const row=record(value);if(!row||!['structured','message'].includes(String(row.source)))return null;
  const result:ProviderValidationError={source:row.source as ProviderValidationError['source']};
  if(typeof row.code==='string'&&providerCodes.has(row.code))result.code=row.code;
  if(typeof row.field==='string'&&fields.has(row.field)){
    result.field=row.field;
    if(typeof row.index==='number'&&Number.isSafeInteger(row.index)&&row.index>=0&&row.index<=99)result.index=row.index;
  }
  if(typeof row.rule==='string'&&rules.has(row.rule as ValidationRule))result.rule=row.rule as ValidationRule;
  return result.code||result.field?result:null;
}
function providerStatus(value:unknown):string|undefined{
  return typeof value==='string'&&value.length<=64&&/^[a-zA-Z0-9_.:-]+$/.test(value)?value:undefined;
}
function transactionStates(value:unknown):Record<string,string>[]|undefined{
  if(!Array.isArray(value))return undefined;
  return value.slice(0,MAX_TRANSACTION_STATES).map(item=>{
    const row=record(item)??{},state:Record<string,string>={};
    const status=providerStatus(row.status),detail=providerStatus(row.status_detail);
    if(status)state.status=status;if(detail)state.status_detail=detail;return state;
  });
}

const locationAliases:Readonly<Record<string,string>>={not_allowed_types:'config.payment_method.not_allowed_types',
  not_allowed_ids:'config.payment_method.not_allowed_ids',max_installments:'config.payment_method.max_installments',
  success_url:'config.online.success_url',failure_url:'config.online.failure_url',pending_url:'config.online.pending_url',
  title:'items.title',quantity:'items.quantity',unit_price:'items.unit_price'};
const arrayPaths=new Set(['items','config.payment_method.not_allowed_types','config.payment_method.not_allowed_ids',
  'transactions.payments','transactions.refunds','transactions.chargebacks']);
/** Only static request/response paths survive. No raw path, key or value is returned. */
function location(value:unknown):Pick<ProviderValidationError,'field'|'index'>|null{
  let text:string;
  if(Array.isArray(value)){
    if(value.length>16||!value.every(part=>(typeof part==='string'&&part.length<=256)||(typeof part==='number'&&Number.isSafeInteger(part))))return null;
    text=value.join('.');
  }else if(typeof value==='string'&&value.length<=256)text=value;
  else return null;
  if(text.length>256)return null;
  text=text.trim().toLowerCase().replace(/^["'`]|["'`]$/g,'').replace(/[.,:;]+$/,'');
  if(text.startsWith('#/'))text=text.slice(1);
  if(text.startsWith('/'))text=text.slice(1).split('/').map(part=>part.replace(/~1/g,'/').replace(/~0/g,'~')).join('.');
  text=text.replace(/^\$\.?/,'').replace(/\[([0-9]+)\]/g,'.$1').replace(/\[\]/g,'');
  text=text.replace(/^(?:request\.body\.|body\.|payload\.)/,'');
  const parts=text.split('.'),names:string[]=[];let index:number|undefined;
  for(const part of parts){
    if(/^(0|[1-9][0-9]?)$/.test(part)){
      const parent=names.join('.'),alias=Object.prototype.hasOwnProperty.call(locationAliases,parent)?locationAliases[parent]:parent;
      if(index!==undefined||!arrayPaths.has(alias))return null;
      index=Number(part);
    }else if(/^[a-z_][a-z0-9_]*$/.test(part))names.push(part);
    else return null;
  }
  const canonical=names.join('.'),field=fields.has(canonical)?canonical:
    Object.prototype.hasOwnProperty.call(locationAliases,canonical)?locationAliases[canonical]:undefined;
  return field?{field,...(index===undefined?{}:{index})}:null;
}
function validationRule(row:Record<string,unknown>,code:string|undefined):ValidationRule|undefined{
  const keyword=typeof row.keyword==='string'?row.keyword:row.rule;
  if(typeof keyword==='string'){
    if(rules.has(keyword as ValidationRule))return keyword as ValidationRule;
    if(['minimum','maximum','minLength','maxLength','minItems','maxItems'].includes(keyword))return 'range';
  }
  if(code==='property_type')return 'type';
  if(code==='required_properties'||code==='minimum_properties')return 'required';
  return undefined;
}

/** Strict allowlist, no arbitrary text/message/cause/body/header/URL is persisted. */
export function diagnosticFacts(input:Record<string,unknown>):Record<string,unknown>{
  const out:Record<string,unknown>={};
  if(typeof input.outcome==='string'&&outcomes.has(input.outcome))out.outcome=input.outcome;
  if(typeof input.field==='string'&&fields.has(input.field))out.field=input.field;
  if(typeof input.code==='string'&&localCodes.has(input.code))out.code=input.code;
  if(typeof input.providerErrorsPresent==='boolean')out.providerErrorsPresent=input.providerErrorsPresent;
  for(const key of ['verifiedOrderId','candidateOrderId'] as const){
    if(typeof input[key]==='string'&&/^ORD(?:TST)?[0-9A-Z]{26}$/.test(input[key]))out[key]=input[key];
  }
  for(const key of ['httpStatus','bodyBytes','elapsedMs','retryAfterMs','matches','total'] as const){
    const value=input[key];if(typeof value==='number'&&Number.isSafeInteger(value)&&value>=0&&value<=2147483647)out[key]=value;
  }
  for(const key of ['requestId','correlationId'] as const){
    const value=input[key];if(typeof value==='string'&&/^[a-f0-9-]{8,128}$/i.test(value))out[key]=value;
  }
  if(['application/json','text/html','text/plain','application/octet-stream','unknown'].includes(String(input.contentType)))out.contentType=input.contentType;
  if(Array.isArray(input.providerCodes))out.providerCodes=[...new Set(input.providerCodes.filter(code=>typeof code==='string'&&providerCodes.has(code)))].slice(0,8);
  if(Array.isArray(input.providerFields))out.providerFields=[...new Set(input.providerFields.filter(field=>typeof field==='string'&&fields.has(field)))].slice(0,8);
  if(input.providerDiagnosticVersion===2)out.providerDiagnosticVersion=2;
  for(const key of ['providerErrorCount','providerUnknownCodeCount','providerUnrecognizedPathCount'] as const){
    const value=input[key];if(typeof value==='number'&&Number.isSafeInteger(value)&&value>=0&&value<=MAX_NODES*8)out[key]=value;
  }
  if(typeof input.providerTruncated==='boolean')out.providerTruncated=input.providerTruncated;
  const evidencePresence=record(input.evidencePresence);
  if(evidencePresence){
    const presence:Record<string,boolean>={};
    for(const key of ['payments','refunds','chargebacks','totalPaidAmount']){
      if(typeof evidencePresence[key]==='boolean')presence[key]=evidencePresence[key];
    }
    out.evidencePresence=presence;
  }
  if(typeof input.paymentEvidenceComplete==='boolean')out.paymentEvidenceComplete=input.paymentEvidenceComplete;
  if(input.stage==='payment_method_selection'||input.stage==='payment_methods')out.stage=input.stage;
  if(typeof input.selectedMethodId==='string'&&/^[a-z0-9_]{1,64}$/.test(input.selectedMethodId))out.selectedMethodId=input.selectedMethodId;
  if(isPilotPaymentType(input.selectedMethodType))out.selectedMethodType=input.selectedMethodType;
  if(input.stage==='payment_methods'&&input.httpStatus===200&&input.outcome==='parsed'
    &&input.catalogueConclusion==='not_verified_absent'&&input.catalogueDecision==='experimental_absence_allowed'){
    out.catalogueConclusion=input.catalogueConclusion;out.catalogueDecision=input.catalogueDecision;
  }
  for(const key of ['methodActive','amountWithinLimits'])if(typeof input[key]==='boolean')out[key]=input[key];
  for(const key of ['initialNavigationCandidate','initialShapeKnown'])if(typeof input[key]==='boolean')out[key]=input[key];
  if(typeof input.processingMode==='string'&&['manual','automatic'].includes(input.processingMode))out.processingMode=input.processingMode;
  if(typeof input.captureMode==='string'&&['automatic','automatic_async','manual'].includes(input.captureMode))out.captureMode=input.captureMode;
  const providerOrder=record(input.providerOrder);
  if(providerOrder){
    const state:Record<string,string>={};
    const status=providerStatus(providerOrder.status),detail=providerStatus(providerOrder.status_detail);
    if(status)state.status=status;if(detail)state.status_detail=detail;
    if(Object.keys(state).length)out.providerOrder=state;
  }
  const providerTransactions=record(input.providerTransactions);
  if(providerTransactions){
    const payments=transactionStates(providerTransactions.payments)??[],refunds=transactionStates(providerTransactions.refunds)??[];
    const chargebacks=transactionStates(providerTransactions.chargebacks)??[];
    const count=(value:unknown,fallback:number)=>value===null?null:
      typeof value==='number'&&Number.isSafeInteger(value)&&value>=0&&value<=100?value:fallback;
    const paymentCount=count(providerTransactions.paymentCount,payments.length),refundCount=count(providerTransactions.refundCount,refunds.length);
    const chargebackCount=count(providerTransactions.chargebackCount,chargebacks.length);
    out.providerTransactions={paymentCount,payments,refundCount,refunds,chargebackCount,chargebacks,
      truncated:providerTransactions.truncated===true||(paymentCount!==null&&paymentCount>payments.length)
        ||(refundCount!==null&&refundCount>refunds.length)||(chargebackCount!==null&&chargebackCount>chargebacks.length)};
  }
  if(Array.isArray(input.providerValidationErrors))out.providerValidationErrors=input.providerValidationErrors.slice(0,MAX_ERRORS)
    .map(validationError).filter((error):error is ProviderValidationError=>error!==null);
  return out;
}
export function providerDiagnostic(body:unknown){
  const errors:ProviderValidationError[]=[],codes:string[]=[],seen=new WeakSet<object>(),keys=new Set<string>();
  let nodes=0,errorCount=0,unknownCodes=0,unknownPaths=0,truncated=false,present=false;
  function add(error:ProviderValidationError){
    const safe=validationError(error);if(!safe)return;
    const key=JSON.stringify(safe);if(keys.has(key))return;keys.add(key);
    if(errors.length<MAX_ERRORS)errors.push(safe);else truncated=true;
  }
  function walk(value:unknown,depth:number,inherited?:string,inheritedRule?:ValidationRule):number{
    if(!value||typeof value!=='object')return 0;
    if(depth>MAX_DEPTH||nodes>=MAX_NODES||seen.has(value)){truncated=true;return 0;}
    seen.add(value);nodes++;
    if(Array.isArray(value)){
      if(value.length>MAX_ERRORS)truncated=true;
      return value.slice(0,MAX_ERRORS).reduce((count,item)=>count+walk(item,depth,inherited,inheritedRule),0);
    }
    const row=value as Record<string,unknown>,rawCode=row.code??(typeof row.error==='object'?undefined:row.error);
    let code=inherited;
    if(rawCode!==undefined){
      present=true;errorCount++;
      if(typeof rawCode==='string'&&providerCodes.has(rawCode)){code=rawCode;codes.push(code);}else{code=undefined;unknownCodes++;}
    }
    const rule=validationRule(row,code)??(rawCode===undefined?inheritedRule:undefined),locations:Pick<ProviderValidationError,'field'|'index'>[]=[];
    const source=record(row.source);
    for(const raw of [row.field,row.path,row.property,row.propertyPath,row.instancePath,source?.pointer]){
      if(raw===undefined)continue;present=true;const normalized=location(raw);
      if(normalized)locations.push(normalized);else unknownPaths++;
    }
    let found=locations.length;
    for(const path of locations)add({...(code?{code}:{}),...path,...(rule?{rule}:{}),source:'structured'});
    if(!locations.length){
      for(const key of ['message','description','error_description']){
        const text=row[key];if(typeof text!=='string')continue;present=true;
        if(text.length>2048)truncated=true;
        // Hints remain explicitly different from a structured provider location.
        for(const token of text.slice(0,2048).match(/[a-z_$#/][a-z0-9_.$#[\]/~]*/gi)??[]){
          const path=location(token);if(path){found++;add({...(code?{code}:{}),...path,...(rule?{rule}:{}),source:'message'});}
        }
      }
    }
    for(const key of ['errors','cause','details','data','validation','error']){
      const child=row[key];if(child&&typeof child==='object'){present=true;found+=walk(child,depth+1,code,rule);}
    }
    if(code&&!found)add({code,...(rule?{rule}:{}),source:'structured'});
    return found;
  }
  walk(body,0);
  return diagnosticFacts({providerDiagnosticVersion:2,providerErrorsPresent:present,providerErrorCount:errorCount,
    providerUnknownCodeCount:unknownCodes,providerUnrecognizedPathCount:unknownPaths,providerTruncated:truncated,
    providerCodes:codes,providerFields:errors.map(error=>error.field),providerValidationErrors:errors});
}

/** Metadata-only selection pinned atomically with the booking, never credentials or financial evidence. */
export async function recordPilotPaymentMethod(reader:Pick<PoolConnection,'query'>,localId:number,operationId:string,method:PilotPaymentMethod):Promise<void>{
  if(!isPilotPaymentMethod(method))throw new Error('PET_FINANCIAL_DIAGNOSTIC_UNAVAILABLE');
  const [result]=await reader.query<ResultSetHeader>(`INSERT INTO pet_financial_attempt_events
    (attempt_id,phase,local_id,operation_id,kind,credential_revision,payload_hash,facts)
    SELECT ?,'started',o.local_id,o.id,'get',a.credential_revision,o.order_payload_hash,CAST(? AS JSON)
    FROM pet_booking_operations o JOIN mp_oauth_accounts a ON a.id=o.account_id AND a.application_id=o.application_id AND a.environment=o.environment
    WHERE o.id=? AND o.local_id=? AND o.deposit_required=1 AND o.environment='production' AND o.create_admitted_at IS NULL`,
  [randomUUID(),JSON.stringify(diagnosticFacts({outcome:'started',stage:'payment_method_selection',selectedMethodId:method.id,selectedMethodType:method.type})),operationId,localId]);
  if(result.affectedRows!==1)throw new Error('PET_FINANCIAL_DIAGNOSTIC_UNAVAILABLE');
}

export function createFinancialDiagnostics(db:Pick<Pool,'query'>):FinancialDiagnostics{
  async function append(credential:FinancialCredential,id:string,kind:AttemptKind,phase:string,facts:Record<string,unknown>,reader:Pick<Pool,'query'>=db){
    const [result]=await reader.query<ResultSetHeader>(`INSERT INTO pet_financial_attempt_events
      (attempt_id,phase,local_id,operation_id,kind,credential_revision,payload_hash,facts)
      SELECT ?,?,o.local_id,o.id,?,?,o.order_payload_hash,CAST(? AS JSON) FROM pet_booking_operations o
      WHERE o.id=? AND o.local_id=? AND o.deposit_required=1 AND o.account_id=? AND o.binding_id=?
        AND o.application_id=? AND o.environment=? AND o.seller_id=?`,
    [id,phase,kind,credential.credentialRevision,JSON.stringify(diagnosticFacts(facts)),credential.operationId,credential.localId,
      credential.accountId,credential.bindingId,credential.applicationId,credential.environment,credential.sellerId]);
    if(result.affectedRows!==1)throw new Error('PET_FINANCIAL_DIAGNOSTIC_UNAVAILABLE');
  }
  async function application(credential:FinancialCredential,id:string,outcome:'applied'|'stale'|'lost'|'application_failed'){
    const [rows]=await db.query<RowDataPacket[]>(`SELECT kind FROM pet_financial_attempt_events
      WHERE attempt_id=? AND phase='started' AND local_id=? AND operation_id=?`,[id,credential.localId,credential.operationId]);
    const kind=rows[0]?.kind;
    if(!['create','get','search','cancel'].includes(kind))throw new Error('PET_FINANCIAL_DIAGNOSTIC_UNAVAILABLE');
    await append(credential,id,kind as AttemptKind,'application',{outcome});
  }
  return {
    async start(credential,kind,options){
      const id=randomUUID();await append(credential,id,kind,'started',{...options?.facts,outcome:'started'},options?.reader??db);
      return {id,record:(phase,facts)=>append(credential,id,kind,phase,facts)};
    },
    async association(credential,id,outcome){await append(credential,id,'create','association',{outcome});},
    application,
  };
}
