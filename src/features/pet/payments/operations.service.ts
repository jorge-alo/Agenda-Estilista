import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { pool } from '../../../config/db';
import { OPERATION_UUID, REVIEW_CODES, receiptClock, utcMillis } from './receipt';
import { isPetRolloutLocal } from '../shared/rolloutScope';
import { resolvePetFinancialPolicy, financialScopeFilter, bookingHistoryFilter, historicalScopeIncludesLocal, isHistoricalRecoveryScope, type FinancialOperationScope, type HistoricalRecoveryScope } from './financial.policy';
import { preserveJournalRetryAfter, prioritizeReconcile, reconcileError } from './orders.schedule';
import type { PetCommercialAvailability } from '../shared/commercialAvailability';
import { ORDER_CONTRACT_COLUMNS, orderAuthorityGates, permitsOrderAuthority, type PersistedOrderContract } from './orders.authority';

export class PaymentOperationError extends Error {
  constructor(readonly status:number,readonly code:string,readonly current?:PaymentOperationDetail){super(code);}
}
export interface PaymentActor{localId:number;userId:number}
export interface PaymentContinuity { history:HistoricalRecoveryScope; executionScope?:HistoricalRecoveryScope }
interface Cursor{v:1;localId:number;review:'required'|'all';required:0|1;at:string;id:string}
type OperationView = 'activity' | 'history';
interface ViewCursor {v:2;localId:number;view:OperationView;rank:0|1;at:string;id:string}
export interface PaymentOperationDetail{
  operationId:string;version:number;reservation:{id:number;fecha:string;hora:string;estado:string;cancellationReason:string|null};
  clienteNombre:string;mascotaNombre:string|null;
  deposit:{amount:string;currency:'ARS';paymentStatus:string;accreditedAmount:string;refundedAmount:string;expiresAt:string|null;paidAt:string|null};
  holdExpired:boolean;canRequestReconciliation?:boolean;
  review:{required:boolean;code:string|null;openedAt:string|null;acknowledgedAt:string|null;resolvedAt:string|null};
  reconciliation:{lastCheckedAt:string|null;nextAttemptAt:string|null;status:'scheduled'|'running'|'blocked'|'idle';code:string|null;overdue:boolean};
  seller:{id:string;environment:string};orderId?:string|null;financialSummary?:Record<string,unknown>|null;
}
interface OperationRow extends RowDataPacket{
  id:string;version:number;turno_id:number;fecha:string;hora:string;estado:string;cancellation_reason:string|null;
  cliente_nombre:string;mascota_nombre:string|null;amount:string;payment_state:string;accredited_amount:string;refunded_amount:string;
  requires_review:number;review_reason:string|null;opened:string|null;acknowledged:string|null;resolved:string|null;
  verified:string|null;next:string|null;claim:string|null;reconcile_error:number;last_error_code:string|null;
  seller_id:string;environment:string;order_id:string|null;financial_evidence:unknown;sort_at:string;
  expires:string|null;paid:string|null;view_at:string;view_rank:0|1;
}
const SELECT_COLUMNS=`SELECT o.*,DATE_FORMAT(t.fecha,'%Y-%m-%d') AS fecha,TIME_FORMAT(t.hora,'%H:%i') AS hora,t.estado,
  t.cliente_nombre,m.nombre AS mascota_nombre,
  DATE_FORMAT(COALESCE(o.review_opened_at,o.created_at),'%Y-%m-%d %H:%i:%s.%f') AS sort_at,
  DATE_FORMAT(o.review_opened_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS opened,
  DATE_FORMAT(o.review_acknowledged_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS acknowledged,
  DATE_FORMAT(o.review_resolved_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS resolved,
  DATE_FORMAT(o.verified_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS verified,
  DATE_FORMAT(o.next_reconcile_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS next,
  DATE_FORMAT(o.claim_expires_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS claim,
  DATE_FORMAT(o.expires_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS expires,
  DATE_FORMAT(o.paid_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS paid,
  ${reconcileError('o.')} AS reconcile_error`;
const FROM=`FROM pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
  LEFT JOIN mascotas m ON m.id=t.mascota_id AND m.local_id=o.local_id
  WHERE o.local_id=? AND o.deposit_required=1`;
