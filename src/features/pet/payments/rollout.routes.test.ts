import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { after, before, beforeEach, test, type TestContext } from 'node:test';
import express, { type Request, type Response } from 'express';
import type { Server } from 'node:http';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import jwt from 'jsonwebtoken';
import { authMiddleware } from '../../../middlewares/auth.middleware';
import { requirePetBusiness } from '../../../middlewares/requirePetBusiness';
import { createMpOAuthRouter } from '../../mercadopago/oauth/oauth.routes';
import { createRuntimeMpOAuthController } from '../../mercadopago/oauth/oauth.controller';
import publicBookingRouter from '../publicBooking/publicBooking.routes';
import operationsRouter from './operations.routes';
import { createPetOrderWebhookHandler, petOrderWebhookRuntimeFromEnvironment } from './webhook.routes';
import { createPetOrderWebhookQueue } from './webhook.service';
import { createPetFinancialRuntime } from './financial.runtime';
import { createFinancialCredentialResolver, FinancialCredential } from './credentials';
import { createPetOrderReconciler } from './orders.reconcile';
import type { OrdersGateway, OrderSnapshot } from './orders.gateway';
import type { FinancialOperationScope } from './financial.policy';
import * as financialPolicy from './financial.policy';
import { selectPrivateRolloutFixture } from '../shared/rolloutScope.test-support';
import { hashOpaqueSecret } from '../session/opaqueSecret';
import { fixture, harness, operation, pool, q, state, cipher, type Fixture, type Operation } from './financial.test-support';
import { waitForLock } from '../publicBooking/publicBooking.turnos.test-support';

const localFetch=globalThis.fetch,JWT_KEY='STAGE3_HTTP_FIXTURE_ONLY';
harness();let server:Server,base='';
beforeEach(t=>{
  assert.ok('mock' in t);
  t.mock.property(process,'env',{...process.env,NODE_ENV:'test',JWT_SECRET:JWT_KEY,
    PET_FINANCIAL_PROFILE:'disabled',PET_BOOKING_MODE:'pilot_compatible',PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'false',
    PET_FINANCIAL_LOCAL_QUERY_ENABLED:'false',PET_FINANCIAL_RECONCILIATION_ENABLED:'false',PET_FINANCIAL_PILOT_CREATION_ENABLED:'false'});
  delete process.env.PET_FINANCIAL_PILOT_LOCAL_ID;
});
before(async()=>{
  const app=express();app.use(express.json());
  app.use('/oauth',createMpOAuthRouter(createRuntimeMpOAuthController()));
  app.use('/api/pet/public',publicBookingRouter);
  app.use('/api/pet/admin',authMiddleware,requirePetBusiness,operationsRouter);
  await new Promise<void>(resolve=>{server=app.listen(0,'127.0.0.1',()=>resolve());});
  const address=server.address();assert.ok(address&&typeof address!=='string');base=`http://127.0.0.1:${address.port}`;
});
after(async()=>{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));});
function token(f:Fixture){return jwt.sign({localId:f.localId,userId:f.ctx.userId,rol:'admin'},JWT_KEY,{expiresIn:'1m'});}
async function call(path:string,auth:string,method='GET',body?:object){
  const url=new URL(path,base);assert.equal(url.hostname,'127.0.0.1');
  const response=await localFetch(url,{method,headers:{Authorization:`Bearer ${auth}`,...(body?{'Content-Type':'application/json'}:{})},
    ...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(15000)});
  return {status:response.status,body:await response.json() as Record<string,unknown>,cache:response.headers.get('Cache-Control')};
}
async function session(f:Fixture){
  const secret=randomBytes(32).toString('base64url');
  await q(`INSERT INTO pet_client_sessions(local_id,cliente_id,token_hash,created_at,expires_at)
    VALUES (?,?,?,UTC_TIMESTAMP(3),TIMESTAMPADD(HOUR,1,UTC_TIMESTAMP(3)))`,[f.localId,f.clienteId,hashOpaqueSecret(secret)]);
  return secret;
}
function selected(t:TestContext,f:Fixture){selectPrivateRolloutFixture(t,f.localId);return {...process.env,PET_FINANCIAL_PILOT_LOCAL_ID:String(f.localId)};}
function scope(f:Fixture):FinancialOperationScope{return {applicationId:f.ctx.applicationId,environment:f.ctx.environment,
  local:{localId:f.localId,bindingId:f.bindingId,sellerId:f.grant.sellerId},
  // Only a private SQL fixture's slug parameter is substituted; no real pelu2 is renamed.
  pilot:{clienteId:f.clienteId,slug:f.slug as 'pelu2',amount:'1.00'}};}
