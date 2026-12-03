import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { CredentialCipher } from '../../mercadopago/oauth/credentialCipher';
import { createMpOAuthStore } from '../../mercadopago/oauth/oauth.store';
import { createPetFinancialRuntime } from './financial.runtime';
import { buildLocalTestOrderPayload, orderPayloadHash } from './orders.gateway';
import { fixture, harness, operation, pool, q, response, state, type Fixture, type Operation } from './financial.test-support';
import { selectPrivateRolloutFixture } from '../shared/rolloutScope.test-support';
import { readDepositIntegration } from './booking.policy';

harness();
// Ephemeral fixture key only. Never loads or replaces the operator's keyring/configuration.
const key = randomBytes(32), cipher = new CredentialCipher('v1', new Map([['v1', key]]));
const store = createMpOAuthStore(pool, cipher);

async function localFixture(applicationId?: string, sellerId?: string) {
  const f = await fixture(applicationId, sellerId), ctx = { ...f.ctx, environment: 'production' as const };
  const [existing] = await q<RowDataPacket[]>('SELECT credential_revision FROM mp_oauth_accounts WHERE application_id=? AND environment=? AND seller_id=?',
    [ctx.applicationId, ctx.environment, f.grant.sellerId]);
  const binding = await store.saveVerifiedGrant(ctx, { ...f.grant, expectedRevision: Number(existing?.credential_revision ?? 0) });
  const production: Fixture = { ...f, ctx, accountId: binding.accountId, bindingId: binding.id,
    config: { ...f.config, environment: ctx.environment } };
  const env = { NODE_ENV: 'test', MP_DEPOSITS_LOCAL_SANDBOX: 'true', DB_HOST: '127.0.0.1', DB_PORT: '3307', DB_NAME: 'agenda_db',
    MP_DEPOSITS_CLIENT_ID: ctx.applicationId, MP_DEPOSITS_CLIENT_SECRET: 'fixture-only', MP_DEPOSITS_ENVIRONMENT: ctx.environment,
    MP_DEPOSITS_REDIRECT_URI: 'https://callback.test/api/mercadopago/oauth/callback', FRONTEND_URL: 'https://localhost:5173',
    CORS_ORIGINS:'https://localhost:5173',PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'true',PET_BOOKING_MODE:'pilot_compatible',
    MP_CREDENTIALS_ACTIVE_KEY_ID: 'v1', MP_CREDENTIALS_ENCRYPTION_KEY_V1: key.toString('base64'),
    PET_FINANCIAL_PROFILE: 'local_test', PET_FINANCIAL_LOCAL_ID: String(f.localId),
    PET_FINANCIAL_LOCAL_BINDING_ID: String(binding.id), PET_FINANCIAL_LOCAL_SELLER_ID: f.grant.sellerId };
  return { f: production, testFixture: f, env };
}
async function admitted(f: Fixture, op: Operation) {
  await q(`UPDATE pet_booking_operations SET order_id=?,create_admitted_at=created_at,checkout_state='ready',
    next_reconcile_at=UTC_TIMESTAMP(3),reconcile_generation=1 WHERE id=? AND local_id=?`, [`ORD_${op.id}`, op.id, f.localId]);
}
function composed(env: Readonly<Record<string, string | undefined>>, fetchImpl: typeof fetch,
  db: Pick<Pool, 'query' | 'getConnection'> = pool) {
  const runtime = createPetFinancialRuntime({ db, env, fetchImpl });
  assert.ok(runtime);
  return runtime;
}
function denyAuthorizationAfter(allowed: number): Pick<Pool, 'query' | 'getConnection'> {
  let checks = 0;
  const query = (async (sql: string, values?: unknown[]) => {
    if (sql.includes('SELECT o.id FROM pet_booking_operations o') && ++checks > allowed) return [[], []];
    return pool.query(sql, values);
  }) as Pool['query'];
  return { query, getConnection: pool.getConnection.bind(pool) };
}
function remoteOrder(f: Fixture, op: Operation) {
  return response(f, op, { last_updated_date: new Date().toISOString() });
}

