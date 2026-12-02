import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, test, type TestContext } from 'node:test';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { obtenerOpcionesReserva } from './publicBooking.service';
import { crearTurnoPetDesdeSesion, crearTurnoPetIdempotenteDesdeSesion } from '../turnos/turnos.service';
import { BookingOperationError } from '../payments/bookingOperation';
import { selectPrivateRolloutFixture } from '../shared/rolloutScope.test-support';
import { admin, body, call, context, counts, fixture, instrument, post, q, record, session,
  useBookingHarness, type Fixture } from './publicBooking.turnos.test-support';

useBookingHarness('production-pilot-isolation');
beforeEach(t=>{
  if(!('mock' in t))throw new Error('TEST_MOCKS_UNAVAILABLE');
  const localFetch=globalThis.fetch;
  t.mock.method(globalThis,'fetch',(input:string|URL|Request,init?:RequestInit)=>{
    assert.equal(new URL(input instanceof Request?input.url:String(input)).hostname,'127.0.0.1','REMOTE_HTTP_FORBIDDEN');
    return localFetch(input,init);
  });
  process.env.PET_BOOKING_MODE='pilot_compatible';
  process.env.PET_FINANCIAL_PROFILE='disabled';
});
function configure(f:Fixture){
  Object.assign(process.env,{NODE_ENV:'production',PET_FINANCIAL_PROFILE:'production_pilot',MP_DEPOSITS_LOCAL_SANDBOX:'false',
    MP_DEPOSITS_CLIENT_ID:'456',MP_DEPOSITS_ENVIRONMENT:'production',PET_BOOKING_MODE:'pilot_compatible',
    PET_FINANCIAL_PILOT_LOCAL_ID:String(f.localId),PET_FINANCIAL_PILOT_CLIENT_ID:String(f.clienteId),
    PET_FINANCIAL_PILOT_BINDING_ID:'12',PET_FINANCIAL_PILOT_SELLER_ID:'123',PET_FINANCIAL_PILOT_AMOUNT:'1.00',
    PET_FINANCIAL_PILOT_STARTS_AT:'2000-01-01T00:00:00.000Z',PET_FINANCIAL_PILOT_ENDS_AT:'2099-01-01T00:00:00.000Z',
    PET_FINANCIAL_PILOT_CREATION_ENABLED:'false',PET_FINANCIAL_RECONCILIATION_ENABLED:'false',PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'false'});
}
function projectPrivateFixtureAsPelu2(t:TestContext,f:Fixture){
  instrument(t,connection=>{
    const query=connection.query.bind(connection);
    t.mock.method(connection,'query',(async(sql:string,values?:unknown[])=>{
      const result=await query(sql,values);
      if(sql.includes('pet_concurrent_capacity, activo, slug, pet_deposit_enabled')&&values?.[0]===f.localId){
        return [(result[0] as RowDataPacket[]).map(row=>({...row,slug:'pelu2'})),result[1]];
      }
      return result;
    }) as PoolConnection['query']);
  });
}
const options=(f:Fixture)=>call(`/api/pet/public/${f.slug}/mascotas/${f.mascotaId}/opciones-reserva`,{
  headers:{Authorization:`Bearer ${f.secret}`}});

test('production pilot: other PET local retains identical options/UI contract and headerless active booking despite saved deposit',async()=>{
  const pilot=await fixture(),other=await fixture();
  await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='7500.00' WHERE id=?",[other.localId]);
  const before=await options(other);configure(pilot);const after=await options(other);
  assert.equal(after.status,200);assert.deepEqual(after.data,before.data);
  assert.ok(!('deposit' in record(after)));
  assert.ok(!('bookingContract' in record(after)));
  const created=await post(other);assert.equal(created.status,201);assert.equal(record(created).estado,'activo');
  assert.ok(!('operationId' in record(created)));
  const [financial]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM pet_booking_operations WHERE local_id=? AND deposit_required=1',[other.localId]);
  assert.equal(Number(financial.n),0);
});

test('production pilot: another authenticated customer of pelu2 keeps the free interface and cannot initiate pilot charges',async t=>{
  const f=await fixture();
  selectPrivateRolloutFixture(t,f.localId);
  const client=await q<ResultSetHeader>("INSERT INTO clientes(local_id,nombre,telefono) VALUES (?,'Private fixture','1123452001')",[f.localId]);
  await q('INSERT INTO mascota_clientes(local_id,mascota_id,cliente_id) VALUES (?,?,?)',[f.localId,f.mascotaId,client.insertId]);
  const other={...f,clienteId:client.insertId,...await session(f.localId,client.insertId)};
  const before=await obtenerOpcionesReserva(other.localId,other.clienteId,other.mascotaId,'pelu2');
  configure(f);projectPrivateFixtureAsPelu2(t,f);
  await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='1.00' WHERE id=?",[f.localId]);
  const after=await obtenerOpcionesReserva(other.localId,other.clienteId,other.mascotaId,'pelu2');
  assert.deepEqual(after,before);
  const turn=await crearTurnoPetDesdeSesion(context(other),'pelu2',body(other));assert.equal(turn.estado,'activo');
  const [financial]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM pet_booking_operations WHERE local_id=? AND deposit_required=1',[f.localId]);
  assert.equal(Number(financial.n),0);
});

test('production pilot: authorized cohort sees fixed/unavailable deposit; no key or predeploy pending cannot create a free or paid booking',async t=>{
  const f=await fixture();configure(f);projectPrivateFixtureAsPelu2(t,f);
  selectPrivateRolloutFixture(t,f.localId);
  const caps=await obtenerOpcionesReserva(f.localId,f.clienteId,f.mascotaId,'pelu2');
  assert.deepEqual(caps.bookingContract,{version:1,idempotencyRequired:true});
  assert.deepEqual(caps.deposit,{required:true,amount:'1.00',currency:'ARS',available:false});
  const code=(value:string)=>(error:unknown)=>error instanceof BookingOperationError&&error.code===value;
  await assert.rejects(crearTurnoPetDesdeSesion(context(f),'pelu2',body(f)),code('PET_BOOKING_CLIENT_OUTDATED'));
  await assert.rejects(crearTurnoPetIdempotenteDesdeSesion(context(f),'pelu2',body(f),randomUUID()),code('PET_DEPOSIT_NOT_READY'));
  assert.deepEqual(await counts(f),{turnos:0,extras:0});
  // ADMIN is outside the public pilot and continues its current no-payment flow.
  const manual=await admin(f);assert.equal(manual.status,201);assert.equal(record(manual).estado,'activo');
});

test('production pilot: BEAUTY public local response is byte-for-byte equivalent at DTO level',async()=>{
  const pilot=await fixture(),beauty=await fixture();
  await q("UPDATE locales SET business_type='BEAUTY' WHERE id=?",[beauty.localId]);
  const route=`/api/public/local/${beauty.slug}`,before=await call(route);configure(pilot);const after=await call(route);
  assert.equal(before.status,200);assert.deepEqual(after,before);
});