async function admit(f:Fixture,op:Operation){await q(`UPDATE pet_booking_operations SET create_admitted_at=created_at,order_id=?,
  checkout_state='ready',next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,[`ORD_${op.id}`,op.id,f.localId]);}
async function signed(runtime:Parameters<typeof createPetOrderWebhookHandler>[0],id:string){
  const ts=String(Math.floor(Date.now()/1000)),rid='STAGE3_FIXTURE_REQUEST',secret='STAGE3_FIXTURE_SECRET';
  const signature=`ts=${ts},v1=${createHmac('sha256',secret).update(`id:${id.toLowerCase()};request-id:${rid};ts:${ts};`).digest('hex')}`;
  let status=0;
  const req={get:(name:string)=>name==='x-signature'?signature:rid,query:{'data.id':id},body:{type:'order',data:{id}}} as unknown as Request;
  const res={status(value:number){status=value;return this;},json(){return this;},send(){return this;}} as unknown as Response;
  await createPetOrderWebhookHandler({...runtime,secret})(req,res);return status;
}

test('stage3 routes: OAuth admin endpoints deny other PET/BEAUTY before runtime initialization, even with forged body/query tenant',async t=>{
  const f=await fixture(),other=await fixture(),beauty=await fixture();selected(t,f);
  await q("UPDATE locales SET business_type='BEAUTY' WHERE id=?",[beauty.localId]);
  for(const outsider of [other,beauty]){
    const before=await q<RowDataPacket[]>('SELECT credential_revision,credential_state FROM mp_oauth_accounts WHERE id=?',[outsider.accountId]);
    for(const [path,method,body] of [['status','GET',undefined],['start','POST',{}],['confirm','POST',{attemptId:1}],
      ['refresh','POST',{}],['binding','DELETE',{}]] as const){
      const denied=await call(`/oauth/${path}?local_id=${f.localId}`,token(outsider),method,body);
      assert.equal(denied.status,403);assert.equal(denied.cache,'no-store');
    }
    assert.equal((await call('/oauth/start',token(outsider),'POST',{localId:f.localId})).status,403);
    assert.deepEqual(await q<RowDataPacket[]>('SELECT credential_revision,credential_state FROM mp_oauth_accounts WHERE id=?',[outsider.accountId]),before);
    const [row]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM mp_oauth_attempts WHERE local_id=?',[outsider.localId]);
    assert.equal(Number(row.n),0);
  }
});

test('stage3 routes: foreign payment resources and own foreign receipt return 404 without any ledger mutation',async t=>{
  const f=await fixture(),other=await fixture(),op=await operation(other);selected(t,f);
  const auth=token(other),ownSession=await session(other),before=await state(other,op);
  for(const [path,method,body] of [['','GET',undefined],[`/${op.id}`,'GET',undefined],
    [`/${op.id}/acknowledge`,'POST',{expectedVersion:before.version}],[`/${op.id}/reconcile`,'POST',{}]] as const){
    const result=await call(`/api/pet/admin/payments/operations${path}`,auth,method,body);
    assert.equal(result.status,404);assert.equal(result.cache,'no-store');
  }
  assert.equal((await call(`/api/pet/public/${other.slug}/reservas/${op.id}`,ownSession)).status,404);
  assert.deepEqual(await state(other,op),before);
});

test('stage3 routes: selected reads/ack work with money OFF; reconciliation cannot change queue/generation even on invalid policy',async t=>{
  const f=await fixture(),op=await operation(f);selected(t,f);
  await q("UPDATE pet_booking_operations SET requires_review=1,review_reason='PAYMENT_LATE',review_opened_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?",[op.id,f.localId]);
  const auth=token(f),path=`/api/pet/admin/payments/operations/${op.id}`;
  assert.equal((await call(path,auth)).status,200);
  assert.equal((await call(`/api/pet/public/${f.slug}/reservas/${op.id}`,await session(f))).status,200);
  const before=await state(f,op);assert.equal((await call(`${path}/acknowledge`,auth,'POST',{expectedVersion:before.version})).status,200);
  const acknowledged=await state(f,op);assert.equal(acknowledged.requires_review,1);assert.ok(acknowledged.review_acknowledged_at);
  for(const profile of ['disabled','unknown']){
    process.env.PET_FINANCIAL_PROFILE=profile;
    const response=await call(`${path}/reconcile`,auth,'POST',{});
    assert.equal(response.status,409);assert.equal(response.body.error,'PET_INTEGRATION_UNAVAILABLE');
    assert.deepEqual(await state(f,op),acknowledged);
  }
});

test('stage3 routes: even authorized reconciliation only queues admitted original cohort, never another customer or a prepared draft',async t=>{
  const f=await fixture(),own=await operation(f),draft=await operation(f);
  const client=await q<import('mysql2/promise').ResultSetHeader>("INSERT INTO clientes(local_id,nombre,telefono) VALUES (?,'Private','1123452001')",[f.localId]);
  const other=await operation({...f,clienteId:client.insertId});await admit(f,own);await admit(f,other);selected(t,f);
  t.mock.method(financialPolicy,'resolvePetFinancialPolicy',()=>({profile:'production_pilot',executionEnabled:true,scope:scope(f)}));
  for(const op of [other,draft]){
    const before=await state(f,op),result=await call(`/api/pet/admin/payments/operations/${op.id}/reconcile`,token(f),'POST',{});
    assert.equal(result.status,404);assert.deepEqual(await state(f,op),before);
  }
  assert.equal((await call(`/api/pet/admin/payments/operations/${own.id}/reconcile`,token(f),'POST',{})).status,202);
});

function pilotManifest(){return { NODE_ENV:'production',PET_FINANCIAL_PROFILE:'production_pilot',PET_BOOKING_MODE:'pilot_compatible',
  PET_FINANCIAL_PILOT_LOCAL_ID:'7',PET_FINANCIAL_PILOT_CLIENT_ID:'8',PET_FINANCIAL_PILOT_BINDING_ID:'9',
  PET_FINANCIAL_PILOT_SELLER_ID:'321',PET_FINANCIAL_PILOT_AMOUNT:'1.00',PET_FINANCIAL_PILOT_STARTS_AT:'2000-01-01T00:00:00.000Z',
  PET_FINANCIAL_PILOT_ENDS_AT:'2001-01-01T00:00:00.000Z',MP_DEPOSITS_CLIENT_ID:'123',MP_DEPOSITS_ENVIRONMENT:'production',
  MP_DEPOSITS_WEBHOOK_SECRET:'fixture-secret',PET_FINANCIAL_PILOT_CREATION_ENABLED:'false',PET_FINANCIAL_RECONCILIATION_ENABLED:'false'};}

test('stage3 composition: complete credentials/secret do not enable webhook/queue under disabled or generic/invalid policy',async()=>{
  const forbidden=()=>{throw new Error('UNEXPECTED_DB_OR_HTTP');},queue={enqueue:forbidden};
  const manifest=pilotManifest();
  for(const patch of [{},{PET_FINANCIAL_PROFILE:'disabled'},{PET_FINANCIAL_PROFILE:'reconciliation',PET_FINANCIAL_RECONCILIATION_ENABLED:'true'},
    {PET_FINANCIAL_PILOT_LOCAL_ID:'07',PET_FINANCIAL_RECONCILIATION_ENABLED:'true'}]){
    assert.equal(petOrderWebhookRuntimeFromEnvironment({...manifest,...patch},queue),null);
  }
  // Future opt-in is tested as a PURE value; no process flag, scheduler, DB or transport is enabled.
  const enabled=petOrderWebhookRuntimeFromEnvironment({...manifest,PET_FINANCIAL_RECONCILIATION_ENABLED:'true'},queue);
  assert.ok(enabled?.scope?.pilot);assert.equal(enabled.scope.local?.localId,7);
  assert.equal(await signed({...enabled,scope:undefined},'ORD_FIXTURE'),503);
  const db={query:forbidden,getConnection:forbidden} as unknown as Pool;
  assert.equal(createPetFinancialRuntime({db,env:{...manifest,PET_FINANCIAL_PROFILE:'disabled'},fetchImpl:forbidden}),null);
  assert.throws(()=>createPetFinancialRuntime({db,env:{...manifest,PET_FINANCIAL_PROFILE:'reconciliation',PET_FINANCIAL_RECONCILIATION_ENABLED:'true'}}));
  const stopped=createPetFinancialRuntime({db,env:manifest,fetchImpl:forbidden});assert.ok(stopped);
  assert.deepEqual(await stopped.reconciler.runCycle(),{locals:0,processed:0,deferred:0,failures:0,nextLocalId:0});
});

test('stage3 queue: missing or incomplete scope is not an authorization and causes no SQL',async()=>{
  const forbidden=()=>{throw new Error('UNEXPECTED_SQL');},db={query:forbidden,getConnection:forbidden} as unknown as Pool;
  const queue=createPetOrderWebhookQueue(db,{PET_FINANCIAL_PILOT_LOCAL_ID:'7'});
  for(const scope of [undefined,{applicationId:'123',environment:'test' as const},
    {applicationId:'123',environment:'test' as const,local:{localId:7,bindingId:8,sellerId:'321'}}]){
    assert.equal(await queue.enqueue('123','test','ORD_FIXTURE',scope),false);
  }
});

test('stage3 queue: signed webhook requires original customer/amount/admission/tenant; no foreign versions or claims change',async t=>{
  const f=await fixture(),other=await fixture(f.ctx.applicationId,'7712346'),own=await operation(f),foreign=await operation(other),prepared=await operation(f);
  const client=await q<import('mysql2/promise').ResultSetHeader>("INSERT INTO clientes(local_id,nombre,telefono) VALUES (?,'Private','1123452001')",[f.localId]);
  const wrongClient=await operation({...f,clienteId:client.insertId}),wrongAmount=await operation(f);
  for(const [owner,op] of [[f,own],[other,foreign],[f,wrongClient],[f,wrongAmount]] as const)await admit(owner,op);
  await q("UPDATE pet_booking_operations SET amount='2.00' WHERE id=? AND local_id=?",[wrongAmount.id,f.localId]);
  const env=selected(t,f),queue=createPetOrderWebhookQueue(pool,env),scopeValue=scope(f);
  env.PET_FINANCIAL_PILOT_LOCAL_ID=String(other.localId); // Construction snapshot cannot be widened.
  for(const [owner,op] of [[other,foreign],[f,wrongClient],[f,wrongAmount],[f,prepared]] as const){
    const before=await state(owner,op);
    assert.equal(await signed({applicationId:f.ctx.applicationId,environment:f.ctx.environment,secret:null,queue,scope:scopeValue},`ORD_${op.id}`),200);
    assert.deepEqual(await state(owner,op),before);
  }
  const before=await state(f,own);
  assert.equal(await signed({applicationId:f.ctx.applicationId,environment:f.ctx.environment,secret:null,queue,scope:scopeValue},`ORD_${own.id}`),200);
  const after=await state(f,own);assert.equal(after.reconcile_generation,before.reconcile_generation+1);
  assert.equal(after.payment_state,before.payment_state);assert.equal(after.claim_id,before.claim_id);
});

test('stage3 queue race: identity is rechecked under local X after discovery; newly excluded local is not written',async t=>{
  const f=await fixture(),op=await operation(f);await admit(f,op);
  const env=selected(t,f),queue=createPetOrderWebhookQueue(pool,env),before=await state(f,op),blocker=await pool.getConnection();
  let pending:Promise<boolean>|undefined;
  try{
    await blocker.beginTransaction();const [[owner]]=await blocker.query<(RowDataPacket&{id:number})[]>('SELECT CONNECTION_ID() AS id');
    await blocker.query('SELECT id FROM locales WHERE id=? FOR UPDATE',[f.localId]);
    pending=queue.enqueue(f.ctx.applicationId,f.ctx.environment,`ORD_${op.id}`,scope(f));
    await waitForLock(owner.id,null,'locales');await blocker.query("UPDATE locales SET business_type='BEAUTY' WHERE id=?",[f.localId]);
    await blocker.commit();assert.equal(await pending,false);assert.deepEqual(await state(f,op),before);
  }finally{await blocker.rollback();blocker.release();if(pending)await pending;}
});

test('stage3 credentials: original receiver shared with another local is blocked before token read/refresh or journal admission',async t=>{
  const f=await fixture(),op=await operation(f),other=await fixture(f.ctx.applicationId,f.grant.sellerId),env=selected(t,f);
  const before=await state(f,op);let calls=0;
  const resolver=createFinancialCredentialResolver(pool,cipher,f.config,{exchangeAuthorizationCode:async()=>{calls++;throw new Error();},
    refreshCredentials:async()=>{calls++;throw new Error();}},()=>false,async()=>true,env);
  assert.deepEqual(await resolver.resolveForReconciliation(f.localId,op.id),{available:false,code:'PET_MP_CREDENTIAL_UNAVAILABLE'});
  assert.equal(calls,0);assert.deepEqual(await state(f,op),before);
  const [journal]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM mp_oauth_operations WHERE local_id IN (?,?)',[f.localId,other.localId]);
  assert.equal(Number(journal.n),0);
});

test('stage3 reconciler: only admitted scoped work can claim/apply; changed identity and foreign direct runs do not write',async t=>{
  const f=await fixture(),other=await fixture(f.ctx.applicationId,'7712346'),op=await operation(f),foreign=await operation(other);
  await admit(f,op);await admit(other,foreign);const before=await state(other,foreign),env=selected(t,f);let calls=0;
  const resolver={resolveForCreation:async()=>{throw new Error('CREATE_FORBIDDEN');},resolveForInspection:async()=>{throw new Error('INSPECT_FORBIDDEN');},
    resolveForReconciliation:async()=>({available:true as const,credential:new FinancialCredential(f.localId,op.id,'reconciliation',f.ctx.applicationId,
      f.ctx.environment,f.accountId,f.bindingId,f.grant.sellerId,1,'2099-01-01T00:00:00.000Z','FIXTURE_ONLY')})};
  const response:OrderSnapshot={id:`ORD_${op.id}`,sellerId:f.grant.sellerId,applicationId:f.ctx.applicationId,externalReference:op.id,
    amount:'1.00',currency:'ARS',status:'created',statusDetail:'created',checkoutUrl:null,updatedAt:null,
    totalPaidAmount:'0.00',evidencePresence:{payments:true,refunds:true,chargebacks:true},transactions:{payments:[],refunds:[],chargebacks:[]}};
  const gateway={get:async()=>{calls++;return response;},create:async()=>{throw new Error('CREATE_FORBIDDEN');}} as unknown as OrdersGateway;
  const worker=createPetOrderReconciler({db:pool,resolver,gateway,scope:scope(f),rolloutEnv:env,dispatcher:{dispatchCreation:async()=>{throw new Error('CREATE_FORBIDDEN');}}});
  assert.deepEqual(await worker.runOperation(other.localId,foreign.id),{status:'deferred'});
  assert.equal((await worker.runCycle()).processed,1);assert.equal(calls,1);assert.deepEqual(await state(other,foreign),before);
  await q("UPDATE locales SET business_type='BEAUTY' WHERE id=?",[f.localId]);const own=await state(f,op);
  assert.equal((await worker.runCycle()).locals,0);assert.deepEqual(await worker.runOperation(f.localId,op.id),{status:'deferred'});
  assert.deepEqual(await state(f,op),own);assert.equal(calls,1);
});
