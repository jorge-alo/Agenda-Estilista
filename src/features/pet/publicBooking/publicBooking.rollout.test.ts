import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import jwt from 'jsonwebtoken';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { crearTurnoPetIdempotenteDesdeSesion } from '../turnos/turnos.service';
import { BookingOperationError } from '../payments/bookingOperation';
import * as rollout from '../shared/rolloutScope';
import { selectPrivateRolloutFixture } from '../shared/rolloutScope.test-support';
import { admin, body, call, context, counts, fixture, instrument, q, record, useBookingHarness, type Fixture } from './publicBooking.turnos.test-support';

useBookingHarness('rollout-stage1');
const accounts: number[] = [];
beforeEach(t => {
  assert.ok('mock' in t);
  Object.assign(process.env, { NODE_ENV:'test',PET_FINANCIAL_PROFILE:'disabled',PET_BOOKING_MODE:'pilot_compatible',
    PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'false',PET_FINANCIAL_LOCAL_QUERY_ENABLED:'false',
    PET_FINANCIAL_RECONCILIATION_ENABLED:'false',PET_FINANCIAL_PILOT_CREATION_ENABLED:'false' });
  delete process.env.PET_FINANCIAL_PILOT_LOCAL_ID;
  delete process.env.MP_DEPOSITS_CLIENT_ID;
  delete process.env.MP_DEPOSITS_ENVIRONMENT;
  const localFetch=globalThis.fetch;
  t.mock.method(globalThis,'fetch',(input:string|URL|Request,init?:RequestInit)=>{
    assert.equal(new URL(input instanceof Request?input.url:String(input)).hostname,'127.0.0.1','REMOTE_HTTP_FORBIDDEN');
    return localFetch(input,init);
  });
});
afterEach(async()=>{for(const id of accounts.splice(0))await q('DELETE FROM mp_oauth_accounts WHERE id=?',[id]);});

const options=(f:Fixture)=>call(`/api/pet/public/${f.slug}/mascotas/${f.mascotaId}/opciones-reserva`,{
  headers:{Authorization:`Bearer ${f.secret}`}});
const me=(f:Fixture)=>call(`/api/pet/public/${f.slug}/session/me`,{headers:{Authorization:`Bearer ${f.secret}`}});
function post(f:Fixture,key?:string,hora='10:00'){
  return call(`/api/pet/public/${f.slug}/turnos`,{method:'POST',headers:{Authorization:`Bearer ${f.secret}`,
    'Content-Type':'application/json',...(key===undefined?{}:{'Idempotency-Key':key})},body:JSON.stringify(body(f,{hora}))});
}
async function operationCount(f:Fixture){
  const [row]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM pet_booking_operations WHERE local_id=?',[f.localId]);
  return Number(row.n);
}
function settings(f:Fixture,write?:{pet_deposit_enabled:boolean;pet_deposit_amount:string|null}){
  const token=jwt.sign({localId:f.localId,userId:1,rol:'admin'},'PET12E_TEST_ONLY',{expiresIn:'1m'});
  return call('/api/pet/admin/payments/settings',{method:write?'PUT':'GET',headers:{Authorization:`Bearer ${token}`,
    ...(write?{'Content-Type':'application/json'}:{})},...(write?{body:JSON.stringify(write)}:{})});
}

test('stage1: without rollout identity, legacy options/me/header handling stay unchanged and create no operations',async()=>{
  const f=await fixture();
  assert.deepEqual(Object.keys(record(await options(f))).sort(),['extras','servicios']);
  assert.deepEqual(record(await me(f)).cliente,{nombre:'PET12E Ana'});
  for(const [key,hora] of [[undefined,'09:00'],[randomUUID(),'10:00'],['invalid-key','11:00']] as const){
    const created=await post(f,key,hora);assert.equal(created.status,201);assert.equal(created.noStore,true);
    assert.deepEqual(record(created),{id:record(created).id,fecha:body(f).fecha,hora,horaFin:`${Number(hora.slice(0,2))+1}:00`,estado:'activo'});
  }
  assert.equal(await operationCount(f),0);
});

