import assert from 'node:assert/strict';
import { before,test } from 'node:test';
import { createHash,randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';
import { FinancialCredential,createFinancialCredentialResolver } from './credentials';
import { createFinancialDiagnostics,diagnosticFacts } from './financial.diagnostics';
import { createOrdersGateway,orderSearchRange,OrdersGatewayError } from './orders.gateway';
import { createPetOrderDispatcher } from './orders.dispatch';
import { createPetOrderReconciler } from './orders.reconcile';
import { createPetFinancialRuntime } from './financial.runtime';
import { CredentialCipher } from '../../mercadopago/oauth/credentialCipher';
import { createMpOAuthStore } from '../../mercadopago/oauth/oauth.store';
import { fixture,operation,response,state,harness,pool,q,cipher,type Fixture,type Operation } from './financial.test-support';

before(async()=>{
  const [host]=await q<RowDataPacket[]>('SELECT @@hostname AS host');
  // Setup file pins pool to the isolated container; no migration is allowed under the usual harness.
  assert.ok(process.env.PET_FINANCIAL_DIAGNOSTIC_ISOLATED_HOST);
  assert.equal(host.host,process.env.PET_FINANCIAL_DIAGNOSTIC_ISOLATED_HOST);
  const [tables]=await pool.query<RowDataPacket[]>("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='pet_financial_attempt_events'");
  assert.equal(tables.length,0,'Migration validation requires a fresh isolated schema');
  const sql=readFileSync(resolve('migrations/20261129_001_pet_financial_diagnostics.sql'),'utf8');
  for(const statement of sql.split(';').map(part=>part.trim()).filter(Boolean))await pool.query(statement);
});
harness();
function credential(f:Fixture,op:Operation,purpose:'creation'|'reconciliation'='creation'){
  return new FinancialCredential(f.localId,op.id,purpose,f.ctx.applicationId,f.ctx.environment,f.accountId,f.bindingId,f.grant.sellerId,1,
    '2099-01-01T00:00:00Z','FIXTURE_PRIVATE_ACCESS');
}
function expected(op:Operation){return {externalReference:op.id,amount:'1.00',payload:op.payload,payloadHash:createHash('sha256').update(op.payload).digest()};}
async function events(f:Fixture,op:Operation){return q<RowDataPacket[]>('SELECT attempt_id,phase,kind,facts FROM pet_financial_attempt_events WHERE local_id=? AND operation_id=? ORDER BY created_at,phase',[f.localId,op.id]);}
function facts(row:RowDataPacket){return (typeof row.facts==='string'?JSON.parse(row.facts):row.facts) as Record<string,unknown>;}

test('diagnostics schema: tenant FK/CHECKs/immutable events/unique creation and fixture CASCADE',async()=>{
  const f=await fixture(),op=await operation(f),other=await fixture(),diag=createFinancialDiagnostics(pool),c=credential(f,op);
  const attempt=await diag.start(c,'create');await attempt.record('result',{outcome:'http_error',httpStatus:400});
  await assert.rejects(()=>diag.start(c,'create'));
  await assert.rejects(()=>pool.query("UPDATE pet_financial_attempt_events SET facts=JSON_OBJECT() WHERE local_id=? AND operation_id=?",[f.localId,op.id]),/PET_FINANCIAL_DIAGNOSTICS_IMMUTABLE/);
  await assert.rejects(()=>pool.query('DELETE FROM pet_financial_attempt_events WHERE local_id=? AND operation_id=?',[f.localId,op.id]),/PET_FINANCIAL_DIAGNOSTICS_IMMUTABLE/);
  for(const [localId,phase] of [[other.localId,'started'],[f.localId,'invalid']] as const){
    await assert.rejects(()=>pool.query(`INSERT INTO pet_financial_attempt_events(attempt_id,phase,local_id,operation_id,kind,credential_revision,facts)
      VALUES (UUID(),?,?,?,'get',1,JSON_OBJECT())`,[phase,localId,op.id]));
  }
  await pool.query('DELETE FROM pet_booking_operations WHERE id=? AND local_id=?',[op.id,f.localId]);
  assert.equal((await events(f,op)).length,0);
});

test('diagnostics: allowlists never persist messages, tokens, arbitrary codes/fields, headers or private URLs',()=>{
  const safe=diagnosticFacts({outcome:'http_error',httpStatus:400,providerCodes:['unsupported_properties','PRIVATE_TOKEN'],providerFields:['currency','payer.email'],
    field:'checkout_url.host',message:'PRIVATE_TOKEN',body:{access_token:'PRIVATE_TOKEN'},authorization:'Bearer PRIVATE_TOKEN',url:'https://private.invalid',requestId:'Bearer PRIVATE_TOKEN'});
  assert.deepEqual(safe,{outcome:'http_error',field:'checkout_url.host',httpStatus:400,providerCodes:['unsupported_properties'],providerFields:['currency']});
});

test('diagnostics: original create HTTP 400 survives later search 404 and search 200 empty as separate facts',async()=>{
  const f=await fixture(),op=await operation(f),diag=createFinancialDiagnostics(pool);let calls=0;
  const gateway=createOrdersGateway(async()=>{
    calls++;if(calls===1)return Response.json({errors:[{code:'unsupported_properties',message:'Unsupported currency PRIVATE_TOKEN',value:'PRIVATE_TOKEN'}],client_token:'PRIVATE_TOKEN'},
      {status:400,headers:{'x-request-id':'a98ee3fe-ce3b-4262-a8e2-f903ab5a6dbd'}});
    if(calls===2)return new Response('PRIVATE_HTML',{status:404});return Response.json({data:[],paging:{total:'0'}});
  },5000,undefined,diag);
  await assert.rejects(()=>gateway.create(credential(f,op),expected(op),op.key));
  const range=orderSearchRange(new Date().toISOString());
  await assert.rejects(()=>gateway.search(credential(f,op,'reconciliation'),expected(op),range.begin,range.end));
  assert.equal((await gateway.search(credential(f,op,'reconciliation'),expected(op),range.begin,range.end)).kind,'inconclusive_empty');
  const rows=await events(f,op),results=rows.filter(row=>row.phase==='result');
  assert.equal(results.length,3);
  const initial=facts(results.find(row=>row.kind==='create')!);
  assert.equal(initial.httpStatus,400);assert.deepEqual(initial.providerCodes,['unsupported_properties']);assert.deepEqual(initial.providerFields,['currency']);
  assert.ok(results.some(row=>row.kind==='search'&&facts(row).httpStatus===404));
  assert.ok(results.some(row=>row.kind==='search'&&facts(row).httpStatus===200&&facts(row).outcome==='empty'));
  assert.ok(!JSON.stringify(rows).includes('PRIVATE'));assert.ok(!JSON.stringify(rows).includes('FIXTURE_PRIVATE_ACCESS'));
});

test('diagnostics: response parser records structural field without exposing the offending value or weakening identity/money',async()=>{
  for(const [patch,field] of [[{user_id:'999'},'user_id'],[{integration_data:undefined},'integration_data'],
    [{currency:'BRL'},'currency'],[{total_amount:'2.00'},'total_amount'],[{total_amount:'PRIVATE_INVALID_AMOUNT'},'total_amount'],
    [{checkout_url:'https://private.invalid/?secret=PRIVATE'},'checkout_url.host']] as const){
    const f=await fixture(),op=await operation(f),before=await state(f,op);
    const candidate=`ORDTST${'1'.repeat(26)}`;
    const gateway=createOrdersGateway(async()=>Response.json(response(f,op,{id:candidate,...patch})),5000,undefined,createFinancialDiagnostics(pool));
    await assert.rejects(()=>gateway.create(credential(f,op),expected(op),op.key),e=>e instanceof OrdersGatewayError&&e.field===field
      &&(!('total_amount'in patch)||patch.total_amount!=='PRIVATE_INVALID_AMOUNT'||e.code==='PET_ORDER_INVALID_PAYLOAD'));
    const result=(await events(f,op)).find(row=>row.phase==='result')!;
    assert.equal(facts(result).field,field);assert.equal(facts(result).outcome,'parser_rejected');
    assert.equal(facts(result).candidateOrderId,candidate);assert.equal(facts(result).verifiedOrderId,undefined);
    assert.ok(!JSON.stringify(result).includes('private.invalid'));assert.deepEqual(await state(f,op),before);
  }
});

test('diagnostics: timeout/body limit/invalid JSON preserve headers and distinguish transport phases',async()=>{
  for(const [transport,outcome] of [
    [async()=>new Promise<Response>(()=>undefined),'timeout'],
    [async()=>new Response(new ReadableStream({start(){}})),'timeout'],
    [async()=>new Response(' '.repeat(65537)),'body_limit'],
    [async()=>new Response('PRIVATE_NOT_JSON'),'invalid_json'],
  ] as const){
    const f=await fixture(),op=await operation(f),gateway=createOrdersGateway(transport,15,undefined,createFinancialDiagnostics(pool));
    await assert.rejects(()=>gateway.create(credential(f,op),expected(op),op.key));
    const result=(await events(f,op)).find(row=>row.phase==='result')!;assert.equal(facts(result).outcome,outcome);
    assert.ok(!JSON.stringify(result).includes('PRIVATE_NOT_JSON'));
  }
});

test('diagnostics: missing durable start prevents HTTP; failure recording result cannot authorize a second create',async()=>{
  const f=await fixture(),op=await operation(f);let calls=0;
  const failing={start:async()=>{throw new Error('PRIVATE_DB');},association:async()=>undefined};
  const blocked=createOrdersGateway(async()=>{calls++;return Response.json(response(f,op));},5000,undefined,failing);
  await assert.rejects(()=>blocked.create(credential(f,op),expected(op),op.key),e=>e instanceof OrdersGatewayError&&e.code==='PET_ORDER_DIAGNOSTIC_UNAVAILABLE');
  assert.equal(calls,0);
  const diag=createFinancialDiagnostics(pool),partial={...diag,start:async(c:FinancialCredential,kind:'create'|'get'|'search'|'cancel')=>{
    const attempt=await diag.start(c,kind);return {...attempt,record:async()=>{throw new Error('PRIVATE_DB');}};
  }};
  const gateway=createOrdersGateway(async()=>{calls++;return Response.json(response(f,op));},5000,undefined,partial);
  await gateway.create(credential(f,op),expected(op),op.key);
  await assert.rejects(()=>gateway.create(credential(f,op),expected(op),op.key));assert.equal(calls,1);
  assert.deepEqual((await events(f,op)).map(row=>row.phase),['started']);
});

test('diagnostics: valid creation response is preserved independently of association rollback',async()=>{
  const f=await fixture(),op=await operation(f),diag=createFinancialDiagnostics(pool);
  const db={query:pool.query.bind(pool),getConnection:async()=>{
    const conn=await pool.getConnection();return new Proxy(conn,{get(target,property){
      if(property==='query')return async(sql:string,args?:unknown[])=>{if(sql.includes('SET order_id=COALESCE'))throw new Error('FIXTURE_ASSOCIATION_FAILURE');return target.query(sql,args);};
      const value:unknown=Reflect.get(target,property);return typeof value==='function'?value.bind(target):value;
    }});
  }};
  const resolver=createFinancialCredentialResolver(pool,cipher,f.config,{exchangeAuthorizationCode:async()=>{throw new Error('NO_AUTH');}},()=>true);
  const knownId=`ORDTST${'0'.repeat(26)}`;
  const gateway=createOrdersGateway(async()=>Response.json(response(f,op,{id:knownId})),5000,undefined,diag);
  const result=await createPetOrderDispatcher(db,resolver,gateway,()=>true,diag).dispatchCreation(f.localId,op.id);
  assert.equal(result.status,'uncertain');const row=await state(f,op);assert.equal(row.order_id,null);assert.ok(row.create_admitted_at);
  const rows=await events(f,op);assert.ok(rows.some(row=>row.phase==='result'&&facts(row).outcome==='parsed'));
  assert.ok(rows.some(row=>row.phase==='result'&&facts(row).verifiedOrderId===knownId));
  assert.ok(rows.some(row=>row.phase==='association'&&facts(row).outcome==='association_failed'));
});

test('Orders contract: offset/limit and maximum fixed 30-day window; canonical payload is not changed by observation',async()=>{
  const f=await fixture(),op=await operation(f),before=await state(f,op),range=orderSearchRange('2020-01-01T00:00:00Z');
  assert.equal(Date.parse(range.end)-Date.parse(range.begin),30*86400000);
  let calls=0;const gateway=createOrdersGateway(async url=>{calls++;const parsed=new URL(String(url));
    assert.equal(parsed.searchParams.get('offset'),'0');assert.equal(parsed.searchParams.get('limit'),'2');
    assert.equal(parsed.searchParams.has('page'),false);assert.equal(parsed.searchParams.has('page_size'),false);
    return Response.json({data:[],paging:{total:'0',offset:'0',limit:'2'}});
  },5000,undefined,createFinancialDiagnostics(pool));
  await gateway.search(credential(f,op,'reconciliation'),expected(op),range.begin,range.end);
  await assert.rejects(()=>gateway.search(credential(f,op),expected(op),'2020-01-01T00:00:00Z','2020-02-01T00:00:00Z'));
  assert.equal(calls,1);assert.deepEqual(await state(f,op),before);
});

test('diagnostics: parsed reconciliation response and application failure remain distinct durable phases',async()=>{
  const f=await fixture(),op=await operation(f),diag=createFinancialDiagnostics(pool);
  await q("UPDATE pet_booking_operations SET create_admitted_at=created_at,order_id=?,checkout_state='uncertain',next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?",[`ORD_${op.id}`,op.id,f.localId]);
  const db={query:pool.query.bind(pool),getConnection:async()=>{
    const conn=await pool.getConnection();return new Proxy(conn,{get(target,property){
      if(property==='query')return async(sql:string,args?:unknown[])=>{
        if(sql.includes('verified_at=UTC_TIMESTAMP(3)'))throw new Error('FIXTURE_APPLICATION_FAILED');return target.query(sql,args);
      };
      const value:unknown=Reflect.get(target,property);return typeof value==='function'?value.bind(target):value;
    }});
  }};
  const resolver=createFinancialCredentialResolver(pool,cipher,f.config,{exchangeAuthorizationCode:async()=>{throw new Error('NO_AUTH');}});
  const gateway=createOrdersGateway(async()=>Response.json(response(f,op)),5000,undefined,diag);
  const reconciler=createPetOrderReconciler({db,resolver,gateway,diagnostics:diag,dispatcher:{dispatchCreation:async()=>{throw new Error('NO_CREATE');}}});
  assert.equal((await reconciler.runOperation(f.localId,op.id)).status,'processed');
  const rows=await events(f,op);assert.ok(rows.some(row=>row.phase==='result'&&facts(row).outcome==='parsed'));
  assert.ok(rows.some(row=>row.phase==='application'&&facts(row).outcome==='application_failed'));
  assert.equal((await state(f,op)).verified_at,null);
});

async function queryFixture(){
  const f=await fixture(),key=randomBytes(32),newCipher=new CredentialCipher('v1',new Map([['v1',key]])),store=createMpOAuthStore(pool,newCipher);
  const ctx={...f.ctx,environment:'production' as const},binding=await store.saveVerifiedGrant(ctx,{...f.grant,expectedRevision:0});
  const current:Fixture={...f,ctx,accountId:binding.accountId,bindingId:binding.id,config:{...f.config,environment:'production'}};
  const op=await operation(current);
  await q("UPDATE pet_booking_operations SET create_admitted_at=created_at,checkout_state='uncertain' WHERE id=? AND local_id=?",[op.id,f.localId]);
  const env={NODE_ENV:'test',MP_DEPOSITS_LOCAL_SANDBOX:'true',DB_HOST:'127.0.0.1',DB_PORT:'3307',DB_NAME:'agenda_db',
    MP_DEPOSITS_CLIENT_ID:ctx.applicationId,MP_DEPOSITS_CLIENT_SECRET:'fixture-only',MP_DEPOSITS_ENVIRONMENT:'production',
    MP_DEPOSITS_REDIRECT_URI:'https://callback.test/api/mercadopago/oauth/callback',FRONTEND_URL:'https://localhost:5173',CORS_ORIGINS:'https://localhost:5173',
    MP_CREDENTIALS_ACTIVE_KEY_ID:'v1',MP_CREDENTIALS_ENCRYPTION_KEY_V1:key.toString('base64'),PET_FINANCIAL_PROFILE:'local_test',
    PET_FINANCIAL_LOCAL_ID:String(f.localId),PET_FINANCIAL_LOCAL_BINDING_ID:String(binding.id),PET_FINANCIAL_LOCAL_SELLER_ID:f.grant.sellerId,
    PET_BOOKING_MODE:'required',PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'false',PET_FINANCIAL_RECONCILIATION_ENABLED:'false',PET_FINANCIAL_LOCAL_QUERY_ENABLED:'true'};
  return {f:current,op,env};
}

test('query-only recovery: cancelled/admitted operation stays byte-for-byte unchanged; only GET search and diagnostic appends',async()=>{
  const {f,op,env}=await queryFixture();
  await q("UPDATE turnos SET estado='cancelado' WHERE id=? AND local_id=?",[op.turnoId,f.localId]);
  const before=await state(f,op);let calls=0;
  const runtime=createPetFinancialRuntime({db:pool,env,fetchImpl:async(url,init)=>{
    calls++;assert.equal(init?.method,'GET');assert.ok(String(url).includes('offset=0'));return Response.json({data:[response(f,op)],paging:{total:'1'}});
  }})!;
  const result=await runtime.inspectLocalOperation(op.id);assert.equal(result.status,'found');assert.ok(result.diagnosticAttemptId);
  assert.deepEqual(await state(f,op),before);assert.equal(calls,1);assert.equal((await events(f,op)).filter(row=>row.phase==='result').length,1);
  assert.deepEqual(await runtime.dispatcher.dispatchCreation(f.localId,op.id),{status:'disabled'});
});

test('query-only recovery: missing authorization/not admitted/out-of-scope never creates, cancels or discovers a queue',async()=>{
  const {f,op,env}=await queryFixture(),foreign=await fixture(),foreignOp=await operation(foreign);let calls=0;
  const transport:typeof fetch=async()=>{calls++;throw new Error('NO_HTTP');};
  const off=createPetFinancialRuntime({db:pool,env:{...env,PET_FINANCIAL_LOCAL_QUERY_ENABLED:'false'},fetchImpl:transport})!;
  assert.deepEqual(await off.inspectLocalOperation(op.id),{status:'disabled'});
  const runtime=createPetFinancialRuntime({db:pool,env,fetchImpl:transport})!;
  assert.equal((await runtime.inspectLocalOperation(foreignOp.id)).status,'unavailable');
  await q("UPDATE pet_booking_operations SET create_admitted_at=NULL,checkout_state='prepared' WHERE id=? AND local_id=?",[op.id,f.localId]);
  assert.equal((await runtime.inspectLocalOperation(op.id)).status,'not_admitted');assert.equal(calls,0);
});

test('query-only recovery: expired credential never refreshes, alters OAuth or writes the operation',async()=>{
  const {f,op,env}=await queryFixture();
  await q(`UPDATE mp_oauth_accounts SET created_at=TIMESTAMPADD(HOUR,-2,UTC_TIMESTAMP(3)),credential_updated_at=TIMESTAMPADD(HOUR,-1,UTC_TIMESTAMP(3)),
    expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE id=?`,[f.accountId]);
  const before=await state(f,op);let calls=0;
  const runtime=createPetFinancialRuntime({db:pool,env,fetchImpl:async()=>{calls++;throw new Error('NO_REFRESH_OR_HTTP');}})!;
  assert.equal((await runtime.inspectLocalOperation(op.id)).status,'unavailable');assert.equal(calls,0);assert.deepEqual(await state(f,op),before);
});

test('query-only recovery: honors response Retry-After without changing operation backoff or stealing claims',async()=>{
  const {f,op,env}=await queryFixture();let calls=0;
  const runtime=createPetFinancialRuntime({db:pool,env,fetchImpl:async()=>{calls++;return Response.json({error:'too_many_requests'},{status:429,headers:{'Retry-After':'120'}});}})!;
  const before=await state(f,op);assert.equal((await runtime.inspectLocalOperation(op.id)).status,'failed');
  assert.equal((await runtime.inspectLocalOperation(op.id)).status,'deferred');assert.equal(calls,1);assert.deepEqual(await state(f,op),before);
});

test('query-only recovery: verified journal ID survives failed association; candidate-only hints are never trusted',async()=>{
  const {f,op,env}=await queryFixture(),known=`ORDTST${'2'.repeat(26)}`,diag=createFinancialDiagnostics(pool);
  const attempt=await diag.start(credential(f,op),'create');
  await attempt.record('result',{outcome:'parsed',verifiedOrderId:known,candidateOrderId:known});
  const before=await state(f,op);let calls=0;
  const runtime=createPetFinancialRuntime({db:pool,env,fetchImpl:async(url,init)=>{
    calls++;assert.equal(init?.method,'GET');assert.equal(String(url),`https://api.mercadopago.com/v1/orders/${known}`);
    return Response.json(response(f,op,{id:known}));
  }})!;
  assert.equal((await runtime.inspectLocalOperation(op.id)).status,'found');assert.equal(calls,1);assert.deepEqual(await state(f,op),before);
  const second=await operation(f);await q("UPDATE pet_booking_operations SET create_admitted_at=created_at,checkout_state='uncertain' WHERE id=? AND local_id=?",[second.id,f.localId]);
  const unverified=await diag.start(credential(f,second),'create');await unverified.record('result',{outcome:'parser_rejected',candidateOrderId:known});
  const guarded=createPetFinancialRuntime({db:pool,env,fetchImpl:async url=>{
    assert.ok(String(url).includes('?external_reference='));return Response.json({data:[],paging:{total:'0'}});
  }})!;
  assert.equal((await guarded.inspectLocalOperation(second.id)).status,'empty');
});
