import assert from 'node:assert/strict';
import { randomBytes,randomUUID } from 'node:crypto';
import { test,type TestContext } from 'node:test';
import type { Pool,PoolConnection,ResultSetHeader,RowDataPacket } from 'mysql2/promise';
import { CredentialCipher } from '../../mercadopago/oauth/credentialCipher';
import { createMpOAuthStore } from '../../mercadopago/oauth/oauth.store';
import { selectPrivateRolloutFixture } from '../shared/rolloutScope.test-support';
import { fixture,harness,pool,q,response,state,type Operation } from './financial.test-support';
import { BookingOperationError,bookingPayloadHash,readBookingOperation,prepareDepositOperation,insertDepositBookingOperation } from './bookingOperation';
import { publicBookingMode,readDepositIntegration } from './booking.policy';
import { resolvePetFinancialPolicy,resolveProductionPilotContract } from './financial.policy';
import { productionPilotCreationAllowed } from './productionPilot.admission';
import { productionPilotQuotaAvailable } from './productionPilot.quota';
import { createPetFinancialRuntime } from './financial.runtime';
import { cancelPendingPetHoldLocked } from './holds';
import { createPetOrderWebhookQueue } from './webhook.service';

harness();
async function setup(t:TestContext){
  const base=await fixture(),key=randomBytes(32),cipher=new CredentialCipher('v1',new Map([['v1',key]]));
  const ctx={...base.ctx,environment:'production' as const};
  const binding=await createMpOAuthStore(pool,cipher).saveVerifiedGrant(ctx,{...base.grant,expectedRevision:0});
  const f={...base,ctx,accountId:binding.accountId,bindingId:binding.id,config:{...base.config,environment:ctx.environment}};
  selectPrivateRolloutFixture(t,f.localId);
  const previous=process.env.PET_FINANCIAL_PROFILE;process.env.PET_FINANCIAL_PROFILE='disabled';
  t.after(()=>{if(previous===undefined)delete process.env.PET_FINANCIAL_PROFILE;else process.env.PET_FINANCIAL_PROFILE=previous;});
  const env:Record<string,string|undefined>={NODE_ENV:'production',PET_FINANCIAL_PROFILE:'production_pilot',PET_BOOKING_MODE:'pilot_compatible',
    MP_DEPOSITS_LOCAL_SANDBOX:'false',MP_DEPOSITS_CLIENT_ID:ctx.applicationId,MP_DEPOSITS_ENVIRONMENT:'production',
    MP_DEPOSITS_CLIENT_SECRET:'fixture-only',FRONTEND_URL:'https://fixture.test',
    MP_CREDENTIALS_ACTIVE_KEY_ID:'v1',MP_CREDENTIALS_ENCRYPTION_KEY_V1:key.toString('base64'),
    PET_FINANCIAL_PILOT_LOCAL_ID:String(f.localId),PET_FINANCIAL_PILOT_CLIENT_ID:String(f.clienteId),
    PET_FINANCIAL_PILOT_BINDING_ID:String(binding.id),PET_FINANCIAL_PILOT_SELLER_ID:f.grant.sellerId,
    PET_FINANCIAL_PILOT_AMOUNT:'1.00',PET_FINANCIAL_PILOT_STARTS_AT:'2000-01-01T00:00:00.000Z',PET_FINANCIAL_PILOT_ENDS_AT:'2099-01-01T00:00:00.000Z',
    PET_FINANCIAL_PILOT_CREATION_ENABLED:'true',PET_FINANCIAL_RECONCILIATION_ENABLED:'true',PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'false',
    PET_FINANCIAL_PILOT_PAYMENT_METHOD_ID:'account_money',PET_FINANCIAL_PILOT_PAYMENT_TYPE_ID:'account_money',PET_FINANCIAL_PILOT_MAX_OPERATIONS:'10'};
  await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='1.00' WHERE id=?",[f.localId]);
  // Same private-fixture projection as the existing admission/runtime suites. Never rename real pelu2.
  const args=(sql:string,values?:unknown[])=>sql.includes('local_id IN (SELECT id FROM locales WHERE slug=')
    ||sql.includes('SELECT id FROM locales l WHERE l.id=? AND l.slug=?')?values?.map(value=>value==='pelu2'?f.slug:value):values;
  const db={query:((sql:string,values?:unknown[])=>pool.query(sql,args(sql,values))) as Pool['query'],getConnection:async()=>{
    const connection=await pool.getConnection(),original=connection.query.bind(connection),release=connection.release.bind(connection);
    connection.query=(async(sql:string,values?:unknown[])=>{
      const result=await original(sql,args(sql,values));
      if(sql.includes('SELECT id,slug,business_type,pet_deposit_enabled,pet_deposit_amount')&&values?.[0]===f.localId){
        return [(result[0] as RowDataPacket[]).map(row=>({...row,slug:'pelu2'})),result[1]];
      }
      return result;
    }) as PoolConnection['query'];
    connection.release=()=>{connection.query=original;connection.release=release;release();};return connection;
  }};
  return {f,env,db};
}
type Context=Awaited<ReturnType<typeof setup>>;
const context=(c:Context)=>({localId:c.f.localId,clienteId:c.f.clienteId,slug:'pelu2'});
async function ready(c:Context){return (await readDepositIntegration(c.db,c.f.localId,c.env,context(c))).readiness==='ready';}