test('shared runtime: construction and explicit dispatch never activate creation or perform I/O', async () => {
  const { f, env } = await localFixture(), op = await operation(f);
  env.PET_FINANCIAL_LOCAL_EXECUTION_ENABLED='false';
  let queries = 0, requests = 0;
  const query = (async (...args: Parameters<Pool['query']>) => { queries++; return pool.query(...args); }) as Pool['query'];
  const runtime = composed(env, async () => { requests++; throw new Error('NETWORK_FORBIDDEN'); },
    { query, getConnection: pool.getConnection.bind(pool) });
  assert.equal(queries, 0); assert.equal(requests, 0);
  assert.deepEqual(await runtime.dispatcher.dispatchCreation(f.localId, op.id), { status: 'disabled' });
  assert.equal(queries, 0); assert.equal(requests, 0);
  await runtime.reconciler.runCycle();
  assert.equal(requests, 0); assert.equal((await state(f, op)).create_admitted_at, null);
});

test('shared runtime: discovery excludes other locals, bindings, sellers, apps and environments before claims', async () => {
  const { f, env, testFixture } = await localFixture(), own = await operation(f);
  await admitted(f, own);
  const sameSeller = (await localFixture(f.ctx.applicationId, f.grant.sellerId)).f;
  const otherSeller = (await localFixture(f.ctx.applicationId, '7712346')).f;
  const otherApp = (await localFixture()).f;
  const others = await Promise.all([operation(sameSeller), operation(otherSeller), operation(otherApp), operation(testFixture)]);
  const owners = [sameSeller, otherSeller, otherApp, testFixture];
  for (let i = 0; i < others.length; i++) await admitted(owners[i], others[i]);
  await store.disconnectCurrentBinding(f.ctx);
  const replacement = await store.saveVerifiedGrant(f.ctx, { ...f.grant, expectedRevision: 2 });
  const replaced = { ...f, bindingId: replacement.id }, otherBinding = await operation(replaced);
  await admitted(replaced, otherBinding);
  const all = [...others, otherBinding], allOwners = [...owners, replaced];
  const versions = await Promise.all(all.map((op, i) => state(allOwners[i], op).then(row => row.version)));
  let requests = 0;
  const runtime = composed(env, async url => { requests++; assert.ok(String(url).endsWith(`/ORD_${own.id}`));
    return Response.json(remoteOrder(f, own)); });
  // Mutating the caller's configuration cannot widen the captured scope.
  env.PET_FINANCIAL_LOCAL_ID = String(otherSeller.localId);
  const result = await runtime.reconciler.runCycle(f.localId + 100000);
  assert.equal(result.locals, 1); assert.equal(result.processed, 1); assert.equal(requests, 1);
  for (let i = 0; i < all.length; i++) {
    const row = await state(allOwners[i], all[i]);
    assert.equal(row.version, versions[i]); assert.equal(row.claim_id, null); assert.equal(row.verified_at, null);
  }
});

test('review correction: local_test uses only its original tuple even if unrelated pilot configuration is present',async()=>{
  const {f,env}=await localFixture(),op=await operation(f);await admitted(f,op);
  const isolated={...env,PET_FINANCIAL_PILOT_LOCAL_ID:String(f.localId+1),PET_FINANCIAL_PILOT_SELLER_ID:'99887766'};
  let calls=0;
  const runtime=composed(isolated,async url=>{calls++;assert.ok(String(url).endsWith(`/ORD_${op.id}`));return Response.json(remoteOrder(f,op));});
  assert.deepEqual(await runtime.reconcileLocalOperation(op.id),{status:'processed'});
  assert.equal(calls,1);assert.ok((await state(f,op)).verified_at);
});

test('shared runtime: denied origin cannot read credentials or initiate refresh', async () => {
  const { f, env } = await localFixture(), op = await operation(f); await admitted(f, op);
  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?', [f.accountId]);
  let requests = 0;
  await composed(env, async () => { requests++; throw new Error('NETWORK_FORBIDDEN'); }, denyAuthorizationAfter(0)).reconciler.runCycle();
  assert.equal(requests, 0);
  const [journal] = await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM mp_oauth_operations WHERE financial_operation_id=? AND local_id=?', [op.id, f.localId]);
  assert.equal(Number(journal.n), 0);
});

