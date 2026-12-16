import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import publicBookingRouter, { createPublicBookingRouter } from '../publicBooking/publicBooking.routes';
import { hashOpaqueSecret } from '../session/opaqueSecret';
import { createPetCommercialRuntime } from './commercial.runtime';
import { historicalRecoveryScope } from './financial.policy';
import { createPetHistoricalRecoveryRuntime } from './financial.runtime';
import { orderPayloadHash } from './orders.gateway';
import { adminStore, cipher, fixture, harness, pool, q, type Fixture } from './financial.test-support';

const loopback = globalThis.fetch;
const date = '2099-10-20';
const secret = 'fixture-commercial-jwt';
harness();

async function bookable(f:Fixture) {
  await q("UPDATE locales SET activo=1,suscripcion_estado='activo',suscripcion_vencimiento='2099-12-31' WHERE id=?",[f.localId]);
  await q('UPDATE mascotas SET activo=1,reserva_online_habilitada=1 WHERE id=? AND local_id=?',[f.mascotaId,f.localId]);
  await q('INSERT INTO mascota_clientes(local_id,mascota_id,cliente_id) VALUES (?,?,?)',[f.localId,f.mascotaId,f.clienteId]);
  await q('INSERT INTO mascota_servicios(local_id,mascota_id,servicio_id,duracion_minutos) VALUES (?,?,?,60)',[f.localId,f.mascotaId,f.servicioId]);
  await q("INSERT INTO horarios_local(local_id,dia_semana,hora_inicio,hora_fin) VALUES (?,?,'09:00','15:00')",
    [f.localId,new Date(`${date}T00:00:00Z`).getUTCDay()]);
  const token=randomBytes(32).toString('base64url');
  await q(`INSERT INTO pet_client_sessions(local_id,cliente_id,token_hash,created_at,expires_at)
    VALUES (?,?,?,UTC_TIMESTAMP(3),TIMESTAMPADD(HOUR,1,UTC_TIMESTAMP(3)))`,[f.localId,f.clienteId,hashOpaqueSecret(token)]);
  return {...f,token,admin:jwt.sign({localId:f.localId,userId:f.ctx.userId,rol:'admin'},secret),
    selection:{mascotaId:f.mascotaId,servicioId:f.servicioId,extraIds:[] as number[],fecha:date,hora:'10:00'}};
}
type Buyer = Awaited<ReturnType<typeof bookable>>;
type Gates = { admissionEnabled?:boolean; executionEnabled?:boolean };
async function http(t:TestContext,f:Fixture,locals:number[],transport:typeof fetch,
  gates:Gates={admissionEnabled:true,executionEnabled:true}) {
  const history=historicalRecoveryScope(f.ctx.applicationId,f.ctx.environment);
  const build=(rolloutLocalIds:number[],g:Gates)=>createPetCommercialRuntime({config:f.config,cipher,fetchImpl:transport,rolloutLocalIds,...g});
  const main=build(locals,gates),excluded=build([],gates);
  const app=express();app.use(express.json());
  app.use('/main',main.publicBookingRouter,main.settingsRouter);
  app.use('/removed',excluded.publicBookingRouter);
  app.use('/continuity',createPublicBookingRouter(history));
  app.use('/usual',publicBookingRouter);
  const server=app.listen(0,'127.0.0.1');
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  await new Promise<void>((resolve,reject)=>server.once('listening',resolve).once('error',reject));
  const address=server.address();assert.ok(address&&typeof address!=='string');
  t.mock.property(process,'env',{...process.env,JWT_SECRET:secret});
  const call=async(path:string,token:string,method='GET',body?:object,key?:string)=>{
    const response=await loopback(`http://127.0.0.1:${address.port}${path}`,{method,signal:AbortSignal.timeout(15000),
      headers:{Authorization:`Bearer ${token}`,...(body?{'Content-Type':'application/json'}:{}),...(key?{'Idempotency-Key':key}:{})},
      body:body?JSON.stringify(body):undefined});
    return {status:response.status,json:await response.json()};
  };
  return {
    settings:(b:Buyer,body?:object)=>call('/main/payments/settings',b.admin,body?'PUT':'GET',body),
    options:(b:Buyer,router='main')=>call(`/${router}/${b.slug}/mascotas/${b.mascotaId}/opciones-reserva`,b.token),
    post:(b:Buyer,key?:string,expectedOfferVersion?:string,router='main',override?:object)=>
      call(`/${router}/${b.slug}/turnos`,b.token,'POST',{...b.selection,expectedOfferVersion,...override},key),
    receipt:(b:Buyer,id:string,router='main')=>call(`/${router}/${b.slug}/reservas/${id}`,b.token),
  };
}
const turnos=(b:Buyer)=>q('SELECT id,estado FROM turnos WHERE local_id=?',[b.localId]);
const ops=(b:Buyer)=>q(`SELECT *, TIMESTAMPDIFF(SECOND,created_at,expires_at) AS ttl
  FROM pet_booking_operations WHERE local_id=? ORDER BY created_at`,[b.localId]);
