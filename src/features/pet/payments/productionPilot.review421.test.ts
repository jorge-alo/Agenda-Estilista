import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PoolConnection,RowDataPacket } from 'mysql2/promise';
import { pool } from '../../../config/db';
import type { ProductionPilotContract } from './financial.policy';
import { productionPilotQuotaAvailable } from './productionPilot.quota';

const id='0f5e184b-89d5-46a7-be12-a81d29732524',order='ORD01M998F2GTZRRTCE5WF7AVBQR0';
const requestId='1a2065d8-d12e-4d90-89aa-efa5e229aa3d';
const history={id,local_id:8,turno_id:421,cliente_original_id:15,environment:'production',deposit_required:1,
  currency:'ARS',amount:'100.00',application_id:'123',seller_id:'456',binding_id:1,external_reference:id,
  create_admitted_at:'2026-12-07 22:02:24',expires_at:'2026-12-07 22:17:24',credential_revision_used:1,cancel_idempotency_key:null,
  order_id:order,checkout_state:'rejected',checkout_url:null,payment_state:'none',accredited_amount:'0.00',refunded_amount:'0.00',
  financial_evidence:JSON.stringify({initialNavigation:'blocked'}),provider_status:'created',provider_status_detail:null,
  provider_updated_at:null,verified_at:null,paid_at:null,cancellation_reason:'expired',requires_review:1,review_reason:'REMOTE_UNCERTAIN',
  last_error_code:'PET_ORDER_NOT_FOUND',next_reconcile_at:'2026-12-11 12:05:00',claim_id:null,claim_action:null,claim_expires_at:null,
  last_attempt_at:'2026-12-11 12:00:00',reconcile_generation:1,version:2};
const neverSent={...history,id:'historical-420',turno_id:420,create_admitted_at:null,credential_revision_used:null,
  order_id:null,financial_evidence:null,provider_status:null,requires_review:0,review_reason:null,last_error_code:null};
const own={...history,id:'new-trial',turno_id:422};
const anchor={local_id:8,operation_id:id,kind:'get',phase:'headers',created_at:'2026-12-11 12:00:00',facts:{httpStatus:404,requestId}};
const pilotBase:ProductionPilotContract={localId:8,clienteId:15,bindingId:1,sellerId:'456',applicationId:'123',slug:'pelu2',
  amount:'100.00',startsAt:'2026-12-11T00:00:00.000Z',endsAt:'2026-12-17T00:00:00.000Z',operationLimit:10};

// MySQL evaluates the production predicates against statement-local fixtures; no tables or rows are changed.
type Fixture=Record<string,unknown>;
function projection(rows:Fixture[],args:unknown[]):string{
  return rows.map(row=>`SELECT ${Object.entries(row).map(([key,value])=>{
    args.push(key==='facts'?JSON.stringify(value):value);
    const expression=['financial_evidence','facts'].includes(key)?'CAST(? AS JSON)'
      :['amount','accredited_amount','refunded_amount'].includes(key)?'CAST(? AS DECIMAL(10,2))':'?';
    return `${expression} AS ${key}`;
  }).join(',')}`).join(' UNION ALL ');
}

