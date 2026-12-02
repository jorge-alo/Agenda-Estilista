import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import * as bookingPolicy from '../payments/booking.policy';
import * as financialRuntime from '../payments/financial.runtime';
import * as receiptService from '../payments/receipt.service';
import { orderPayloadHash } from '../payments/orders.gateway';
import type { BookingOperationReceipt } from '../payments/receipt';
import type { OAuthMetadataReceiver } from '../../mercadopago/oauth/oauth.metadata';
import { selectPrivateRolloutFixture } from '../shared/rolloutScope.test-support';
import { admin, body, call, counts, deferred, fixture as rawFixture, instrument, pool, post, publicSlots, q, record, rejected,
  session, useBookingHarness, type ApiResult, type Fixture } from './publicBooking.turnos.test-support';

useBookingHarness('pet-required');
const accounts: number[] = [];
let currentTest: TestContext;
async function fixture(){const f=await rawFixture();selectPrivateRolloutFixture(currentTest,f.localId);return f;}
afterEach(async () => {
  for (const id of accounts.splice(0)) await q('DELETE FROM mp_oauth_accounts WHERE id=?',[id]);
});
beforeEach(t => {
  if (!('mock' in t)) throw new Error('TEST_MOCKS_UNAVAILABLE');
  currentTest=t;
  Object.assign(process.env, { PET_BOOKING_MODE: 'required', PET_FINANCIAL_PROFILE: 'disabled',
    PET_FINANCIAL_RECONCILIATION_ENABLED: 'false' });
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.hostname, '127.0.0.1', 'REMOTE_HTTP_FORBIDDEN');
    return localFetch(input, init);
  });
});
function keyed(f: Fixture, key: string = randomUUID(), payload = body(f)) {
  return call(`/api/pet/public/${f.slug}/turnos`, { method: 'POST', headers: { 'Content-Type': 'application/json',
    Authorization: `Bearer ${f.secret}`, 'Idempotency-Key': key }, body: JSON.stringify(payload) });
}
function options(f: Fixture) {
  return call(`/api/pet/public/${f.slug}/mascotas/${f.mascotaId}/opciones-reserva`, { headers: { Authorization: `Bearer ${f.secret}` } });
}
function dto(result: ApiResult) { return result.data as BookingOperationReceipt; }
async function operations(f: Fixture) {
  return q<RowDataPacket[]>(`SELECT o.*,t.estado,t.pet_deposit_expires_at FROM pet_booking_operations o
    JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id WHERE o.local_id=?`, [f.localId]);
}
async function linked(f: Fixture): Promise<OAuthMetadataReceiver> {
  const applicationId = `8${Date.now()}${Math.floor(Math.random() * 100000)}`, sellerId = `77${f.localId}`;
  const account = await q<ResultSetHeader>(`INSERT INTO mp_oauth_accounts(application_id,environment,seller_id,credentials_ciphertext,
    scopes,credential_revision,credential_updated_at,expires_at,created_at) VALUES (?,'production',?,'FIXTURE_NOT_A_CREDENTIAL',
    'read write offline_access',1,UTC_TIMESTAMP(3),TIMESTAMPADD(DAY,1,UTC_TIMESTAMP(3)),UTC_TIMESTAMP(3))`, [applicationId,sellerId]);
  accounts.push(account.insertId);
  const binding = await q<ResultSetHeader>(`INSERT INTO mp_oauth_bindings(local_id,account_id,application_id,environment,connected_by,connected_at)
    VALUES (?,?,?,'production',1,UTC_TIMESTAMP(3))`, [f.localId,account.insertId,applicationId]);
  Object.assign(process.env, { MP_DEPOSITS_CLIENT_ID:applicationId, MP_DEPOSITS_ENVIRONMENT:'production',
    MP_DEPOSITS_LOCAL_SANDBOX:'true', NODE_ENV:'test', DB_HOST:'127.0.0.1', DB_PORT:'3307', DB_NAME:'agenda_db',
    PET_FINANCIAL_PROFILE:'local_test', PET_FINANCIAL_LOCAL_ID:String(f.localId), PET_FINANCIAL_LOCAL_BINDING_ID:String(binding.insertId),
    PET_FINANCIAL_LOCAL_SELLER_ID:sellerId });
  await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='5000.00' WHERE id=?", [f.localId]);
  return { applicationId,environment:'production',sellerId,accountId:account.insertId,bindingId:binding.insertId };
}
async function readyFixture(t: TestContext) {
  const f = await fixture(), receiver = await linked(f);
  // Only the closed admission seam is substituted. Transaction/SQL/HTTP receipt paths remain real.
  t.mock.method(bookingPolicy, 'readDepositIntegration', async () => ({mpConfigured:true,readiness:'ready' as const,receiver,payloadProfile:'local_test' as const}));
  process.env.FRONTEND_URL = 'https://fixture.test';
  return { f, receiver };
}
function dispatcher(t: TestContext, action: (localId: number, operationId: string) => Promise<{status:'uncertain'|'ready'}>) {
  t.mock.method(financialRuntime, 'createPetFinancialRuntime', () => ({dispatcher:{dispatchCreation:action},
    reconciler:{runCycle:async () => { throw new Error('SCHEDULER_FORBIDDEN'); }}}));
}