const save=(amount:string)=>({pet_deposit_enabled:true,pet_deposit_amount:amount});
const forbid:typeof fetch=async()=>assert.fail('FINANCIAL_IO_FORBIDDEN');

test('3B configuración nueva sin vínculo; OFF conserva reserva tradicional y no requiere allowlist',async t=>{
  const b=await bookable(await fixture());
  await q('DELETE FROM mp_oauth_bindings WHERE id=? AND local_id=?',[b.bindingId,b.localId]);
  const transport=t.mock.fn(forbid);
  const api=await http(t,b,[],transport,{});
  const settings=await api.settings(b);
  assert.equal(settings.status,200);
  assert.equal(settings.json.pet_deposit_enabled,false);
  assert.equal(settings.json.pet_deposit_amount,null);
  assert.equal(settings.json.mpConfigured,false);
  assert.deepEqual(settings.json.commercial,{version:1,connection:'not_linked',credentialStatus:'unknown_or_review',
    serviceAvailable:false,effectiveStatus:'not_linked'});
  assert.deepEqual(await api.settings(b,save('10.00')),{status:409,json:{error:'PET_DEPOSIT_MP_REQUIRED'}});
  assert.deepEqual((await api.options(b)).json.deposit,{required:false,amount:null,currency:'ARS',available:true});
  const created=await api.post(b);
  assert.equal(created.status,201);assert.equal(created.json.estado,'activo');assert.ok(!('operationId' in created.json));
  assert.equal((await api.post(b,undefined,undefined,'usual',{hora:'11:30'})).status,201);
  assert.equal((await turnos(b)).length,2);assert.equal((await ops(b)).length,0);assert.equal(transport.mock.callCount(),0);
});

test('3B OFF confirma la escritura ante fallo de diagnóstico OAuth y conserva el importe y el vínculo',async t=>{
  const b=await bookable(await fixture());
  const api=await http(t,b,[b.localId],forbid);
  assert.equal((await api.settings(b,save('23.50'))).status,200);
  const original=pool.getConnection.bind(pool);
  const inspect=t.mock.fn();
  t.mock.method(pool,'getConnection',async()=>{
    const connection=await original(),query=connection.query.bind(connection);
    return Object.assign(Object.create(connection) as PoolConnection,{query:(sql:string,values?:unknown[])=>{
      if(sql.includes('AS unexpired')&&values?.[0]===b.localId){inspect();throw new Error('FIXTURE_METADATA_UNAVAILABLE');}
      return query(sql,values);
    }});
  });
  const off=await api.settings(b,{pet_deposit_enabled:false,pet_deposit_amount:null});
  assert.equal(inspect.mock.callCount(),1);
  assert.equal(off.status,200);assert.equal(off.json.pet_deposit_enabled,false);assert.equal(off.json.pet_deposit_amount,'23.50');
  assert.equal(off.json.commercial.connection,'unknown');assert.equal(off.json.commercial.serviceAvailable,false);
  assert.deepEqual(await q('SELECT pet_deposit_enabled,pet_deposit_amount FROM locales WHERE id=?',[b.localId]),
    [{pet_deposit_enabled:0,pet_deposit_amount:'23.50'}]);
  assert.equal((await q('SELECT id FROM mp_oauth_bindings WHERE local_id=? AND id=? AND disconnected_at IS NULL',[b.localId,b.bindingId])).length,1);
  assert.equal((await ops(b)).length,0);
});