test('shared runtime: locked claim rejects a stale candidate from another binding before any mutation', async () => {
  const { f, env } = await localFixture(), own = await operation(f);
  await store.disconnectCurrentBinding(f.ctx);
  const replacement = await store.saveVerifiedGrant(f.ctx, { ...f.grant, expectedRevision: 1 });
  const other = await operation({ ...f, bindingId: replacement.id });
  const before = await state(f, other);
  const query = (async (sql: string, values?: unknown[]) => {
    if (sql.includes('SELECT local_id,id FROM pet_booking_operations')) return [[{ local_id: f.localId, id: other.id }], []];
    return pool.query(sql, values);
  }) as Pool['query'];
  let requests = 0;
  const result = await composed(env, async () => { requests++; throw new Error('NETWORK_FORBIDDEN'); },
    { query, getConnection: pool.getConnection.bind(pool) }).reconciler.runCycle();
  assert.equal(result.locals, 1); assert.equal(result.deferred, 1); assert.equal(requests, 0);
  const after = await state(f, other);
  assert.equal(after.version, before.version); assert.equal(after.claim_id, null); assert.equal(after.last_attempt_at, null);
  assert.equal((await state(f, own)).create_admitted_at, null);
});

test('shared runtime: authorization is rechecked after OAuth dispatch, before refresh HTTP', async () => {
  const { f, env } = await localFixture(), op = await operation(f); await admitted(f, op);
  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?', [f.accountId]);
  let requests = 0;
  await composed(env, async () => { requests++; throw new Error('NETWORK_FORBIDDEN'); }, denyAuthorizationAfter(1)).reconciler.runCycle();
  assert.equal(requests, 0);
  const [journal] = await q<RowDataPacket[]>('SELECT state FROM mp_oauth_operations WHERE financial_operation_id=? AND local_id=?', [op.id, f.localId]);
  assert.equal(journal.state, 'uncertain');
});

test('shared runtime: Orders GET boundary rechecks policy even after usable credential resolution', async () => {
  const { f, env } = await localFixture(), op = await operation(f); await admitted(f, op);
  let requests = 0;
  await composed(env, async () => { requests++; throw new Error('NETWORK_FORBIDDEN'); }, denyAuthorizationAfter(1)).reconciler.runCycle();
  assert.equal(requests, 0); assert.equal((await state(f, op)).verified_at, null);
});

test('shared runtime: cancellation rechecks policy between identity GET and destructive POST', async () => {
  const { f, env } = await localFixture(), op = await operation(f); await admitted(f, op);
  await q("UPDATE turnos SET estado='cancelado' WHERE id=? AND local_id=?", [op.turnoId, f.localId]);
  let requests = 0;
  await composed(env, async (_url, init) => { requests++; assert.equal(init?.method, 'GET');
    return Response.json(response(f,op,{total_paid_amount:'0.00',transactions:{payments:[],refunds:[],chargebacks:[]}})); },
    // Resolver, durable-attempt authorization and GET egress are allowed; POST preflight is denied.
    denyAuthorizationAfter(3)).reconciler.runCycle();
  assert.equal(requests, 1);
  const row = await state(f, op); assert.ok(row.cancel_idempotency_key); assert.equal(row.last_error_code, 'PET_ORDER_UNAVAILABLE');
});

test('shared runtime: local refresh uses sandbox identity guard and retains rotating result when next output is denied', async () => {
  const { f, env } = await localFixture(), op = await operation(f); await admitted(f, op);
  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?', [f.accountId]);
  const seen: string[] = [];
  await composed(env, async url => {
    seen.push(String(url)); assert.equal(String(url), 'https://api.mercadopago.com/oauth/token');
    return Response.json({ token_type: 'Bearer', user_id: f.grant.sellerId, access_token: 'fixture-rotated-access',
      refresh_token: 'fixture-rotated-refresh', expires_in: 3600, live_mode: true, scope: 'read write offline_access' });
  }, denyAuthorizationAfter(3)).reconciler.runCycle();
  assert.equal(seen.length, 1);
  const [journal] = await q<RowDataPacket[]>('SELECT state,result_ciphertext FROM mp_oauth_operations WHERE financial_operation_id=? AND local_id=?', [op.id, f.localId]);
  assert.equal(journal.state, 'uncertain'); assert.ok(journal.result_ciphertext);
  const [account] = await q<RowDataPacket[]>('SELECT credential_revision FROM mp_oauth_accounts WHERE id=?', [f.accountId]);
  assert.equal(account.credential_revision, 1);
});