/** Real local lock, readiness, idempotency and slot guard/INSERT. Scheduling itself reuses prior VERIFY. */
async function reserve(c:Context,key:string=randomUUID(),day=20,priorReadiness?:Awaited<ReturnType<typeof readDepositIntegration>>){
  const connection=await c.db.getConnection(),date=`2099-10-${day}`;
  const hash=bookingPayloadHash({mascotaId:c.f.mascotaId,servicioId:c.f.servicioId,extraIds:[],fecha:date,hora:'10:00'});
  try{
    await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');await connection.beginTransaction();
    await connection.query('SELECT id FROM locales WHERE id=? FOR UPDATE',[c.f.localId]);
    const replay=await readBookingOperation(connection,c.f.localId,c.f.clienteId,key,hash);
    if(replay){await connection.commit();return {receipt:replay,replay:true,op:await persisted(c,replay.operationId)};}
    const integration=priorReadiness??await readDepositIntegration(connection,c.f.localId,c.env,context(c));
    if(integration.readiness!=='ready'||!integration.receiver)throw new BookingOperationError(409,'PET_DEPOSIT_NOT_READY');
    const prepared=await prepareDepositOperation(connection,'pelu2','1.00',integration.receiver,'https://fixture.test','production_pilot');
    const [turn]=await connection.query<ResultSetHeader>(`INSERT INTO turnos(local_id,cliente_id,mascota_id,servicio_id,
      cliente_nombre,cliente_telefono,servicio_nombre_snapshot,duracion_servicio_snapshot,alta_exigencia_snapshot,
      fecha,hora,hora_fin,estado,pet_deposit_expires_at)
      VALUES (?,?,?,?,'Fixture','1123452000','Fixture',60,0,?,'10:00','11:00','pendiente_pago',?)`,
    [c.f.localId,c.f.clienteId,c.f.mascotaId,c.f.servicioId,date,prepared.expires]);
    const receipt=await insertDepositBookingOperation(connection,c.f.localId,c.f.clienteId,turn.insertId,key,hash,prepared,resolveProductionPilotContract(c.env));
    // prepareDepositOperation generates both UUIDs; its public interface intentionally exposes strings.
    await connection.commit();return {receipt,replay:false,op:{id:prepared.id,turnoId:turn.insertId,key:prepared.mpKey,payload:prepared.payload} as Operation};
  }catch(error){await connection.rollback();throw error;}finally{connection.release();}
}
async function persisted(c:Context,id:string):Promise<Operation>{
  const [row]=await q<RowDataPacket[]>('SELECT turno_id,mp_idempotency_key,order_payload FROM pet_booking_operations WHERE id=? AND local_id=?',[id,c.f.localId]);
  // The operation ID is loaded from the receipt; the existing DB CHECK enforces its UUID syntax.
  return {id:id as Operation['id'],turnoId:row.turno_id,key:row.mp_idempotency_key,payload:row.order_payload};
}
async function closeHold(c:Context,op:Operation){
  const connection=await c.db.getConnection();
  try{await connection.beginTransaction();await connection.query('SELECT id FROM locales WHERE id=? FOR UPDATE',[c.f.localId]);
    await connection.query('SELECT id FROM turnos WHERE id=? AND local_id=? FOR UPDATE',[op.turnoId,c.f.localId]);
    await cancelPendingPetHoldLocked(connection,c.f.localId,op.turnoId);await connection.commit();
  }catch(error){await connection.rollback();throw error;}finally{connection.release();}
}
function transport(c:Context){
  const ops=new Map<string,Operation>(),outcomes=new Map<string,'paid'|'unpaid'|'refunded'|'incomplete'>();
  const count={posts:0,gets:0};
  const fetchImpl:typeof fetch=async(url,init)=>{
    if(init?.method==='POST'){
      assert.equal(String(url),'https://api.mercadopago.com/v1/orders');assert.equal(typeof init.body,'string');
      const id=String(JSON.parse(init.body as string).external_reference),op=ops.get(id)!;assert.ok(op);
      const row=await state(c.f,op);assert.ok(row.create_admitted_at);assert.equal(row.claim_action,'create');
      assert.equal(init.body,op.payload);count.posts++;
      return Response.json(response(c.f,op,{processing_mode:'manual',capture_mode:'automatic'}));
    }
    assert.equal(init?.method,'GET');const op=[...ops.values()].find(value=>String(url).endsWith(`/ORD_${value.id}`));assert.ok(op);count.gets++;
    const outcome=outcomes.get(op.id)??'paid',unpaid=outcome==='unpaid';
    // Omitted chargebacks alone no longer make an otherwise proven credit incomplete.
    if(outcome==='incomplete')return Response.json(response(c.f,op,{status:'processed',status_detail:null}));
    return Response.json(response(c.f,op,{status:unpaid?'canceled':'processed',status_detail:unpaid?'canceled':'accredited',total_paid_amount:unpaid?'0.00':'1.00',
      transactions:{payments:unpaid?[]:[{id:`PAY_${op.id}`,status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}],
        refunds:outcome==='refunded'?[{id:`REF_${op.id}`,transaction_id:`PAY_${op.id}`,status:'approved',amount:'1.00'}]:[],
        chargebacks:[]}}));
  };
  return {ops,outcomes,count,fetchImpl};
}
type Transport=ReturnType<typeof transport>;
async function settle(c:Context,http:Transport,runtime:NonNullable<ReturnType<typeof createPetFinancialRuntime>>,op:Operation,outcome:'paid'|'unpaid'='paid'){
  if(outcome!=='paid')await closeHold(c,op);
  http.outcomes.set(op.id,outcome);
  await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[op.id,c.f.localId]);
  assert.equal((await runtime.reconciler.runOperation(c.f.localId,op.id)).status,'processed');
  const row=await state(c.f,op);assert.equal(row.payment_state,outcome==='unpaid'?'closed_unpaid':outcome);
  assert.equal(row.requires_review,0);assert.equal(row.next_reconcile_at,null);assert.equal(row.checkout_url,null);
}
const denied=(error:unknown)=>error instanceof BookingOperationError&&error.code==='PET_DEPOSIT_NOT_READY';