test('3B dos locales: importe, receptor, tres retornos, 900 s y admisión durable antes de CREATE',async t=>{
  const a=await bookable(await fixture()),b=await bookable(await fixture(a.ctx.applicationId,'7712346'));
  const observed:string[]=[];
  const api=await http(t,a,[a.localId,b.localId],async(_url,init)=>{
    const payload=JSON.parse(String(init?.body));
    const f=payload.total_amount==='83.40'?a:b;
    const [o]=await ops(f);
    assert.ok(o.create_admitted_at);
    assert.equal(o.checkout_state,'dispatched');assert.equal(o.claim_action,'create');
    assert.equal(o.account_id,f.accountId);assert.equal(o.binding_id,f.bindingId);assert.equal(o.seller_id,f.grant.sellerId);
    assert.equal(o.amount,f===a?'83.40':'201.25');assert.equal(o.id,payload.external_reference);
    assert.equal(o.ttl,900);assert.equal(payload.expiration_time,'PT15M');
    assert.equal(init?.method,'POST');assert.equal(new Headers(init?.headers).get('x-idempotency-key'),o.mp_idempotency_key);
    assert.equal(new Headers(init?.headers).get('authorization')===`Bearer ${f.grant.accessToken}`,true);
    const back=`${f.config.frontendUrl}/${f.slug}?pet_operation=${o.id}`;
    for(const field of ['success_url','failure_url','pending_url'])assert.equal(payload.config.online[field],back);
    assert.deepEqual(o.order_payload_hash,orderPayloadHash(String(init?.body)));
    observed.push(o.id);
    return order(f,o);
  });
  for(const [f,amount] of [[a,'83.40'],[b,'201.25']] as const){
    const settings=await api.settings(f,save(amount));assert.equal(settings.json.commercial.effectiveStatus,'active');
    const {json:offer}=await api.options(f);assert.equal(offer.deposit.amount,amount);
    assert.equal(offer.offerPrecondition.required,true);
    const created=await api.post(f,randomUUID(),offer.offerVersion);
    assert.equal(created.status,201);assert.equal(created.json.checkout.status,'ready');assert.equal(created.json.deposit.amount,amount);
    assert.equal(created.json.estado,'pendiente_pago');
    const foreign=f===a?b:a;
    assert.deepEqual(await api.receipt(foreign,created.json.operationId),{status:404,json:{error:'PET_RESERVATION_NOT_FOUND'}});
  }
  assert.equal(new Set(observed).size,2);
});

test('3B oferta obsoleta o ausente y seña no disponible rechazan antes de escribir',async t=>{
  const b=await bookable(await fixture());
  const transport=t.mock.fn(forbid);
  const api=await http(t,b,[b.localId],transport,{admissionEnabled:true});
  await api.settings(b,save('20.00'));
  const old=(await api.options(b)).json.offerVersion;
  await api.settings(b,save('30.00'));
  const current=(await api.options(b)).json;
  assert.equal(current.deposit.available,false);
  const original=pool.getConnection.bind(pool),write=t.mock.fn();
  t.mock.method(pool,'getConnection',async()=>{
    const connection=await original(),query=connection.query.bind(connection);
    return Object.assign(Object.create(connection) as PoolConnection,{query:(sql:string,values?:unknown[])=>{
      if(/^\s*(UPDATE|INSERT|DELETE)\b/i.test(sql))write();
      return query(sql,values);
    }});
  });
  assert.deepEqual(await api.post(b,randomUUID(),old),{status:409,json:{error:'PET_BOOKING_OFFER_CHANGED'}});
  assert.deepEqual(await api.post(b,randomUUID()),{status:400,json:{error:'PET_BOOKING_CLIENT_OUTDATED'}});
  assert.deepEqual(await api.post(b,randomUUID(),current.offerVersion,'main',{success_url:'https://fixture.test/another-local'}),
    {status:400,json:{error:'PET_BOOKING_INVALID'}});
  assert.deepEqual(await api.post(b,randomUUID(),current.offerVersion),{status:409,json:{error:'PET_DEPOSIT_NOT_READY'}});
  assert.equal(write.mock.callCount(),0);assert.equal(transport.mock.callCount(),0);
  assert.equal((await turnos(b)).length,0);assert.equal((await ops(b)).length,0);
});