test('required: missing key fails before a creation transaction; invalid key/body cannot create or fall back', async t => {
  const f = await fixture(); let transactions = 0;
  instrument(t, connection => { const begin = connection.beginTransaction.bind(connection);
    t.mock.method(connection, 'beginTransaction', async () => { transactions++; await begin(); }); });
  rejected(await post(f),400,'PET_BOOKING_CLIENT_OUTDATED');
  rejected(await keyed(f,'bad'),400,'PET_IDEMPOTENCY_KEY_INVALID');
  rejected(await keyed(f,randomUUID(),body(f,{amount:'1.00'})),400,'PET_BOOKING_INVALID');
  assert.equal(transactions,0); assert.deepEqual(await counts(f),{turnos:0,extras:0}); assert.equal((await operations(f)).length,0);
});

test('required without deposit: capabilities and idempotent active booking stay free; manual admin remains active', async t => {
  const f = await fixture(), key = randomUUID(); let financial = 0;
  dispatcher(t, async () => { financial++; return {status:'uncertain'}; });
  const caps = record(await options(f));
  assert.deepEqual(caps.bookingContract,{version:1,idempotencyRequired:true});
  assert.deepEqual(caps.deposit,{required:false,amount:null,currency:'ARS',available:true});
  const first = await keyed(f,key), replay = await keyed(f,key);
  assert.equal(first.status,201); assert.equal(replay.status,200); assert.equal(dto(first).estado,'activo');
  assert.equal(dto(replay).operationId,dto(first).operationId); assert.equal(dto(first).deposit.required,false);
  await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='7500.00' WHERE id=?",[f.localId]);
  const manual = await admin(f,body(f,{hora:'12:00'})); assert.equal(manual.status,201); assert.equal(record(manual).estado,'activo');
  assert.equal((await operations(f)).length,1); assert.equal(financial,0);
});

test('required: effective closed policy publishes unavailable and rejects enabled deposit without free booking', async () => {
  const f = await fixture(), receiver = await linked(f);
  const caps = record(await options(f));
  assert.deepEqual(caps.bookingContract,{version:1,idempotencyRequired:true});
  assert.deepEqual(caps.deposit,{required:true,amount:'5000.00',currency:'ARS',available:false});
  const integration = await bookingPolicy.readDepositIntegration(pool,f.localId);
  assert.equal(integration.mpConfigured,true); assert.equal(integration.readiness,'integration_unavailable');
  assert.equal(integration.receiver?.bindingId,receiver.bindingId);
  rejected(await keyed(f),409,'PET_DEPOSIT_NOT_READY');
  assert.deepEqual(await counts(f),{turnos:0,extras:0}); assert.equal((await operations(f)).length,0);
});