test('shared runtime: local refresh validates MLA/test_user with original provider before Orders', async () => {
  const { f, env } = await localFixture(), op = await operation(f); await admitted(f, op);
  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?', [f.accountId]);
  const seen: string[] = [];
  await composed(env, async (url, init) => {
    seen.push(String(url));
    if (String(url).endsWith('/oauth/token')) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      assert.equal(body.test_token, 'false');
      return Response.json({ token_type: 'Bearer', user_id: f.grant.sellerId, access_token: 'fixture-rotated-access',
        refresh_token: 'fixture-rotated-refresh', expires_in: 3600, live_mode: true, scope: 'read write offline_access' });
    }
    if (String(url).endsWith('/users/me')) return Response.json({ id: f.grant.sellerId, site_id: 'MLA', tags: ['test_user'] });
    return Response.json(remoteOrder(f, op));
  }).reconciler.runCycle();
  assert.equal(seen.length, 3); assert.ok((await state(f, op)).verified_at);
  const [account] = await q<RowDataPacket[]>('SELECT credential_revision FROM mp_oauth_accounts WHERE id=?', [f.accountId]);
  assert.equal(account.credential_revision, 2);
});

test('shared runtime: local composition refuses non-test identity without activating retained credentials or calling Orders', async () => {
  const { f, env } = await localFixture(), op = await operation(f); await admitted(f, op);
  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?', [f.accountId]);
  let requests = 0;
  await composed(env, async url => {
    requests++;
    if (String(url).endsWith('/oauth/token')) return Response.json({ token_type: 'Bearer', user_id: f.grant.sellerId,
      access_token: 'fixture-rotated-access', refresh_token: 'fixture-rotated-refresh', expires_in: 3600,
      live_mode: true, scope: 'read write offline_access' });
    assert.equal(String(url), 'https://api.mercadolibre.com/users/me');
    return Response.json({ id: f.grant.sellerId, site_id: 'MLA', tags: [] });
  }).reconciler.runCycle();
  assert.equal(requests, 2); assert.equal((await state(f, op)).verified_at, null);
  const [journal] = await q<RowDataPacket[]>('SELECT state,result_ciphertext FROM mp_oauth_operations WHERE financial_operation_id=? AND local_id=?', [op.id, f.localId]);
  assert.equal(journal.state, 'uncertain'); assert.ok(journal.result_ciphertext);
  const [account] = await q<RowDataPacket[]>('SELECT credential_revision FROM mp_oauth_accounts WHERE id=?', [f.accountId]);
  assert.equal(account.credential_revision, 1);
});

test('shared runtime: generic production reconciliation is rejected before any discovery or HTTP', async () => {
  const { f, env, testFixture } = await localFixture(), op = await operation(f), foreign = await operation(testFixture);
  await admitted(f, op); await admitted(testFixture, foreign);
  const productionEnv: Record<string, string | undefined> = { ...env, NODE_ENV: 'production', PET_FINANCIAL_PROFILE: 'reconciliation',
    PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'false',
    PET_FINANCIAL_RECONCILIATION_ENABLED: 'true', MP_DEPOSITS_LOCAL_SANDBOX: 'false', MP_DEPOSITS_REDIRECT_URI: undefined,
    FRONTEND_URL: 'https://fixture.test' };
  let requests = 0;
  assert.throws(()=>composed(productionEnv, async () => { requests++; return Response.json(remoteOrder(f, op)); }),/PET_FINANCIAL_CONFIGURATION_UNAVAILABLE/);
  assert.equal(requests,0);assert.equal((await state(f,op)).verified_at,null);
  assert.equal((await state(testFixture, foreign)).verified_at, null);
});

test('local execution OFF: admitted/expired credentials cannot cause DB, claims, refresh, Orders or single-operation work',async()=>{
  const {f,env}=await localFixture(),op=await operation(f);await admitted(f,op);
  await q(`UPDATE mp_oauth_accounts SET created_at=TIMESTAMPADD(HOUR,-2,UTC_TIMESTAMP(3)),
    credential_updated_at=TIMESTAMPADD(HOUR,-1,UTC_TIMESTAMP(3)),expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE id=?`,[f.accountId]);
  const before=await state(f,op);
  const db={query(){throw new Error('DB_FORBIDDEN');},getConnection(){throw new Error('CONNECTION_FORBIDDEN');}} as unknown as Pick<Pool,'query'|'getConnection'>;
  const off:Record<string,string|undefined>={...env,PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'false',MP_CREDENTIALS_ENCRYPTION_KEY_V1:undefined};
  const runtime=composed(off,async()=>{throw new Error('NETWORK_FORBIDDEN');},db);
  assert.deepEqual(await runtime.dispatcher.dispatchCreation(f.localId,op.id),{status:'disabled'});
  assert.deepEqual(await runtime.reconciler.runCycle(),{locals:0,processed:0,deferred:0,failures:0,nextLocalId:0});
  assert.deepEqual(await runtime.reconciler.runOperation(f.localId,op.id),{status:'disabled'});
  assert.deepEqual(await runtime.reconcileLocalOperation(op.id),{status:'disabled'});
  const after=await state(f,op);assert.equal(after.version,before.version);assert.equal(after.claim_id,null);
});