test('3B excluye la cuenta compartida aun con dos locales permitidos y preferencia ON',async t=>{
  const a=await bookable(await fixture()),b=await bookable(await fixture(a.ctx.applicationId,'7712346'));
  await adminStore.disconnectCurrentBinding(b.ctx);
  await q(`INSERT INTO mp_oauth_bindings(local_id,account_id,application_id,environment,connected_by,connected_at)
    VALUES (?,?,?,?,?,UTC_TIMESTAMP(3))`,[b.localId,a.accountId,b.ctx.applicationId,b.ctx.environment,b.ctx.userId]);
  const transport=t.mock.fn(forbid);
  const api=await http(t,a,[a.localId,b.localId],transport);
  for(const f of [a,b]){
    const {json:settings}=await api.settings(f,save('18.25'));
    assert.equal(settings.mpConfigured,true);assert.equal(settings.commercial.effectiveStatus,'temporarily_unavailable');
    const {json:offer}=await api.options(f);assert.equal(offer.deposit.available,false);
    assert.deepEqual(await api.post(f,randomUUID(),offer.offerVersion),{status:409,json:{error:'PET_DEPOSIT_NOT_READY'}});
    assert.equal((await turnos(f)).length,0);assert.equal((await ops(f)).length,0);
  }
  assert.equal(transport.mock.callCount(),0);
});

function order(f:Fixture,o:RowDataPacket,paid=false) {
  const raw={id:`ORD_${o.id}`,type:'online',user_id:f.grant.sellerId,integration_data:{application_id:f.ctx.applicationId},
    external_reference:o.id,currency:'ARS',total_amount:o.amount,status:paid?'processed':'created',status_detail:paid?'accredited':'created',
    checkout_url:`https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=${o.id}`,
    ...(paid?{total_paid_amount:o.amount,transactions:{payments:[{id:'P1',status:'processed',status_detail:'accredited',
      amount:o.amount,paid_amount:o.amount,currency:'ARS'}],refunds:[],chargebacks:[]}}:{})};
  return Response.json(paid?{paging:{total:1},data:[raw]}:raw);
}

test('3B ACK perdido: replay no reenvía, retiro de allowlist impide altas y 3A recupera la misma obligación',async t=>{
  const b=await bookable(await fixture());
  const transport=t.mock.fn<typeof fetch>(async(_url,init)=>{
    assert.equal(init?.method,'POST');
    const [o]=await ops(b);assert.ok(o.create_admitted_at);
    throw new Error('FIXTURE_ACCEPTED_CREATE_RESPONSE_LOST');
  });
  const api=await http(t,b,[b.localId],transport);
  await api.settings(b,save('45.00'));
  const {json:offer}=await api.options(b),key=randomUUID();
  const first=await api.post(b,key,offer.offerVersion);
  assert.equal(first.status,201);assert.equal(first.json.checkout.status,'generating');
  const [o]=await ops(b);assert.equal(o.checkout_state,'uncertain');assert.equal(o.order_id,null);
  const replay=await api.post(b,key,undefined,'removed');assert.equal(replay.status,200);assert.equal(replay.json.operationId,o.id);
  const own=await api.post(b,key,undefined,'continuity');assert.equal(own.status,200);assert.equal(own.json.operationId,o.id);
  assert.deepEqual(await api.post(b,key,undefined,'removed',{hora:'13:00'}),{status:409,json:{error:'PET_IDEMPOTENCY_CONFLICT'}});
  assert.deepEqual(await api.post(b,randomUUID(),offer.offerVersion,'removed',{hora:'13:00'}),{status:409,json:{error:'PET_DEPOSIT_NOT_READY'}});
  assert.equal((await turnos(b)).length,1);assert.equal((await ops(b)).length,1);assert.equal(transport.mock.callCount(),1);

  const scope=historicalRecoveryScope(b.ctx.applicationId,b.ctx.environment);
  const recover=t.mock.fn<typeof fetch>(async(url,init)=>{
    assert.equal(init?.method,'GET');assert.equal(new URL(String(url)).searchParams.get('external_reference'),o.id);
    return order(b,o,true);
  });
  const history=createPetHistoricalRecoveryRuntime({db:pool,scope,executionEnabled:true,config:b.config,cipher,fetchImpl:recover});
  assert.ok(history);
  await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[o.id,b.localId]);
  assert.deepEqual(await history.reconciler.runOperation(b.localId,o.id),{status:'processed'});
  const received=await api.receipt(b,o.id,'continuity');
  assert.equal(received.json.estado,'activo');assert.equal(received.json.deposit.paymentStatus,'paid');
  assert.equal(recover.mock.callCount(),1);assert.equal(transport.mock.callCount(),1);
});