const SELECT=`${SELECT_COLUMNS} ${FROM}`;
const invalid=()=>new PaymentOperationError(400,'PET_PAYMENT_OPERATION_INVALID');
const notFound=()=>new PaymentOperationError(404,'PET_PAYMENT_OPERATION_NOT_FOUND');
function validId(value:unknown):value is number{return typeof value==='number'&&Number.isSafeInteger(value)&&value>0&&value<=2147483647;}
function id(value:unknown):string{if(typeof value!=='string'||!OPERATION_UUID.test(value))throw notFound();return value;}
function iso(value:string|null){return value===null?null:utcMillis(value);}
function validCursorTime(value:unknown):value is string{
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/.test(value)||value.slice(0,4)<'1000')return false;
  const iso=value.replace(' ','T'),time=Date.parse(`${iso}Z`);
  return Number.isFinite(time)&&new Date(time).toISOString().slice(0,23)===iso.slice(0,23);
}
function summary(value:unknown):Record<string,unknown>|null{
  if(typeof value==='string'){try{value=JSON.parse(value) as unknown;}catch{return null;}}
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const data=value as Record<string,unknown>,result:Record<string,unknown>={};
  if(typeof data.initialNavigation==='string'&&['awaiting_payer','blocked'].includes(data.initialNavigation))result.initialNavigation=data.initialNavigation;
  const latest=data.lastObservation&&typeof data.lastObservation==='object'&&!Array.isArray(data.lastObservation)
    ?data.lastObservation as Record<string,unknown>:data;
  if(latest===data&&(data.observedPaymentMethod==='account_money'||data.observedPaymentMethod==='other'
    ||data.observedPaymentMethod==='indeterminate'))result.observedPaymentMethod=data.observedPaymentMethod;
  const presence=latest.evidencePresence;
  if(presence&&typeof presence==='object'&&!Array.isArray(presence)){
    const safe:Record<string,boolean>={};
    for(const key of ['payments','refunds','chargebacks']){
      const entry=(presence as Record<string,unknown>)[key];if(typeof entry==='boolean')safe[key]=entry;
    }
    result.evidencePresence=safe;
  }
  const order=latest.order;
  if(order&&typeof order==='object'&&!Array.isArray(order)){
    const safe:Record<string,string>={};
    const allowed:Record<string,readonly string[]>={status:['created','processed','processing','action_required','failed','refunded',
      'canceled','cancelled','expired','rejected','charged_back','disputed'],
      status_detail:['created','accredited','partially_refunded','refunded','canceled','cancelled','expired','waiting_payment',
        'waiting_capture','pending_capture','pending_review_manual','in_process','rejected_by_issuer','high_risk','insufficient_amount'],
      processing_mode:['manual','automatic'],capture_mode:['manual','automatic','automatic_async']};
    for(const key of ['status','status_detail','processing_mode','capture_mode']){
      const entry=(order as Record<string,unknown>)[key];if(typeof entry==='string'&&allowed[key].includes(entry))safe[key]=entry;
    }
    result.providerOrder=safe;
    result.totalPaidAmountPresent=(order as Record<string,unknown>).total_paid_amount!=null;
  }
  const transactions=(source:Record<string,unknown>)=>{
    const view:Record<string,unknown>={};
    for(const name of ['payments','refunds','chargebacks']){
      const rows=source[name];if(!Array.isArray(rows))continue;
      view[name]=rows.slice(0,100).filter(row=>row&&typeof row==='object'&&!Array.isArray(row)).map(row=>{
        const clean:Record<string,string>={};
        for(const key of ['id','transaction_id','status','status_detail','amount','paid_amount','refunded_amount','currency']){
          const entry:unknown=(row as Record<string,unknown>)[key];
          const format=['amount','paid_amount','refunded_amount'].includes(key)
            ?/^(0|[1-9][0-9]{0,7})(\.[0-9]{1,2})?$/:/^[A-Za-z0-9_.:-]{1,64}$/;
          if(typeof entry==='string'&&format.test(entry))clean[key]=entry;
        }return clean;
      });
    }return view;
  };
  Object.assign(result,transactions(data));
  if(latest!==data)result.observedTransactions=transactions(latest);
  return result;
}
function dto(row:OperationRow,clock:string,detail=false):PaymentOperationDetail{
  const expiresAt=iso(row.expires),next=iso(row.next),claim=iso(row.claim),code=['PET_MP_CREDENTIAL_UNAVAILABLE','PET_ORDER_UNAVAILABLE','PET_ORDER_TIMEOUT',
    'PET_ORDER_NOT_FOUND','PET_ORDER_CONFLICT','PET_ORDER_IDENTITY_MISMATCH','PET_ORDER_INVALID_RESPONSE','PET_ORDER_AMBIGUOUS',
    'PET_ORDER_INVALID_PAYLOAD','PET_PAYMENT_FINANCIAL_MISMATCH','PET_INTEGRATION_UNAVAILABLE'].includes(row.last_error_code??'')?row.last_error_code:null;
  const blocked=code==='PET_MP_CREDENTIAL_UNAVAILABLE';
  const status=claim&&claim>clock?'running':blocked?'blocked':next?'scheduled':'idle';
  return {operationId:row.id,version:row.version,reservation:{id:row.turno_id,fecha:row.fecha,hora:row.hora,estado:row.estado,cancellationReason:row.cancellation_reason},
    clienteNombre:row.cliente_nombre,mascotaNombre:row.mascota_nombre,
    deposit:{amount:row.amount,currency:'ARS',paymentStatus:row.payment_state,accreditedAmount:row.accredited_amount,
      refundedAmount:row.refunded_amount,expiresAt,paidAt:iso(row.paid)},
    holdExpired:row.estado==='pendiente_pago'&&expiresAt!==null&&expiresAt<=clock,
    review:{required:row.requires_review===1,code:REVIEW_CODES.find(value=>value===row.review_reason)??(row.requires_review?'UNKNOWN_PROVIDER_STATE':null),
      openedAt:iso(row.opened),acknowledgedAt:iso(row.acknowledged),resolvedAt:iso(row.resolved)},
    reconciliation:{lastCheckedAt:iso(row.verified),nextAttemptAt:next,status,code,
      overdue:status==='scheduled'&&next!==null&&Date.parse(clock)-Date.parse(next)>30000},
    seller:{id:row.seller_id,environment:row.environment},...(detail?{orderId:row.order_id,financialSummary:summary(row.financial_evidence)}:{})};
}
async function authorized<T>(actor:PaymentActor,write:boolean,fn:(connection:PoolConnection,hasHistory:boolean)=>Promise<T>,
  history?:HistoricalRecoveryScope,access?:PetCommercialAvailability,allowEmpty=false):Promise<T>{
  if(!validId(actor.localId)||!validId(actor.userId))throw new PaymentOperationError(401,'UNAUTHORIZED');
  const connection=await pool.getConnection();
  try{
    await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');await connection.beginTransaction();
    const [local]=await connection.query<(RowDataPacket & {id:number;slug:string;business_type:string;activo:number})[]>(
      `SELECT id,slug,business_type,activo FROM locales WHERE id=? AND business_type='PET_GROOMING' ${write?'FOR UPDATE':'FOR SHARE'}`,[actor.localId]);
    if(local.length!==1)throw notFound();
    if(access&&!access.allows(local[0]))throw new PaymentOperationError(403,'PET_COMMERCIAL_UNAVAILABLE');
    const hasHistory=history?historicalScopeIncludesLocal(history,actor.localId):isPetRolloutLocal(local[0]);
    if(!hasHistory&&!(access&&allowEmpty))throw notFound();
    const [user]=await connection.query<RowDataPacket[]>("SELECT id FROM usuarios WHERE id=? AND local_id=? AND rol='admin' AND activo=1 FOR SHARE",[actor.userId,actor.localId]);
    if(local.length!==1||user.length!==1)throw new PaymentOperationError(403,'FORBIDDEN');
    const value=await fn(connection,hasHistory);await connection.commit();return value;
  }catch(error){try{await connection.rollback();}catch{/* HTTP errors sanitized */}throw error;}
  finally{connection.release();}
}
async function locked(connection:PoolConnection,localId:number,operationId:string,history?:HistoricalRecoveryScope){
  const reference=bookingHistoryFilter(history,''),filter=bookingHistoryFilter(history);
  const [refs]=await connection.query<RowDataPacket[]>(`SELECT turno_id FROM pet_booking_operations WHERE id=? AND local_id=? AND deposit_required=1${history?` AND ${reference.sql}`:''}`,[operationId,localId,...reference.values]);
  if(refs.length!==1)throw notFound();
  await connection.query('SELECT id FROM turnos WHERE id=? AND local_id=? FOR UPDATE',[refs[0].turno_id,localId]);
  const [rows]=await connection.query<OperationRow[]>(`${SELECT} AND o.id=?${history?` AND ${filter.sql}`:''} FOR UPDATE`,[localId,operationId,...filter.values]);
  if(rows.length!==1)throw notFound();return rows[0];
}
function reconciliationScope(actor:PaymentActor,continuity?:PaymentContinuity):FinancialOperationScope|undefined{
  if(continuity){
    const {history,executionScope}=continuity;
    if(isHistoricalRecoveryScope(executionScope)&&executionScope.applicationId===history.applicationId
      &&executionScope.environment===history.environment&&executionScope.recoveryLocalId===history.recoveryLocalId)return executionScope;
  }else try{
    const policy=resolvePetFinancialPolicy(process.env);
    if(policy.profile==='production_pilot'&&policy.executionEnabled&&policy.scope.local?.localId===actor.localId)return policy.scope;
  }catch{ /* Missing/invalid configuration never permits queue work. */ }
}
export async function getPaymentOperation(actor:PaymentActor,value:unknown,continuity?:PaymentContinuity,access?:PetCommercialAvailability){
  const history=continuity?.history;
  const operationId=id(value);return authorized(actor,false,async connection=>{
    const filter=bookingHistoryFilter(history);
    const [rows]=await connection.query<OperationRow[]>(`${SELECT} AND o.id=?${history?` AND ${filter.sql}`:''}`,[actor.localId,operationId,...filter.values]);
    if(rows.length!==1)throw notFound();
    const scope=reconciliationScope(actor,continuity);
    let canRequestReconciliation=false;
    if(scope){
      const execution=financialScopeFilter(scope,'');
      const [eligible]=await connection.query<(RowDataPacket & PersistedOrderContract)[]>(`SELECT 1${orderAuthorityGates(scope)?`,${ORDER_CONTRACT_COLUMNS}`:''} FROM pet_booking_operations WHERE id=? AND local_id=?
        AND deposit_required=1 AND ${execution.sql}`,[operationId,actor.localId,...execution.values]);
      canRequestReconciliation=eligible.length===1&&permitsOrderAuthority(scope,eligible[0]);
    }
    return {...dto(rows[0],await receiptClock(connection),true),canRequestReconciliation};
  },history,access);
}