test('local operation reconciliation: exactly one authorized UUID, without discovery or touching other due work',async()=>{
  const {f,env}=await localFixture(),own=await operation(f),other=await operation(f);await admitted(f,own);await admitted(f,other);
  const foreign=(await localFixture(f.ctx.applicationId,f.grant.sellerId)).f,foreignOp=await operation(foreign);await admitted(foreign,foreignOp);
  const beforeOwn=await state(f,own),beforeOther=await state(f,other),beforeForeign=await state(foreign,foreignOp);
  let requests=0;
  const query=(async(sql:string,values?:unknown[])=>{
    if(sql.includes('SELECT DISTINCT')||sql.includes('SELECT local_id,id FROM'))throw new Error('DISCOVERY_FORBIDDEN');
    return pool.query(sql,values);
  }) as Pool['query'];
  const runtime=composed(env,async url=>{requests++;assert.ok(String(url).endsWith(`/ORD_${own.id}`));return Response.json(remoteOrder(f,own));},
    {query,getConnection:pool.getConnection.bind(pool)});
  assert.deepEqual(await runtime.reconcileLocalOperation(own.id),{status:'processed'});
  assert.deepEqual(await runtime.reconcileLocalOperation(foreignOp.id),{status:'deferred'});
  assert.equal(requests,1);assert.ok((await state(f,own)).version>beforeOwn.version);
  assert.equal((await state(f,other)).version,beforeOther.version);assert.equal((await state(foreign,foreignOp)).version,beforeForeign.version);
  await assert.rejects(()=>runtime.reconcileLocalOperation('../invalid'),/PET_RECONCILE_OPERATION_INVALID/);
});

test('local operation reconciliation: manual invocation never overrides provider backoff or a live claim',async()=>{
  const {f,env}=await localFixture(),op=await operation(f);await admitted(f,op);
  const runtime=composed(env,async()=>{throw new Error('NETWORK_FORBIDDEN');});
  await q('UPDATE pet_booking_operations SET next_reconcile_at=TIMESTAMPADD(HOUR,1,UTC_TIMESTAMP(3)) WHERE id=? AND local_id=?',[op.id,f.localId]);
  let before=await state(f,op);
  assert.deepEqual(await runtime.reconcileLocalOperation(op.id),{status:'deferred'});assert.equal((await state(f,op)).version,before.version);
  await q(`UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3),claim_id=?,claim_action='get',
    claim_expires_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)) WHERE id=? AND local_id=?`,[op.id,op.id,f.localId]);
  before=await state(f,op);
  assert.deepEqual(await runtime.reconcileLocalOperation(op.id),{status:'deferred'});assert.equal((await state(f,op)).version,before.version);
});

test('local execution explicit opt-in: required dispatcher uses one durable create and never re-POSTs on retry',async()=>{
  const {f,env}=await localFixture(),op=await operation(f);env.PET_BOOKING_MODE='required';
  const localPayload=buildLocalTestOrderPayload({operationId:op.id,amount:'1.00',frontendOrigin:f.config.frontendUrl,slug:f.slug});
  await q('UPDATE pet_booking_operations SET order_payload=?,order_payload_hash=? WHERE id=? AND local_id=?',
    [localPayload,orderPayloadHash(localPayload),op.id,f.localId]);
  const before=await state(f,op);let requests=0;
  const runtime=composed(env,async(_url,init)=>{requests++;assert.equal(init?.method,'POST');return Response.json(response(f,op));});
  assert.deepEqual(await runtime.dispatcher.dispatchCreation(f.localId,op.id),{status:'ready'});
  await runtime.dispatcher.dispatchCreation(f.localId,op.id);
  const after=await state(f,op);assert.equal(requests,1);assert.ok(after.create_admitted_at);
  assert.equal(after.mp_idempotency_key,before.mp_idempotency_key);assert.equal(after.order_payload,before.order_payload);
  assert.equal(after.estado,'pendiente_pago');assert.equal(after.payment_state,'none');
});