function verifyBarrier() {
  let arrive!:()=>void, resume!:()=>void;
  const reached=new Promise<void>(resolve=>{arrive=resolve;});
  const released=new Promise<void>(resolve=>{resume=resolve;});
  return {wait:()=>Promise.race([reached, new Promise<never>((_resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('VERIFY_BARRIER_NOT_REACHED')),5000);
    void reached.then(()=>clearTimeout(timer));
  })]), pause:async()=>{arrive();await released;},resume};
}

const off = {pet_deposit_enabled:false,pet_deposit_amount:null};
const snapshot = (o:RowDataPacket)=>[o.id,o.amount,o.application_id,o.environment,o.account_id,o.binding_id,o.seller_id,
  o.created_at,o.expires_at,o.order_payload,o.order_payload_hash,o.mp_idempotency_key];

for(const point of ['prepared','admitted','http'] as const){
  test(`VERIFY 3B OFF en ${point}: respeta la frontera de admisión y envío`,async t=>{
    const b=await bookable(await fixture());
    const pause=verifyBarrier();
    const transport=t.mock.fn<typeof fetch>(async(_url,init)=>{
      assert.equal(point,'http');assert.equal(init?.method,'POST');
      const [row]=await ops(b);assert.ok(row.create_admitted_at);
      await pause.pause();
      return order(b,row);
    });
    const api=await http(t,b,[b.localId],transport);
    assert.equal((await api.settings(b,save('38.70'))).status,200);
    const {json:offer}=await api.options(b),key=randomUUID();
    const getConnection=pool.getConnection.bind(pool);
    const admissionLocks:string[]=[];
    t.mock.method(pool,'getConnection',async()=>{
      const connection=await getConnection(),query=connection.query.bind(connection),commit=connection.commit.bind(connection);
      const locks:string[]=[];
      let phase:'prepared'|'admitted'|undefined;
      return Object.assign(Object.create(connection) as PoolConnection,{
        query:async(sql:string,values?:unknown[])=>{
          const result=await query(sql,values);
          if(sql.includes('FOR UPDATE')&&values?.includes(b.localId)){
            const match=sql.match(/FROM (locales|turnos|pet_booking_operations)\b/);
            if(match)locks.push(match[1]);
          }
          if(sql.includes('INSERT INTO pet_booking_operations')&&values?.[1]===b.localId)phase='prepared';
          if(sql.includes('create_admitted_at=UTC_TIMESTAMP(3)')&&values?.[3]===b.localId)phase='admitted';
          return result;
        },commit:async()=>{
          await commit();
          if(phase==='admitted')admissionLocks.push(...locks);
          if(phase===point)await pause.pause();
        },
      });
    });
    const booking=api.post(b,key,offer.offerVersion);
    try{
      await pause.wait();
      const [before]=await ops(b);
      assert.equal(before.create_admitted_at!==null,point!=='prepared');
      assert.equal(before.checkout_state,point==='prepared'?'prepared':'dispatched');
      if(point!=='prepared'){
        assert.equal(before.claim_action,'create');
        assert.deepEqual(admissionLocks.slice(0,3),['locales','turnos','pet_booking_operations']);
      }
      assert.equal(transport.mock.callCount(),point==='http'?1:0);
      const disabled=await api.settings(b,off);
      assert.equal(disabled.status,200);assert.equal(disabled.json.pet_deposit_enabled,false);
      assert.equal(disabled.json.pet_deposit_amount,'38.70');
      assert.deepEqual(await api.post(b,randomUUID(),offer.offerVersion,'main',{hora:'13:00'}),
        {status:409,json:{error:'PET_BOOKING_OFFER_CHANGED'}});
      const [afterOff]=await ops(b);
      assert.deepEqual(snapshot(afterOff),snapshot(before));
      assert.deepEqual(afterOff.create_admitted_at,before.create_admitted_at);
      pause.resume();
      const result=await booking;
      assert.equal(result.status,201);assert.equal(result.json.operationId,before.id);
      const persisted=await ops(b);assert.equal(persisted.length,1);
      assert.deepEqual(snapshot(persisted[0]),snapshot(before));
      assert.deepEqual(persisted[0].create_admitted_at,before.create_admitted_at);
      assert.equal((await turnos(b)).length,1);
      if(point==='http')assert.equal(persisted[0].order_id,`ORD_${before.id}`);
      else assert.equal(persisted[0].order_id,null);
      const replay=await api.post(b,key,undefined,'continuity');
      assert.equal(replay.status,200);assert.equal(replay.json.operationId,before.id);
      assert.equal(replay.json.deposit.amount,'38.70');
      assert.equal(transport.mock.callCount(),point==='http'?1:0);
      if(point!=='prepared'){
        const recover=t.mock.fn<typeof fetch>(async(url,init)=>{
          assert.equal(init?.method,'GET');
          const target=new URL(String(url));
          if(point==='http'){
            assert.equal(target.pathname,`/v1/orders/ORD_${before.id}`);
            return order(b,before);
          }
          assert.equal(target.searchParams.get('external_reference'),before.id);
          return Response.json({paging:{total:0},data:[]});
        });
        const history=createPetHistoricalRecoveryRuntime({db:pool,scope:historicalRecoveryScope(b.ctx.applicationId,b.ctx.environment),
          executionEnabled:true,config:b.config,cipher,fetchImpl:recover});
        assert.ok(history);
        await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[before.id,b.localId]);
        assert.deepEqual(await history.reconciler.runOperation(b.localId,before.id),{status:'processed'});
        assert.equal(recover.mock.callCount(),1);
        const [checked]=await ops(b);
        assert.deepEqual(snapshot(checked),snapshot(before));assert.equal(checked.payment_state,'none');
      }
    }finally{pause.resume();await booking.catch(()=>undefined);}
  });
}