test('P2 integration: persisted applied credit allows the next INSERT and dispatch only within budget and without open review',async t=>{
  const c=await setup(t),first=(await reserve(c)).op;
  const orderId=`ORD_${first.id}`;
  // Seed the applied P2 row. Do not repeat its approved acquisition/reconciliation reproduction.
  const evidence={order:{id:orderId,status:'processed',status_detail:'accredited',currency:'ARS',total_amount:'1.00',
    total_paid_amount:null,updated_at:null},evidencePresence:{payments:true,refunds:false,chargebacks:false},
    payments:[{id:'PAY1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}],
    refunds:[],chargebacks:[],orderEvidenceVersion:1,knownAttempt:{id:'PAY1',status:'processed'},initialNavigation:'blocked'};
  await q(`UPDATE pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
    SET t.estado='activo',o.create_admitted_at=UTC_TIMESTAMP(3),o.credential_revision_used=1,o.checkout_state='rejected',
    o.order_id=?,o.provider_status='processed',o.provider_status_detail='accredited',o.payment_state='paid',
    o.accredited_amount='1.00',o.verified_at=UTC_TIMESTAMP(3),o.paid_at=UTC_TIMESTAMP(3),
    o.financial_evidence=CAST(? AS JSON),o.next_reconcile_at=NULL WHERE o.id=? AND o.local_id=?`,
  [orderId,JSON.stringify(evidence),first.id,c.f.localId]);
  const integration=await readDepositIntegration(c.db,c.f.localId,c.env,context(c));
  assert.equal(integration.readiness,'ready');assert.equal(integration.payloadProfile,'production_pilot');
  const off={...c.env,PET_FINANCIAL_PILOT_CREATION_ENABLED:'false',PET_FINANCIAL_RECONCILIATION_ENABLED:'false'};
  assert.notEqual((await readDepositIntegration(c.db,c.f.localId,off,context(c))).readiness,'ready');

  c.env.PET_FINANCIAL_PILOT_MAX_OPERATIONS='1';assert.equal(await ready(c),false);
  // Feed the earlier readiness snapshot to reach the authoritative guard inside INSERT.
  await assert.rejects(reserve(c,randomUUID(),21,integration),denied);
  c.env.PET_FINANCIAL_PILOT_MAX_OPERATIONS='2';

  // Model an acknowledged but still open review (421); no special status or override.
  const openReview=()=>q(`UPDATE pet_booking_operations SET requires_review=1,review_reason='REMOTE_UNCERTAIN',
    review_opened_at=UTC_TIMESTAMP(3),review_acknowledged_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,[first.id,c.f.localId]);
  const resetFixtureReview=()=>q(`UPDATE pet_booking_operations SET requires_review=0,review_reason=NULL,
    review_opened_at=NULL,review_acknowledged_at=NULL WHERE id=? AND local_id=?`,[first.id,c.f.localId]);
  await openReview();assert.equal(await ready(c),false);
  await assert.rejects(reserve(c,randomUUID(),21,integration),denied);
  const [count]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM turnos WHERE local_id=?',[c.f.localId]);
  assert.equal(Number(count.n),1); // The denied INSERTs also rolled back the new turn.
  await resetFixtureReview();

  const next=(await reserve(c,randomUUID(),21)).op,pilot=resolveProductionPilotContract(c.env),http=transport(c);
  assert.notEqual(next.id,first.id);assert.notEqual(next.key,first.key);
  http.ops.set(next.id,next);
  const authorized=(phase:'creation_credentials'|'creation_dispatch',claimId?:string)=>
    productionPilotCreationAllowed(c.db,pilot,c.f.localId,next.id,phase,claimId);
  const runtime=createPetFinancialRuntime({...c,fetchImpl:async(url,init)=>{
    assert.equal(init?.method,'POST');
    const row=await state(c.f,next);assert.ok(row.claim_id);assert.equal(await authorized('creation_dispatch',row.claim_id),true);
    return http.fetchImpl(url,init);
  }})!;
  assert.equal(await authorized('creation_credentials'),true);
  await openReview();assert.equal(await authorized('creation_credentials'),false);
  assert.equal((await runtime.dispatcher.dispatchCreation(c.f.localId,next.id)).status,'not_admitted');
  assert.equal((await state(c.f,next)).create_admitted_at,null);assert.equal(http.count.posts,0);
  await resetFixtureReview();
  assert.equal((await runtime.dispatcher.dispatchCreation(c.f.localId,next.id)).status,'ready');
  assert.equal((await runtime.dispatcher.dispatchCreation(c.f.localId,next.id)).status,'already_admitted');
  assert.deepEqual(http.count,{posts:1,gets:0});
  const historical=await state(c.f,first);
  assert.equal(historical.payment_state,'paid');assert.deepEqual(historical.financial_evidence,evidence);
  assert.equal(await ready(c),false);
});

test('SQ integration: ten sequential durable operations, replay and explicit expansion preserve all history and B1',async t=>{
  const c=await setup(t),http=transport(c),runtime=createPetFinancialRuntime({...c,fetchImpl:http.fetchImpl})!;
  const keys:string[]=[],operations:Operation[]=[];
  for(let i=0;i<10;i++){
    assert.equal(await ready(c),true);const key=randomUUID(),created=await reserve(c,key,10+i);assert.equal(created.replay,false);
    keys.push(key);operations.push(created.op);http.ops.set(created.op.id,created.op);assert.equal(await ready(c),false);
    if(i===5){
      await closeHold(c,created.op);
      const row=await state(c.f,created.op);assert.equal(row.create_admitted_at,null);assert.equal(row.next_reconcile_at,null);
      assert.equal((await runtime.dispatcher.dispatchCreation(c.f.localId,created.op.id)).status,'not_admitted');
    }else{
      assert.equal((await runtime.dispatcher.dispatchCreation(c.f.localId,created.op.id)).status,'ready');
       await settle(c,http,runtime,created.op,i===3?'unpaid':'paid');
    }
  }
  assert.equal(http.count.posts,9);assert.equal(await ready(c),false);await assert.rejects(reserve(c),denied);
  const before=await q<RowDataPacket[]>('SELECT * FROM pet_booking_operations WHERE local_id=? ORDER BY id',[c.f.localId]);assert.equal(before.length,10);
  assert.equal((await reserve(c,keys[0],10)).replay,true);
  await assert.rejects(reserve(c,keys[0],29),error=>error instanceof BookingOperationError&&error.code==='PET_IDEMPOTENCY_CONFLICT');
  c.env.PET_FINANCIAL_PILOT_MAX_OPERATIONS='11';assert.equal(await ready(c),true);
  const next=await reserve(c,randomUUID(),30);http.ops.set(next.op.id,next.op);
  assert.equal((await runtime.dispatcher.dispatchCreation(c.f.localId,next.op.id)).status,'not_admitted'); // Old runtime stays at ten.
  const expanded=createPetFinancialRuntime({...c,fetchImpl:http.fetchImpl})!;
  assert.equal((await expanded.dispatcher.dispatchCreation(c.f.localId,next.op.id)).status,'ready');assert.equal(http.count.posts,10);
  assert.deepEqual(await q<RowDataPacket[]>('SELECT * FROM pet_booking_operations WHERE local_id=? AND id<>? ORDER BY id',[c.f.localId,next.op.id]),before);
  const first=await state(c.f,operations[0]);assert.equal(first.estado,'activo');assert.equal(first.financial_evidence.initialNavigation,'blocked');
  assert.equal(new Set(operations.map(op=>op.key)).size,10);assert.equal(new Set(operations.map(op=>op.payload)).size,10);
});

test('SQ concurrency: different keys serialize both the single unresolved slot and the last historical budget place',async t=>{
  const c=await setup(t);
  async function race(day:number){
    const outcomes=await Promise.allSettled([reserve(c,randomUUID(),day),reserve(c,randomUUID(),day+1)]);
    assert.equal(outcomes.filter(value=>value.status==='fulfilled').length,1);
    const winner=outcomes.find(value=>value.status==='fulfilled');assert.ok(winner&&winner.status==='fulfilled');return winner.value.op;
  }
  const first=await race(10); // Budget remains nine, but another unresolved reservation still blocks.
  const rejectLocal=async(op:Operation)=>{await q("UPDATE pet_booking_operations SET checkout_state='rejected' WHERE id=? AND local_id=?",[op.id,c.f.localId]);await closeHold(c,op);};
  await rejectLocal(first);
  for(let i=1;i<9;i++)await rejectLocal((await reserve(c,randomUUID(),11+i)).op);
  await race(29);
  const [count]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM pet_booking_operations WHERE local_id=? AND deposit_required=1',[c.f.localId]);
  assert.equal(Number(count.n),10);const [turns]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM turnos WHERE local_id=?',[c.f.localId]);assert.equal(Number(turns.n),10);
});

test('SQ history: an old webhook/incomplete observation blocks both creation phases despite retained paid',async t=>{
  const c=await setup(t),http=transport(c),runtime=createPetFinancialRuntime({...c,fetchImpl:http.fetchImpl})!;
  const first=(await reserve(c)).op;http.ops.set(first.id,first);
  assert.equal((await runtime.dispatcher.dispatchCreation(c.f.localId,first.id)).status,'ready');await settle(c,http,runtime,first);
  const next=(await reserve(c,randomUUID(),21)).op,httpBefore=http.count.posts;
  const policy=resolvePetFinancialPolicy(c.env);assert.equal(policy.profile,'production_pilot');
  assert.equal(await productionPilotCreationAllowed(c.db,policy.pilot,c.f.localId,next.id,'creation_credentials'),true);
  assert.equal(await createPetOrderWebhookQueue(c.db,c.env).enqueue(c.f.ctx.applicationId,'production',`ORD_${first.id}`,policy.scope),true);
  assert.equal(await productionPilotCreationAllowed(c.db,policy.pilot,c.f.localId,next.id,'creation_credentials'),false);
  assert.equal((await runtime.dispatcher.dispatchCreation(c.f.localId,next.id)).status,'not_admitted');assert.equal(http.count.posts,httpBefore);
  http.outcomes.set(first.id,'incomplete');await runtime.reconciler.runOperation(c.f.localId,first.id);
  const old=await state(c.f,first);assert.equal(old.payment_state,'paid');assert.equal(old.requires_review,0);
  assert.ok(old.financial_evidence.lastObservation);assert.ok(old.next_reconcile_at);
  assert.equal(await productionPilotQuotaAvailable(c.db,c.f.localId,10,next.id),false);
  // Explicitly model the already-admitted send phase; only its claim is live, older work still vetoes it.
  const claim=randomUUID();await q(`UPDATE pet_booking_operations SET create_admitted_at=UTC_TIMESTAMP(3),checkout_state='dispatched',
    credential_revision_used=1,claim_id=?,claim_action='create',claim_expires_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)) WHERE id=? AND local_id=?`,[claim,next.id,c.f.localId]);
  assert.equal(await productionPilotCreationAllowed(c.db,policy.pilot,c.f.localId,next.id,'creation_dispatch',claim),false);
  assert.equal(http.count.posts,httpBefore);
});

test('SQ review: full refund stays open and blocks the next reservation under the temporary pilot contract',async t=>{
  const c=await setup(t),http=transport(c),runtime=createPetFinancialRuntime({...c,fetchImpl:http.fetchImpl})!;
  const first=(await reserve(c)).op;http.ops.set(first.id,first);
  assert.equal((await runtime.dispatcher.dispatchCreation(c.f.localId,first.id)).status,'ready');
  await closeHold(c,first);
  http.outcomes.set(first.id,'refunded');
  assert.equal((await runtime.reconciler.runOperation(c.f.localId,first.id)).status,'processed');
  const old=await state(c.f,first);assert.equal(old.estado,'cancelado');assert.equal(old.requires_review,1);
  assert.equal(old.refunded_amount,'0.00');assert.ok(old.next_reconcile_at);
  assert.equal(await ready(c),false);await assert.rejects(reserve(c,randomUUID(),21),denied);
  assert.equal(http.count.posts,1);
});

test('Orders stage 1: canceled/expired without evidence still blocks the next pilot reservation',async t=>{
  const c=await setup(t),http=transport(c),runtime=createPetFinancialRuntime({...c,fetchImpl:http.fetchImpl})!;
  const first=(await reserve(c)).op;http.ops.set(first.id,first);
  assert.equal((await runtime.dispatcher.dispatchCreation(c.f.localId,first.id)).status,'ready');
  await closeHold(c,first);
  const recovery=createPetFinancialRuntime({...c,fetchImpl:async(url,init)=>{
    assert.equal(init?.method,'GET');assert.ok(String(url).endsWith(`/ORD_${first.id}`));
    return Response.json(response(c.f,first,{status:'canceled',status_detail:'expired'}));
  }})!;
  assert.equal((await recovery.reconciler.runOperation(c.f.localId,first.id)).status,'processed');
  const row=await state(c.f,first);assert.equal(row.estado,'cancelado');assert.equal(row.requires_review,1);
  assert.notEqual(row.payment_state,'closed_unpaid');assert.equal(await ready(c),false);
  await assert.rejects(reserve(c,randomUUID(),21),denied);assert.equal(http.count.posts,1);
});

test('SQ recovery: exhausted/default/lowered or malformed creation budget never strands older money with creation OFF',async t=>{
  const c=await setup(t),http=transport(c),runtime=createPetFinancialRuntime({...c,fetchImpl:http.fetchImpl})!;
  const operations:Operation[]=[];
  for(let i=0;i<2;i++){
    const op=(await reserve(c,randomUUID(),20+i)).op;operations.push(op);http.ops.set(op.id,op);
    await runtime.dispatcher.dispatchCreation(c.f.localId,op.id);await settle(c,http,runtime,op);
  }
  c.env.PET_FINANCIAL_PILOT_MAX_OPERATIONS=undefined;assert.equal(await ready(c),false);await assert.rejects(reserve(c),denied);
  c.env.PET_FINANCIAL_PILOT_MAX_OPERATIONS='2';assert.equal(await ready(c),false);
  Object.assign(c.env,{PET_FINANCIAL_PILOT_CREATION_ENABLED:'false',PET_FINANCIAL_PILOT_MAX_OPERATIONS:'invalid',
    PET_FINANCIAL_PILOT_PAYMENT_TYPE_ID:'invalid',PET_FINANCIAL_PILOT_ENDS_AT:'2001-01-01T00:00:00.000Z'});
  await q('UPDATE mp_oauth_bindings SET disconnected_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[c.f.bindingId,c.f.localId]);
  const recovery=createPetFinancialRuntime({...c,fetchImpl:http.fetchImpl})!;
  for(const op of operations){await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[op.id,c.f.localId]);
    assert.equal((await recovery.reconciler.runOperation(c.f.localId,op.id)).status,'processed');assert.equal((await state(c.f,op)).payment_state,'paid');}
  assert.deepEqual(await recovery.dispatcher.dispatchCreation(c.f.localId,operations[0].id),{status:'disabled'});assert.equal(http.count.posts,2);
});

test('SQ isolation: a larger budget never widens cohort/tenant and cannot ignore unresolved older customer work',async t=>{
  const c=await setup(t),foreign=await fixture(),op=(await reserve(c)).op,policy=resolveProductionPilotContract(c.env);
  assert.equal(publicBookingMode(c.env,{...context(c),clienteId:c.f.clienteId+1}),'pilot_compatible');
  assert.notEqual((await readDepositIntegration(c.db,c.f.localId,c.env,{...context(c),clienteId:c.f.clienteId+1})).readiness,'ready');
  assert.equal(await productionPilotCreationAllowed(c.db,policy,foreign.localId,op.id,'creation_credentials'),false);
  await q("UPDATE pet_booking_operations SET checkout_state='rejected' WHERE id=? AND local_id=?",[op.id,c.f.localId]);await closeHold(c,op);
  const other=await q<ResultSetHeader>("INSERT INTO clientes(local_id,nombre,telefono) VALUES (?,'Private other','1123452001')",[c.f.localId]);
  await q('UPDATE pet_booking_operations SET cliente_original_id=? WHERE id=? AND local_id=?',[other.insertId,op.id,c.f.localId]);
  assert.equal(await ready(c),true); // Resolved history consumes count, but not an unresolved slot.
  await q('UPDATE pet_booking_operations SET requires_review=1,review_reason=\'REMOTE_UNCERTAIN\',review_opened_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[op.id,c.f.localId]);
  assert.equal(await ready(c),false);await assert.rejects(reserve(c),denied);
  const [count]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM pet_booking_operations WHERE local_id=?',[foreign.localId]);assert.equal(Number(count.n),0);
});