test('stage A runtime: production creation and readiness stay closed even for an eligible linked candidate with recovery ON',async t=>{
  const {f,env}=await localFixture(),op=await operation(f);selectPrivateRolloutFixture(t,f.localId);
  await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='1.00' WHERE id=?",[f.localId]);
  const production={...env,NODE_ENV:'production',MP_DEPOSITS_LOCAL_SANDBOX:'false',PET_FINANCIAL_PROFILE:'production_pilot',
    FRONTEND_URL:'https://fixture.test',MP_DEPOSITS_REDIRECT_URI:undefined,PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'false',PET_FINANCIAL_RECONCILIATION_ENABLED:'true',
    PET_FINANCIAL_PILOT_CREATION_ENABLED:'false',PET_FINANCIAL_PILOT_LOCAL_ID:String(f.localId),PET_FINANCIAL_PILOT_CLIENT_ID:String(f.clienteId),
    PET_FINANCIAL_PILOT_BINDING_ID:String(f.bindingId),PET_FINANCIAL_PILOT_SELLER_ID:f.grant.sellerId,PET_FINANCIAL_PILOT_AMOUNT:'1.00',
    PET_FINANCIAL_PILOT_STARTS_AT:'2000-01-01T00:00:00.000Z',PET_FINANCIAL_PILOT_ENDS_AT:'2099-01-01T00:00:00.000Z'};
  const integration=await readDepositIntegration(pool,f.localId,production);
  assert.equal(integration.mpConfigured,true);assert.equal(integration.readiness,'integration_unavailable');assert.equal(integration.payloadProfile,null);
  let reads=0,requests=0;
  const db={query:(()=>{reads++;throw new Error('DB_FORBIDDEN');}) as Pool['query'],getConnection:async()=>{reads++;throw new Error('DB_FORBIDDEN');}};
  const runtime=composed(production,async()=>{requests++;throw new Error('HTTP_FORBIDDEN');},db);
  assert.deepEqual(await runtime.dispatcher.dispatchCreation(f.localId,op.id),{status:'disabled'});
  assert.equal(reads,0);assert.equal(requests,0);assert.equal((await state(f,op)).create_admitted_at,null);
  assert.throws(()=>composed({...production,PET_FINANCIAL_PILOT_CREATION_ENABLED:'true'},async()=>{throw new Error('HTTP_FORBIDDEN');},db),
    /PET_FINANCIAL_CONFIGURATION_UNAVAILABLE/);
  assert.equal(reads,0);assert.equal(requests,0);
});

test('stage A runtime: creation-purpose refresh runs while prepared, then POST requires durable admission',async()=>{
  const {f,env}=await localFixture(),op=await operation(f);env.PET_BOOKING_MODE='required';
  const payload=buildLocalTestOrderPayload({operationId:op.id,amount:'1.00',frontendOrigin:f.config.frontendUrl,slug:f.slug});
  await q('UPDATE pet_booking_operations SET order_payload=?,order_payload_hash=? WHERE id=? AND local_id=?',[payload,orderPayloadHash(payload),op.id,f.localId]);
  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?',[f.accountId]);
  const calls:string[]=[];
  const runtime=composed(env,async(url,init)=>{
    calls.push(String(url));const row=await state(f,op);
    if(String(url).endsWith('/oauth/token')){
      assert.equal(row.create_admitted_at,null);
      return Response.json({token_type:'Bearer',user_id:f.grant.sellerId,access_token:'fixture-refresh-access',refresh_token:'fixture-refresh-next',
        expires_in:3600,live_mode:true,scope:'read write offline_access'});
    }
    if(String(url).endsWith('/users/me')){
      assert.equal(row.create_admitted_at,null);return Response.json({id:f.grant.sellerId,site_id:'MLA',tags:['test_user']});
    }
    assert.equal(String(url),'https://api.mercadopago.com/v1/orders');assert.equal(init?.method,'POST');
    assert.ok(row.create_admitted_at);assert.equal(row.claim_action,'create');assert.equal(row.credential_revision_used,2);
    return Response.json(response(f,op));
  });
  assert.equal((await runtime.dispatcher.dispatchCreation(f.localId,op.id)).status,'ready');assert.equal(calls.length,3);
  assert.equal((await runtime.dispatcher.dispatchCreation(f.localId,op.id)).status,'already_admitted');assert.equal(calls.length,3);
});