test('stage1: configured ID with wrong persisted slug cannot enroll public, session or settings contracts',async()=>{
  const f=await fixture();process.env.PET_FINANCIAL_PILOT_LOCAL_ID=String(f.localId);
  await q("UPDATE locales SET mp_access_token='FIXTURE_MANUAL' WHERE id=?",[f.localId]);
  assert.deepEqual(Object.keys(record(await options(f))).sort(),['extras','servicios']);
  assert.deepEqual(record(await me(f)).cliente,{nombre:'PET12E Ana'});
  assert.deepEqual(record(await settings(f)),{pet_deposit_enabled:false,pet_deposit_amount:null,currency:'ARS',mpConfigured:true});
  assert.equal((await post(f,'invalid-key')).status,201);assert.equal(await operationCount(f),0);
});

test('stage1: only private pelu2 projection advertises v1 and client ID; another PET stays legacy despite required global mode',async t=>{
  const target=await fixture(),other=await fixture();selectPrivateRolloutFixture(t,target.localId);
  process.env.PET_BOOKING_MODE='required';
  const selected=record(await options(target));assert.deepEqual(selected.bookingContract,{version:1,idempotencyRequired:true});
  assert.deepEqual(record(await me(target)).cliente,{id:target.clienteId,nombre:'PET12E Ana'});
  assert.deepEqual(Object.keys(record(await options(other))).sort(),['extras','servicios']);
  assert.deepEqual(record(await me(other)).cliente,{nombre:'PET12E Ana'});
  const legacy=await post(other,'invalid-key');assert.equal(legacy.status,201);assert.equal(record(legacy).estado,'activo');
  assert.equal(await operationCount(other),0);
});

test('stage1: selected local with saved deposit and all gates OFF creates only a free idempotent operation',async t=>{
  const f=await fixture();selectPrivateRolloutFixture(t,f.localId);
  await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='5000.00' WHERE id=?",[f.localId]);
  const caps=record(await options(f));assert.deepEqual(caps.bookingContract,{version:1,idempotencyRequired:false});
  assert.deepEqual(caps.deposit,{required:false,amount:null,currency:'ARS',available:true});
  const key=randomUUID(),first=await post(f,key),again=await post(f,key);
  assert.equal(first.status,201);assert.equal(again.status,200);
  assert.equal(record(first).operationId,record(again).operationId);assert.equal(record(first).estado,'activo');
  assert.equal(await operationCount(f),1);assert.deepEqual(await counts(f),{turnos:1,extras:0});
  const [row]=await q<RowDataPacket[]>(`SELECT deposit_required,amount,account_id,binding_id,order_id,create_admitted_at,
    next_reconcile_at FROM pet_booking_operations WHERE local_id=?`,[f.localId]);
  assert.deepEqual({...row},{deposit_required:0,amount:null,account_id:null,binding_id:null,order_id:null,create_admitted_at:null,next_reconcile_at:null});
});

test('stage1: selected local keeps headerless legacy booking and rejects malformed v1 header without creating',async t=>{
  const f=await fixture();selectPrivateRolloutFixture(t,f.localId);
  assert.equal((await post(f,'invalid-key')).status,400);assert.deepEqual(await counts(f),{turnos:0,extras:0});
  const created=await post(f);assert.equal(created.status,201);assert.ok(!('operationId' in record(created)));
  assert.equal(await operationCount(f),0);
});

test('stage1: direct keyed core cannot opt another tenant in, and locked local identity is rechecked',async t=>{
  const f=await fixture(),other=await fixture();process.env.PET_FINANCIAL_PILOT_LOCAL_ID=String(f.localId);
  let transactions=0;
  instrument(t,connection=>{const begin=connection.beginTransaction.bind(connection);
    t.mock.method(connection,'beginTransaction',async()=>{transactions++;await begin();});});
  const blocked=(error:unknown)=>error instanceof BookingOperationError&&error.code==='PET_RESERVATION_NOT_FOUND';
  await assert.rejects(crearTurnoPetIdempotenteDesdeSesion(context(other),'pelu2',body(other),randomUUID()),blocked);
  await assert.rejects(crearTurnoPetIdempotenteDesdeSesion(context(other),'pelu2',body(other),''),blocked);
  assert.equal(transactions,0);
  const matches=rollout.isPetRolloutLocal;
  t.mock.method(rollout,'isPetRolloutLocal',(local:Parameters<typeof matches>[0],env=process.env)=>
    !!local&&!('pet_concurrent_capacity' in local)&&matches({...local,slug:'pelu2'},env));
  await assert.rejects(crearTurnoPetIdempotenteDesdeSesion(context(f),f.slug,body(f),randomUUID()),blocked);
  assert.equal(transactions,1);assert.deepEqual(await counts(f),{turnos:0,extras:0});assert.equal(await operationCount(f),0);
});