test('required: missing/disconnected OAuth cannot fall back to manual/global token or ignore the deposit', async () => {
  const f = await fixture(), receiver = await linked(f);
  await q('UPDATE mp_oauth_bindings SET disconnected_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[receiver.bindingId,f.localId]);
  await q("UPDATE locales SET mp_access_token='FIXTURE_MANUAL_IGNORED' WHERE id=?",[f.localId]);
  rejected(await keyed(f),409,'PET_DEPOSIT_NOT_READY');
  assert.deepEqual((await options(f)).status,200); assert.equal((await operations(f)).length,0);
});

test('invalid booking mode fails closed; pilot_compatible preserves headerless and keyed free bookings with flag enabled', async () => {
  const f = await fixture(); await linked(f);
  process.env.PET_BOOKING_MODE = 'invalid';
  rejected(await keyed(f),409,'PET_DEPOSIT_NOT_READY'); rejected(await options(f),409,'PET_DEPOSIT_NOT_READY');
  process.env.PET_BOOKING_MODE = 'pilot_compatible';
  const caps = record(await options(f));
  assert.deepEqual(caps.bookingContract,{version:1,idempotencyRequired:false});
  assert.deepEqual(caps.deposit,{required:false,amount:null,currency:'ARS',available:true});
  assert.equal((await post(f)).status,201);
  const free = await keyed(f,randomUUID(),body(f,{hora:'12:00'}));
  assert.equal(free.status,201); assert.equal(dto(free).deposit.required,false); assert.equal(dto(free).estado,'activo');
});

test('deposit preparation: atomic pending hold/extras/receiver/payload; dispatch sees committed rows and released connection', async t => {
  const {f,receiver} = await readyFixture(t); let released = false, committed = false;
  instrument(t, connection => {
    const release = connection.release.bind(connection), commit = connection.commit.bind(connection);
    t.mock.method(connection,'commit',async () => { await commit(); committed = true; });
    t.mock.method(connection,'release',() => { released = true; release(); });
  });
  const observed: {localId:number;operationId:string;released:boolean;committed:boolean;count:number}[] = [];
  dispatcher(t,async (localId,operationId) => { const rows = await operations(f);
    observed.push({localId,operationId,released,committed,count:rows.length}); return {status:'uncertain'}; });
  const first = await keyed(f,randomUUID(),body(f,{extraIds:f.extraIds})), receipt = dto(first);
  assert.equal(first.status,201); assert.equal(first.noStore,true); assert.equal(receipt.estado,'pendiente_pago');
  assert.equal(receipt.deposit.amount,'5000.00'); assert.equal(receipt.deposit.paymentStatus,'none');
  assert.equal(receipt.checkout.status,'generating'); assert.equal(receipt.checkout.url,null);
  assert.equal(Date.parse(receipt.deposit.expiresAt!) - Date.parse(receipt.createdAt),900000);
  assert.deepEqual(await counts(f),{turnos:1,extras:2});
  const [op] = await operations(f);
  assert.equal(op.binding_id,receiver.bindingId); assert.equal(op.account_id,receiver.accountId); assert.equal(op.seller_id,receiver.sellerId);
  assert.equal(op.application_id,receiver.applicationId); assert.equal(op.environment,receiver.environment);
  assert.equal(op.external_reference,receipt.operationId); assert.match(op.mp_idempotency_key,/^[0-9a-f-]{36}$/);
  assert.ok(Buffer.isBuffer(op.order_payload_hash) && orderPayloadHash(op.order_payload).equals(op.order_payload_hash));
  const payload = JSON.parse(op.order_payload) as Record<string,unknown>;
  assert.equal(payload.total_amount,'5000.00'); assert.equal(payload.external_reference,receipt.operationId); assert.equal(payload.expiration_time,'PT15M');
  assert.deepEqual((payload.config as {payment_method:{not_allowed_types:string[]}}).payment_method.not_allowed_types,['ticket']);
  assert.equal(op.create_admitted_at,null); assert.equal(op.order_id,null); assert.ok(op.next_reconcile_at);
  assert.deepEqual(observed,[{localId:f.localId,operationId:receipt.operationId,released:true,committed:true,count:1}]);
  assert.ok(!JSON.stringify(receipt).includes(receiver.sellerId));
  const slots = record(await publicSlots(f)).slots as {horaInicio:string}[];
  assert.ok(slots.length > 0); assert.ok(!slots.some(slot => slot.horaInicio === '10:00'));
});

test('deposit replay preserves original operation/amount/deadline through policy, eligibility and session changes without redispatch', async t => {
  const {f} = await readyFixture(t), key = randomUUID(); let dispatches = 0;
  dispatcher(t,async () => { dispatches++; return {status:'uncertain'}; });
  const first = dto(await keyed(f,key));
  await q("UPDATE locales SET pet_deposit_amount='7500.00',pet_deposit_enabled=0,suscripcion_vencimiento='2000-01-01' WHERE id=?",[f.localId]);
  await q('UPDATE mascotas SET reserva_online_habilitada=0 WHERE id=? AND local_id=?',[f.mascotaId,f.localId]);
  await q('DELETE FROM mascota_clientes WHERE local_id=? AND mascota_id=?',[f.localId,f.mascotaId]);
  const fresh = {...f,...await session(f.localId,f.clienteId)};
  const replay = await keyed(fresh,key);
  assert.equal(replay.status,200); assert.equal(dto(replay).operationId,first.operationId); assert.equal(dto(replay).createdAt,first.createdAt);
  assert.deepEqual(dto(replay).deposit,first.deposit); assert.equal(dispatches,1);
  rejected(await keyed(fresh,key,body(fresh,{hora:'12:00'})),409,'PET_IDEMPOTENCY_CONFLICT');
  assert.deepEqual(await counts(f),{turnos:1,extras:0});
});

test('deposit uncertainty: concurrent same key returns committed generating receipt while first dispatch is in flight', async t => {
  const {f} = await readyFixture(t), key = randomUUID(), entered = deferred(), finish = deferred(); let dispatches = 0;
  dispatcher(t,async () => { dispatches++; entered.resolve(); await finish.promise; return {status:'uncertain'}; });
  const firstRequest = keyed(f,key); await entered.promise;
  let replay: ApiResult;
  try {
    replay = await keyed(f,key); assert.equal(replay.status,200); assert.equal(dto(replay).checkout.status,'generating');
    rejected(await keyed(f,randomUUID()),409,'PET_SLOT_UNAVAILABLE');
  } finally { finish.resolve(); }
  const first = await firstRequest;
  assert.equal(first.status,201); assert.equal(dto(replay!).operationId,dto(first).operationId); assert.equal(dispatches,1);
  assert.equal((await operations(f)).length,1);
});

test('deposit operation insert failure rolls back turn/extras and does not consume key; retry creates once', async t => {
  const {f} = await readyFixture(t), key = randomUUID(); let fail = true, dispatches = 0;
  dispatcher(t,async () => { dispatches++; return {status:'uncertain'}; });
  instrument(t,connection => { const query = connection.query.bind(connection);
    connection.query = (async (sql:string,values?:unknown[]) => {
      if (fail && sql.includes('INSERT INTO pet_booking_operations')) { fail = false; throw new Error('FIXTURE_INSERT_FAILURE'); }
      return query(sql,values);
    }) as PoolConnection['query']; });
  rejected(await keyed(f,key,body(f,{extraIds:f.extraIds})),500,'INTERNAL_SERVER_ERROR');
  assert.deepEqual(await counts(f),{turnos:0,extras:0}); assert.equal((await operations(f)).length,0); assert.equal(dispatches,0);
  assert.equal((await keyed(f,key)).status,201); assert.equal(dispatches,1);
});

test('deposit final session check rolls back pending hold and operation before dispatch', async t => {
  const {f} = await readyFixture(t); let dispatches = 0;
  dispatcher(t,async () => { dispatches++; return {status:'uncertain'}; });
  instrument(t,connection => { const query = connection.query.bind(connection);
    connection.query = (async (sql:string,values?:unknown[]) => { const result = await query(sql,values);
      if (sql.includes('INSERT INTO pet_booking_operations')) await query('UPDATE pet_client_sessions SET expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE id=? AND local_id=?',[f.sessionId,f.localId]);
      return result;
    }) as PoolConnection['query']; });
  rejected(await keyed(f),401,'PET_SESSION_INVALID'); assert.deepEqual(await counts(f),{turnos:0,extras:0});
  assert.equal((await operations(f)).length,0); assert.equal(dispatches,0);
});

test('deposit commit ACK loss recovers same durable operation by replay without another dispatch', async t => {
  const {f} = await readyFixture(t), key = randomUUID(); let fail = true, dispatches = 0;
  dispatcher(t,async () => { dispatches++; return {status:'uncertain'}; });
  instrument(t,connection => { const commit = connection.commit.bind(connection);
    t.mock.method(connection,'commit',async () => { await commit(); if (fail) { fail = false; throw new Error('FIXTURE_COMMIT_ACK_LOST'); } }); });
  rejected(await keyed(f,key),500,'INTERNAL_SERVER_ERROR');
  const [op] = await operations(f); assert.ok(op); assert.equal(dispatches,0);
  const replay = await keyed(f,key); assert.equal(replay.status,200); assert.equal(dto(replay).operationId,op.id);
  assert.equal(dto(replay).checkout.status,'generating'); assert.equal(dispatches,0); assert.equal((await operations(f)).length,1);
});

test('deposit post-commit dispatcher failure still returns 201 and local receipt/key recover the same operation', async t => {
  const {f} = await readyFixture(t), key = randomUUID(); let dispatches = 0;
  dispatcher(t,async () => { dispatches++; throw new Error('FIXTURE_POST_COMMIT_FAILURE'); });
  const first = await keyed(f,key); assert.equal(first.status,201); assert.equal(dto(first).checkout.status,'generating');
  assert.equal(dto(first).checkout.code,'PET_CHECKOUT_UNAVAILABLE');
  const get = await call(`/api/pet/public/${f.slug}/reservas/${dto(first).operationId}`,{headers:{Authorization:`Bearer ${f.secret}`}});
  assert.equal(get.status,200); assert.equal(dto(get).operationId,dto(first).operationId);
  const replay = await keyed(f,key); assert.equal(replay.status,200); assert.equal(dto(replay).operationId,dto(first).operationId);
  assert.equal(dispatches,1); assert.equal((await operations(f)).length,1);
});

test('deposit post-commit read failure retains known 201 snapshot; replay recovers without dispatch', async t => {
  const {f} = await readyFixture(t), key = randomUUID(); let dispatches = 0;
  dispatcher(t,async () => { dispatches++; return {status:'uncertain'}; });
  t.mock.method(receiptService,'getOwnBookingReceipt',async () => { throw new Error('FIXTURE_READ_FAILURE'); });
  const first = await keyed(f,key); assert.equal(first.status,201); assert.equal(dto(first).checkout.url,null);
  assert.equal(dto(first).checkout.code,'PET_PAYMENT_VERIFICATION_DELAYED');
  const replay = await keyed(f,key); assert.equal(replay.status,200); assert.equal(dto(replay).operationId,dto(first).operationId); assert.equal(dispatches,1);
});

test('deposit post-commit response rechecks cancellation before exposing an otherwise valid checkout URL', async t => {
  const {f} = await readyFixture(t);
  dispatcher(t,async (_localId,id) => {
    await q("UPDATE turnos SET estado='cancelado' WHERE local_id=?",[f.localId]);
    await q(`UPDATE pet_booking_operations SET checkout_state='ready',checkout_url='https://www.mercadopago.com.ar/checkout/test',
      cancellation_reason='admin',create_admitted_at=created_at,order_id=? WHERE id=? AND local_id=?`,[`ORD_${id}`,id,f.localId]);
    return {status:'ready'};
  });
  const result = await keyed(f); assert.equal(result.status,201); assert.equal(dto(result).estado,'cancelado');
  assert.equal(dto(result).checkout.status,'closed'); assert.equal(dto(result).checkout.url,null);
});

test('deposit preparation does not bypass HTTPS payload requirement or commit after a known expired deadline', async t => {
  const {f} = await readyFixture(t); let dispatches = 0;
  dispatcher(t,async () => { dispatches++; return {status:'uncertain'}; });
  process.env.FRONTEND_URL = 'http://localhost:5173';
  rejected(await keyed(f),409,'PET_DEPOSIT_NOT_READY'); assert.equal((await operations(f)).length,0);
  process.env.FRONTEND_URL = 'https://fixture.test';
  instrument(t,connection => { const query = connection.query.bind(connection);
    connection.query = (async (sql:string,values?:unknown[]) => {
      if (sql.includes('AS live') && sql.includes('CAST(? AS DATETIME(3))')) return [[{live:0}],[]];
      return query(sql,values);
    }) as PoolConnection['query']; });
  rejected(await keyed(f),409,'PET_DEPOSIT_NOT_READY'); assert.deepEqual(await counts(f),{turnos:0,extras:0});
  assert.equal((await operations(f)).length,0); assert.equal(dispatches,0);
});