// A live hold is a reservation fact, independent of the financial result.
const LIVE_HOLD=`t.estado='pendiente_pago' AND t.estilista_id IS NULL AND t.mascota_id IS NOT NULL
  AND t.pet_deposit_expires_at=o.expires_at AND o.cancellation_reason IS NULL AND o.expires_at>?`;

async function listView(connection:PoolConnection,localId:number,view:OperationView,limit:number,
  cursor:ViewCursor|null,clock:string,history?:HistoricalRecoveryScope){
  const scope=bookingHistoryFilter(history);
  const activity=view==='activity';
  const rank=activity?"CASE WHEN o.payment_state='paid' THEN 1 ELSE 0 END":'0';
  const at=activity?"CASE WHEN o.payment_state='paid' THEN o.paid_at ELSE o.expires_at END":'o.created_at';
  const filter=activity?` AND o.requires_review=0 AND ((o.payment_state IN ('none','pending','processing') AND ${LIVE_HOLD})
    OR (o.payment_state='paid' AND o.paid_at BETWEEN TIMESTAMPADD(DAY,-7,CAST(? AS DATETIME(3))) AND ?))`:'';
  const dbClock=clock.replace('T',' ').slice(0,-1);
  const values:unknown[]=[localId,...scope.values,...(activity?[dbClock,dbClock,dbClock]:[])];
  // Keyset follows the full sort tuple, including the different date direction per rank.
  const timeOrder=activity&&cursor?.rank===0?'>':'<';
  const after=cursor?`WHERE view_rank>? OR (view_rank=? AND (view_at ${timeOrder}? OR (view_at=? AND id<?)))`:'';
  if(cursor)values.push(cursor.rank,cursor.rank,cursor.at,cursor.at,cursor.id);
  const [rows]=await connection.query<OperationRow[]>(`SELECT * FROM (
    ${SELECT_COLUMNS},${rank} AS view_rank,DATE_FORMAT(${at},'%Y-%m-%d %H:%i:%s.%f') AS view_at
    ${FROM}${history?` AND ${scope.sql}`:''}${filter}
    ) AS operations ${after}
    ORDER BY view_rank, ${activity?'CASE WHEN view_rank=0 THEN view_at END ASC, ':''}view_at DESC,id DESC LIMIT ?`,[...values,limit+1]);
  return rows;
}