test('stage1: another PET retains manual settings, amount/disable contract and does not fall back to OAuth',async t=>{
  const target=await fixture(),other=await fixture();selectPrivateRolloutFixture(t,target.localId);
  const write={pet_deposit_enabled:true,pet_deposit_amount:'7500.50'};
  assert.equal((await settings(other,write)).status,409);
  await q("UPDATE locales SET mp_access_token='FIXTURE_MANUAL' WHERE id=?",[other.localId]);
  const saved=await settings(other,write);assert.equal(saved.status,200);assert.equal(saved.noStore,true);
  assert.deepEqual(record(saved),{...write,currency:'ARS',mpConfigured:true});
  assert.deepEqual(record(await settings(other)),record(saved));
  const disabled=await settings(other,{...write,pet_deposit_enabled:false});
  assert.deepEqual(record(disabled),{...write,pet_deposit_enabled:false,currency:'ARS',mpConfigured:true});
  assert.equal(await operationCount(other),0);
});

test('stage1: selected local requires its own OAuth link, never the manual token, and reports money unavailable',async t=>{
  const f=await fixture();selectPrivateRolloutFixture(t,f.localId);
  await q("UPDATE locales SET mp_access_token='FIXTURE_MANUAL' WHERE id=?",[f.localId]);
  const write={pet_deposit_enabled:true,pet_deposit_amount:'5000.00'};
  assert.equal((await settings(f,write)).status,409);
  assert.deepEqual(record(await settings(f)),{pet_deposit_enabled:false,pet_deposit_amount:null,currency:'ARS',
    mpConfigured:false,depositReadiness:'integration_unavailable', commercial:{version:1,connection:'unknown',
      credentialStatus:'unknown_or_review',serviceAvailable:false,effectiveStatus:'temporarily_unavailable'}});
  const app=`8${Date.now()}`,seller=`77${f.localId}`;
  const account=await q<ResultSetHeader>(`INSERT INTO mp_oauth_accounts(application_id,environment,seller_id,credentials_ciphertext,
    scopes,credential_revision,credential_updated_at,expires_at,created_at) VALUES (?,'test',?,'FIXTURE_NOT_A_CREDENTIAL',
    'read write offline_access',1,UTC_TIMESTAMP(3),TIMESTAMPADD(DAY,1,UTC_TIMESTAMP(3)),UTC_TIMESTAMP(3))`,[app,seller]);
  accounts.push(account.insertId);
  await q("INSERT INTO mp_oauth_bindings(local_id,account_id,application_id,environment,connected_by,connected_at) VALUES (?,?,?,'test',1,UTC_TIMESTAMP(3))",
    [f.localId,account.insertId,app]);
  Object.assign(process.env,{MP_DEPOSITS_CLIENT_ID:app,MP_DEPOSITS_ENVIRONMENT:'test'});
  const saved=await settings(f,write);assert.equal(saved.status,200);
  assert.deepEqual(record(saved),{...write,currency:'ARS',mpConfigured:true,depositReadiness:'integration_unavailable',
    commercial:{version:1,connection:'linked',credentialStatus:'usable',serviceAvailable:false,effectiveStatus:'temporarily_unavailable'}});
  assert.equal(await operationCount(f),0);
});

test('stage1: configured BEAUTY cannot enroll; PET endpoints still reject and public BEAUTY DTO is unchanged',async()=>{
  const f=await fixture();await q("UPDATE locales SET business_type='BEAUTY' WHERE id=?",[f.localId]);
  const path=`/api/public/local/${f.slug}`,before=await call(path);
  process.env.PET_FINANCIAL_PILOT_LOCAL_ID=String(f.localId);
  assert.deepEqual(await call(path),before);assert.equal((await options(f)).status,401);
  assert.equal((await settings(f)).status,403);assert.equal((await admin(f)).status,403);
  assert.equal(await operationCount(f),0);
});
