import type { Pool,RowDataPacket } from 'mysql2/promise';
import type { FinancialCredentialResolver } from './credentials';
import { financialScopeFilter,type FinancialOperationScope,resolvePetFinancialPolicy } from './financial.policy';
import { inspectLocalFinancialConfiguration } from './financial.configuration';
import { orderSearchRange,OrdersGatewayError,type OrdersGateway } from './orders.gateway';

export type InspectionStatus='disabled'|'not_admitted'|'unavailable'|'deferred'|'found'|'empty'|'ambiguous'|'failed';
export interface InspectionResult {status:InspectionStatus;diagnosticAttemptId?:string}
export function localFinancialQueryAuthorized(env:Readonly<Record<string,string|undefined>>):boolean{
  if(env.PET_FINANCIAL_LOCAL_QUERY_ENABLED!=='true'||env.PET_FINANCIAL_LOCAL_EXECUTION_ENABLED==='true')return false;
  try{return resolvePetFinancialPolicy(env).profile==='local_test'&&inspectLocalFinancialConfiguration(env).configurationReady;}
  catch{return false;}
}

/** No claims, association, expiry, money, review, queue updates or refresh. Only diagnostics can be appended. */
export function createOrderInspection(input:{db:Pick<Pool,'getConnection'>;scope:FinancialOperationScope;
  resolver:FinancialCredentialResolver;gateway:Pick<OrdersGateway,'get'|'search'>}){
  return async(localId:number,id:string):Promise<InspectionResult>=>{
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))throw new Error('PET_INSPECTION_ARGUMENT_INVALID');
    const connection=await input.db.getConnection();let row:RowDataPacket;
    try{
      await connection.query('SET TRANSACTION READ ONLY');await connection.beginTransaction();
      const filter=financialScopeFilter(input.scope);
      const [rows]=await connection.query<RowDataPacket[]>(`SELECT o.id,o.amount,o.external_reference,o.order_id,o.create_admitted_at,
        DATE_FORMAT(o.created_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS created,
        ((o.claim_id IS NULL OR o.claim_expires_at<=UTC_TIMESTAMP(3)) AND
          (o.next_reconcile_at IS NULL OR o.next_reconcile_at<=UTC_TIMESTAMP(3))) AS due
        FROM pet_booking_operations o WHERE o.id=? AND o.local_id=? AND o.deposit_required=1 AND ${filter.sql}`,[id,localId,...filter.values]);
      if(rows.length!==1)return {status:'unavailable'};
      row=rows[0];if(!row.create_admitted_at)return {status:'not_admitted'};
      if(row.due!==1)return {status:'deferred'};
      const [limited]=await connection.query<RowDataPacket[]>(`SELECT attempt_id FROM pet_financial_attempt_events
        WHERE local_id=? AND operation_id=? AND JSON_EXTRACT(facts,'$.retryAfterMs') IS NOT NULL
          AND TIMESTAMPADD(MICROSECOND,CAST(JSON_UNQUOTE(JSON_EXTRACT(facts,'$.retryAfterMs')) AS UNSIGNED)*1000,created_at)>UTC_TIMESTAMP(3)
        LIMIT 1`,[localId,id]);
      if(limited.length)return {status:'deferred'};
      if(!row.order_id){
        const [known]=await connection.query<RowDataPacket[]>(`SELECT JSON_UNQUOTE(JSON_EXTRACT(facts,'$.verifiedOrderId')) AS known_id
          FROM pet_financial_attempt_events WHERE local_id=? AND operation_id=? AND kind='create' AND phase='result'
            AND JSON_UNQUOTE(JSON_EXTRACT(facts,'$.outcome'))='parsed' AND JSON_EXTRACT(facts,'$.verifiedOrderId') IS NOT NULL LIMIT 2`,[localId,id]);
        if(known.length>1)return {status:'unavailable'};
        if(known.length===1){
          if(typeof known[0].known_id!=='string'||!/^ORD(?:TST)?[0-9A-Z]{26}$/.test(known[0].known_id))return {status:'unavailable'};
          row.order_id=known[0].known_id; // Local read snapshot only; never UPDATE the operation.
        }
      }
    }finally{try{await connection.rollback();}finally{connection.release();}}
    const credential=await input.resolver.resolveForInspection(localId,id);
    if(!credential.available)return {status:'unavailable'};
    const expected={externalReference:row.external_reference as string,amount:row.amount as string};
    try{
      if(row.order_id){const order=await input.gateway.get(credential.credential,expected,String(row.order_id),{includeOrderSummary:true});
        return {status:'found',diagnosticAttemptId:order.diagnosticAttemptId};}
      const range=orderSearchRange(String(row.created)),result=await input.gateway.search(credential.credential,expected,range.begin,range.end,
        {includeOrderSummary:true});
      return {status:result.kind==='found'?'found':result.kind==='ambiguous'?'ambiguous':'empty',diagnosticAttemptId:result.diagnosticAttemptId};
    }catch(error){return {status:'failed',diagnosticAttemptId:error instanceof OrdersGatewayError?error.diagnosticAttemptId:undefined};}
  };
}