test('421 exception: scoped single-trial quota against reviewed evidence and the retained 404',async()=>{
  const db=await pool.getConnection();
  try{
    const [pins]=await db.query<RowDataPacket[]>(`SELECT SHA2(CAST(JSON_ARRAY('created',NULL,NULL,NULL,
      CAST(? AS JSON),'rejected',NULL,'expired') AS CHAR),256) AS pin`,[history.financial_evidence]);
    const pilot={...pilotBase,review421EvidenceSha256:String(pins[0]?.pin)};
    type Options={rows?:Fixture[];events?:Fixture[];contract?:ProductionPilotContract;ownId?:string;localId?:number;clock?:string;slug?:string};
    async function available({rows=[history,neverSent],events=[anchor],contract=pilot,ownId,localId=8,
      clock='2026-12-11 12:01:00.000',slug='pelu2'}:Options={}){
      const reader={query:async(sql:string,values:unknown[])=>{
        const params:unknown[]=[];
        const operations=projection(rows,params);
        const turns=projection(rows.map(row=>({id:row.turno_id,local_id:row.local_id,estado:'cancelado'})),params);
        const locals=projection([{id:localId,slug,business_type:'PET_GROOMING'}],params);
        const journal=projection(events,params);
        return db.query(`WITH pet_booking_operations AS (${operations}),turnos AS (${turns}),locales AS (${locals}),
          pet_financial_attempt_events AS (${journal}) ${sql.replace(/UTC_TIMESTAMP\(3\)/g,'CAST(? AS DATETIME(3))')}`,
        [...params,...withClock(sql,values,clock)]);
      }} as Pick<PoolConnection,'query'>;
      return productionPilotQuotaAvailable(reader,localId,contract.operationLimit,ownId,contract);
    }
    assert.equal(await available(),true);
    const retry={...anchor,phase:'result',created_at:'2026-12-11 12:05:00',facts:{httpStatus:404,requestId:'another-404',outcome:'http_error'}};
    assert.equal(await available({rows:[{...history,next_reconcile_at:'2026-12-11 12:08:00',version:7,reconcile_generation:2,
      last_attempt_at:'2026-12-11 12:05:00'},neverSent],events:[anchor,retry]}),true);
    for(const patch of [{financial_evidence:JSON.stringify({reviewObservation:{}})},{verified_at:'2026-12-11 12:01:00'},
      {provider_status:'processing'},{accredited_amount:'1.00'},{payment_state:'processing'},
      {last_error_code:'PET_ORDER_TIMEOUT'},{claim_id:'claim'},{order_id:'ORD_OTHER'},{turno_id:999},{cliente_original_id:16},
      {application_id:'124'},{seller_id:'457'},{binding_id:2},{checkout_url:'https://fixture.invalid'}]){
      assert.equal(await available({rows:[{...history,...patch},neverSent]}),false,JSON.stringify(patch));
    }
    assert.equal(await available({events:[retry]}),false);
    for(const facts of [{httpStatus:200},{httpStatus:200,verifiedOrderId:order},{httpStatus:404,providerTransactions:{paymentCount:1}}]){
      assert.equal(await available({events:[anchor,{...retry,facts}]}),false);
    }
    assert.equal(await available({rows:[history,{...neverSent,requires_review:1}]}),false);
    assert.equal(await available({contract:{...pilot,operationLimit:2}}),false);
    assert.equal(await available({rows:[history,neverSent,own]}),false);
    assert.equal(await available({rows:[history,neverSent,own],ownId:own.id}),true);
    assert.equal(await available({rows:[history,neverSent,own],ownId:own.id,contract:{...pilot,operationLimit:2}}),false);
    for(const patch of [{review421EvidenceSha256:undefined},{review421EvidenceSha256:'0'.repeat(64)},
      {clienteId:16},{amount:'101.00'},{endsAt:'2026-12-11T12:01:00.000Z'}]){
      assert.equal(await available({contract:{...pilot,...patch}}),false);
    }
    assert.equal(await available({slug:'otro'}),false);
    assert.equal(await available({rows:[history,neverSent].map(row=>({...row,local_id:9})),localId:9,contract:{...pilot,localId:9}}),false);
    assert.equal(await available({clock:'2026-12-18 00:00:00.000',contract:{...pilot,endsAt:'2026-12-19T00:00:00.000Z'}}),false);
  }finally{db.release();await pool.end();}
});

function withClock(sql:string,values:unknown[],clock:string):unknown[]{
  let index=0;
  return [...sql.matchAll(/\?|UTC_TIMESTAMP\(3\)/g)].map(match=>match[0]==='?'?values[index++]:clock);
}