for(const scenario of ['ready','expired','invalid','incompatible','processing','terminal','review','generation'] as const){
test(`Checkout 3B tras ACK perdido: ${scenario}`,async t=>{
  const b=await bookable(await fixture());
  let remoteId:string|undefined;
  const create=t.mock.fn<typeof fetch>(async(_url,init)=>{
    assert.equal(init?.method,'POST');
    remoteId=`ORD_${JSON.parse(String(init?.body)).external_reference}`;
    throw new Error('FIXTURE_CREATE_ACK_LOST');
  });
  const api=await http(t,b,[b.localId],create);
  await api.settings(b,save('52.60'));
  const {json:offer}=await api.options(b),key=randomUUID();
  const first=await api.post(b,key,offer.offerVersion);
  assert.equal(first.status,201);
  const [before]=await ops(b);
  assert.equal(remoteId,`ORD_${before.id}`);assert.equal(before.order_id,null);
  assert.ok(before.create_admitted_at);assert.equal(before.ttl,900);
  const providerUrl=`https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=${before.id}`;
  let observation:Record<string,unknown>={};
  const recover=t.mock.fn<typeof fetch>(async(url,init)=>{
    assert.equal(init?.method,'GET');
    const location=new URL(String(url));
    const observed={...await order(b,before).json(),id:remoteId};
    if(location.searchParams.has('external_reference')){
      assert.equal(location.searchParams.get('external_reference'),before.id);
      // Even with a URL present, search alone must not publish it.
      return Response.json({paging:{total:1},data:[observed]});
    }
    assert.equal(location.pathname,`/v1/orders/${remoteId}`);
    if(scenario==='generation')await q(`UPDATE pet_booking_operations SET reconcile_generation=reconcile_generation+1
      WHERE id=? AND local_id=?`,[before.id,b.localId]);
    return Response.json({...observed,...observation});
  });
  const history=createPetHistoricalRecoveryRuntime({db:pool,scope:historicalRecoveryScope(b.ctx.applicationId,b.ctx.environment),
    executionEnabled:true,config:b.config,cipher,fetchImpl:recover});
  assert.ok(history);
  const run=async()=>{
    await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[before.id,b.localId]);
    assert.deepEqual(await history.reconciler.runOperation(b.localId,before.id),{status:'processed'});
  };
  const check=async(ready=false)=>{
    const [after]=await ops(b);
    assert.equal(after.order_id,remoteId);assert.equal(after.checkout_url,ready?providerUrl:null);
    assert.equal(after.checkout_state,ready?'ready':'uncertain');
    assert.equal(after.payment_state,scenario==='processing'&&applied?'processing':'none');
    assert.equal(after.accredited_amount,'0.00');assert.equal(after.refunded_amount,'0.00');
    assert.deepEqual(snapshot(after),snapshot(baseline));assert.equal(after.ttl,900);
    const receipt=await api.receipt(b,before.id,'continuity');
    assert.equal(receipt.status,200);assert.equal(receipt.json.estado,scenario==='expired'&&applied?'cancelado':'pendiente_pago');
    if(scenario!=='expired')assert.equal(receipt.json.deposit.expiresAt,first.json.deposit.expiresAt);
    assert.equal(receipt.json.deposit.paymentStatus,after.payment_state);
    assert.equal(receipt.json.checkout.status==='ready',ready);assert.equal(receipt.json.checkout.url,ready?providerUrl:null);
  };
  let baseline=before,applied=false,reconcileCalls=1;
  await run();await check();
  if(scenario==='expired'){
    // Age only the fixture, preserving the 900 s interval. The worker must not change either timestamp.
    await q(`UPDATE turnos t JOIN pet_booking_operations o ON o.turno_id=t.id AND o.local_id=t.local_id
      SET t.pet_deposit_expires_at=TIMESTAMPADD(SECOND,-901,o.expires_at),
        o.created_at=TIMESTAMPADD(SECOND,-901,o.created_at),o.expires_at=TIMESTAMPADD(SECOND,-901,o.expires_at)
      WHERE o.id=? AND o.local_id=?`,[before.id,b.localId]);
    [baseline]=await ops(b);
  }else if(scenario==='review'){
    await q(`UPDATE pet_booking_operations SET requires_review=1,review_reason='REMOTE_UNCERTAIN',review_opened_at=UTC_TIMESTAMP(3)
      WHERE id=? AND local_id=?`,[before.id,b.localId]);
  }else if(scenario==='ready'){
    observation={checkout_url:null};await run();await check();reconcileCalls++;
  }else if(scenario==='invalid'){
    const rejected=[{checkout_url:'https://fixture.test/checkout'},{id:'ORD_other'},{user_id:'9999999'},
      {external_reference:randomUUID()},{total_amount:'1.00'},{currency:'USD'}];
    for(const [index,unsuitable] of rejected.entries()){
      observation=unsuitable;await run();await check();reconcileCalls++;
      const [row]=await ops(b);
      assert.equal(row.last_error_code,index===0?'PET_ORDER_INVALID_RESPONSE':'PET_ORDER_IDENTITY_MISMATCH');
    }
  }else if(scenario==='incompatible'){
    observation={total_paid_amount:'1.00',marketplace_fee:'1.00'};
  }else if(scenario==='processing'){
    observation={status:'processing',status_detail:'processing'};
  }else if(scenario==='terminal'){
    // A terminal tag without the financial proof required to close the hold is not payable either.
    observation={status:'canceled',status_detail:'expired'};
  }
  if(scenario==='ready'||scenario==='invalid')observation={};
  await run();applied=true;reconcileCalls++;await check(scenario==='ready');
  const replay=await api.post(b,key);
  assert.equal(replay.status,200);assert.equal(replay.json.operationId,before.id);
  if(scenario==='ready')assert.deepEqual(await api.post(b,randomUUID(),offer.offerVersion),{status:409,json:{error:'PET_SLOT_UNAVAILABLE'}});
  assert.equal((await turnos(b)).length,1);assert.equal((await ops(b)).length,1);
  assert.equal(create.mock.callCount(),1);assert.equal(recover.mock.callCount(),reconcileCalls);
});
}