export async function listPaymentOperations(actor:PaymentActor,query:Record<string,unknown>,history?:HistoricalRecoveryScope,access?:PetCommercialAvailability){
  if(Object.keys(query).some(key=>!['review','limit','cursor','view'].includes(key)))throw invalid();
  const view=query.view;
  if(view!==undefined&&((view!=='activity'&&view!=='history')||query.review!==undefined))throw invalid();
  const review=query.review??'required',limit=query.limit===undefined?25:typeof query.limit==='string'&&/^[1-9]\d{0,2}$/.test(query.limit)?Number(query.limit):NaN;
  if(typeof review!=='string'||!['required','all'].includes(review)||!Number.isInteger(limit)||limit<1||limit>100)throw invalid();
  let cursor:Cursor|null=null,viewCursor:ViewCursor|null=null;
  if(query.cursor!==undefined){
    try{
      if(typeof query.cursor!=='string'||query.cursor.length>1024||!/^[A-Za-z0-9_-]+$/.test(query.cursor))throw invalid();
      const decoded:unknown=JSON.parse(Buffer.from(query.cursor,'base64url').toString('utf8'));
      if(!decoded||typeof decoded!=='object'||Array.isArray(decoded))throw invalid();
      const row=decoded as Record<string,unknown>;
      if(row.localId!==actor.localId||!validCursorTime(row.at)||typeof row.id!=='string'||!OPERATION_UUID.test(row.id))throw invalid();
      if(view){
        if(row.v!==2||row.view!==view||'review'in row||'required'in row||(row.rank!==0&&(view!=='activity'||row.rank!==1)))throw invalid();
        viewCursor=row as unknown as ViewCursor;
      }else{
        if(row.v!==1||row.review!==review||'view'in row||(row.required!==0&&row.required!==1))throw invalid();
        cursor=row as unknown as Cursor;
      }
    }catch{throw invalid();}
  }
  return authorized(actor,false,async (connection,hasHistory)=>{
    if(!hasHistory)return {items:[],reviewCount:0,nextCursor:null};
    const scope=bookingHistoryFilter(history),countScope=bookingHistoryFilter(history,'');
    const clock=await receiptClock(connection);
    const values:unknown[]=[actor.localId,...scope.values];let filter=history?` AND ${scope.sql}`:'';
    if(review==='required')filter+=' AND o.requires_review=1';
    if(cursor){filter+=` AND (o.requires_review<? OR (o.requires_review=? AND
      (COALESCE(o.review_opened_at,o.created_at)>? OR (COALESCE(o.review_opened_at,o.created_at)=? AND o.id>?))))`;
      values.push(cursor.required,cursor.required,cursor.at,cursor.at,cursor.id);}
    values.push(limit+1);
    const rows=view?await listView(connection,actor.localId,view,limit,viewCursor,clock,history):
      (await connection.query<OperationRow[]>(`${SELECT}${filter}
        ORDER BY o.requires_review DESC,COALESCE(o.review_opened_at,o.created_at),o.id LIMIT ?`,values))[0];
    const [count]=await connection.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM pet_booking_operations WHERE local_id=? AND deposit_required=1 AND requires_review=1${history?` AND ${countScope.sql}`:''}`,[actor.localId,...countScope.values]);
    const more=rows.length>limit,items=rows.slice(0,limit),last=items[items.length-1];
    return {items:items.map(row=>dto(row,clock)),reviewCount:Number(count[0].total),nextCursor:more&&last?
      Buffer.from(JSON.stringify(view?{v:2,localId:actor.localId,view,rank:last.view_rank,at:last.view_at,id:last.id}:
        {v:1,localId:actor.localId,review,required:last.requires_review,at:last.sort_at,id:last.id})).toString('base64url'):null};
  },history,access,true);
}
export async function acknowledgePaymentOperation(actor:PaymentActor,value:unknown,body:unknown,history?:HistoricalRecoveryScope,access?:PetCommercialAvailability){
  const operationId=id(value);
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||!('expectedVersion'in body)
    ||typeof body.expectedVersion!=='number'||!Number.isSafeInteger(body.expectedVersion)||body.expectedVersion<1)throw invalid();
  return authorized(actor,true,async connection=>{
    const row=await locked(connection,actor.localId,operationId,history),clock=await receiptClock(connection);
    if(row.version!==body.expectedVersion)throw new PaymentOperationError(409,'PET_OPERATION_VERSION_CONFLICT',dto(row,clock,true));
    if(row.requires_review===1&&row.acknowledged===null){
      await connection.query(`UPDATE pet_booking_operations SET review_acknowledged_at=UTC_TIMESTAMP(3),review_actor_user_id=?,
        updated_at=UTC_TIMESTAMP(3),version=version+1 WHERE id=? AND local_id=? AND version=?`,[actor.userId,operationId,actor.localId,body.expectedVersion]);
    }
    return dto(await locked(connection,actor.localId,operationId,history),await receiptClock(connection),true);
  },history,access);
}
export async function requestPaymentReconciliation(actor:PaymentActor,value:unknown,body:unknown,continuity?:PaymentContinuity){
  const operationId=id(value);
  const history=continuity?.history;
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==0)throw invalid();
  return authorized(actor,true,async connection=>{
    const executionScope=reconciliationScope(actor,continuity);
    const shared=Boolean(history?.authorityGates);
    // With multilocal history, verify ownership before disclosing whether execution is paused.
    const scopedRow=shared?await locked(connection,actor.localId,operationId,history):undefined;
    if(!executionScope)throw new PaymentOperationError(409,'PET_INTEGRATION_UNAVAILABLE');
    const initial=scopedRow??await locked(connection,actor.localId,operationId,history);
    const filter=financialScopeFilter(executionScope,'');
    const [eligible]=await connection.query<(RowDataPacket & PersistedOrderContract)[]>(`SELECT create_admitted_at${orderAuthorityGates(executionScope)?`,${ORDER_CONTRACT_COLUMNS}`:''} FROM pet_booking_operations WHERE id=? AND local_id=?
      AND deposit_required=1 AND ${filter.sql} FOR SHARE`,[operationId,actor.localId,...filter.values]);
    if(eligible.length!==1||!permitsOrderAuthority(executionScope,eligible[0]))throw notFound();
    const journalWait=eligible[0].create_admitted_at!==null
      &&await preserveJournalRetryAfter(connection,actor.localId,operationId,initial.claim!==null);
    const row=journalWait?await locked(connection,actor.localId,operationId,history):initial,clock=await receiptClock(connection);
    const next=iso(row.next),claim=iso(row.claim),live=claim!==null&&claim>clock;
    const backoff=row.reconcile_error===1&&next!==null&&next>clock,pending=next!==null&&next<=clock;
    if(!live&&!backoff&&!pending)await connection.query(`UPDATE pet_booking_operations SET next_reconcile_at=${prioritizeReconcile},
      reconcile_generation=reconcile_generation+1,updated_at=UTC_TIMESTAMP(3),version=version+1 WHERE id=? AND local_id=?`,[operationId,actor.localId]);
    return {detail:dto(await locked(connection,actor.localId,operationId,history),await receiptClock(connection),true),
       retryAfter:Math.max(2,...[live?claim:null,backoff?next:null].flatMap(date=>date?
         [Math.ceil((Date.parse(date)-Date.parse(clock))/1000)]:[]))};
  },history);
}
