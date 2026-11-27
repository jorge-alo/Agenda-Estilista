import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { RowDataPacket } from 'mysql2/promise';
import { createFinancialCredentialResolver } from './credentials';
import { createFinancialOAuthStore } from '../../mercadopago/oauth/oauth.store';
import { createMpOAuthService } from '../../mercadopago/oauth/oauth.service';
import { createOAuthJournal, type OAuthOperation } from '../../mercadopago/oauth/oauth.journal';
import { MpOAuthError } from '../../mercadopago/oauth/oauth.types';
import type { MpOAuthProvider } from '../../mercadopago/oauth/oauth.provider';
import { adminStore, cipher, fixture, harness, nextGrant, operation, pool, q } from './financial.test-support';

harness();
const forbidden: MpOAuthProvider = { exchangeAuthorizationCode: async () => { throw new Error('NO_AUTH_EXCHANGE'); },
  refreshCredentials: async () => { throw new Error('UNEXPECTED_REFRESH'); } };
const code = (value: string) => (error: unknown) => error instanceof MpOAuthError && error.code === value;
function deferred() { let resolve!: () => void; const wait = new Promise<void>(done => { resolve = done; }); return { wait, resolve }; }

test('financial principal: default creation closed; ready access requires own origin, not an admin, and cannot cross tenants sharing account', async () => {
  const a = await fixture(), b = await fixture(a.ctx.applicationId), op = await operation(a);
  await q('UPDATE usuarios SET activo=0 WHERE id=? AND local_id=?', [a.ctx.userId,a.localId]);
  const closed = createFinancialCredentialResolver(pool,cipher,a.config,forbidden);
  assert.deepEqual(await closed.resolveForCreation(a.localId,op.id), { available: false, code: 'PET_INTEGRATION_UNAVAILABLE' });
  const resolver = createFinancialCredentialResolver(pool,cipher,a.config,forbidden,() => true);
  const resolved = await resolver.resolveForCreation(a.localId,op.id);
  assert.ok(resolved.available);
  if (!resolved.available) return;
  assert.equal(resolved.credential.accountId,a.accountId);
  assert.equal(resolved.credential.credentialRevision,2);
  assert.ok(resolved.credential.authorization() === `Bearer ${b.grant.accessToken}`);
  assert.ok(!JSON.stringify(resolved).includes(b.grant.accessToken));
  assert.equal((await resolver.resolveForCreation(b.localId,op.id)).available,false);
  assert.equal((await resolver.resolveForReconciliation(b.localId,op.id)).available,false);
  assert.equal((await resolver.resolveForReconciliation(a.localId,randomUUID())).available,false);
  await assert.rejects(adminStore.readUsableAccess(a.ctx),code('NOT_AUTHORIZED'));
  const [count] = await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM mp_oauth_operations WHERE application_id=?',[a.ctx.applicationId]);
  assert.equal(Number(count.n),0);
});

test('financial principal: historical refresh remains on original receiver after unlink and another current binding; no admin or reactivation', async () => {
  const a = await fixture(), op = await operation(a);
  await adminStore.disconnectCurrentBinding(a.ctx);
  const other = await fixture(a.ctx.applicationId,'7712346');
  // Explicit owned fixture: a different current binding does NOT authorize substitution.
  await q(`INSERT INTO mp_oauth_bindings(local_id,account_id,application_id,environment,connected_by,connected_at)
    VALUES (?,?,?,'test',?,UTC_TIMESTAMP(3))`,[a.localId,other.accountId,a.ctx.applicationId,a.ctx.userId]);
  await q('UPDATE usuarios SET activo=0 WHERE id=? AND local_id=?',[a.ctx.userId,a.localId]);
  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?',[a.accountId]);
  const next = nextGrant(a.grant.sellerId);
  let calls = 0;
  const resolver = createFinancialCredentialResolver(pool,cipher,a.config,{ ...forbidden, refreshCredentials: async (input,retain) => {
    calls++; assert.equal(input.sellerId,a.grant.sellerId); assert.ok(input.refreshToken === a.grant.refreshToken);
    await retain({...next,environment:'test'}); return next;
  } },() => true);
  assert.equal((await resolver.resolveForCreation(a.localId,op.id)).available,false);
  const resolved = await resolver.resolveForReconciliation(a.localId,op.id);
  assert.ok(resolved.available); if (!resolved.available) return;
  assert.equal(calls,1); assert.equal(resolved.credential.accountId,a.accountId); assert.equal(resolved.credential.bindingId,a.bindingId);
  assert.equal(resolved.credential.credentialRevision,2); assert.ok(resolved.credential.authorization() === `Bearer ${next.accessToken}`);
  const [audit] = await q<RowDataPacket[]>(`SELECT principal_kind,financial_operation_id,financial_purpose,actor_user_id,
    account_id,binding_id,state FROM mp_oauth_operations WHERE application_id=?`,[a.ctx.applicationId]);
  assert.equal(audit.principal_kind,'pet_financial_operation'); assert.equal(audit.financial_operation_id,op.id);
  assert.equal(audit.financial_purpose,'reconciliation'); assert.equal(audit.actor_user_id,null); assert.equal(audit.state,'committed');
  assert.equal(audit.account_id,a.accountId); assert.equal(audit.binding_id,a.bindingId);
  const [binding] = await q<RowDataPacket[]>('SELECT disconnected_at FROM mp_oauth_bindings WHERE id=? AND local_id=?',[a.bindingId,a.localId]);
  assert.ok(binding.disconnected_at);
  const [untouched] = await q<RowDataPacket[]>('SELECT credential_revision FROM mp_oauth_accounts WHERE id=?',[other.accountId]);
  assert.equal(untouched.credential_revision,1);
});

test('financial principal: legacy/admin and internal refresh share mutex; unrelated ready seller never reads locked gate', async () => {
  const a = await fixture(), b = await fixture(a.ctx.applicationId,'7712346'), op = await operation(a), other = await operation(b);
  const lock = await pool.getConnection();
  await q(`INSERT INTO mp_oauth_exchange_gates(application_id,environment,updated_at) VALUES (?,'test',UTC_TIMESTAMP(3))
    ON DUPLICATE KEY UPDATE generation=generation`,[a.ctx.applicationId]);
  try {
    await lock.beginTransaction();
    await lock.query("SELECT generation FROM mp_oauth_exchange_gates WHERE application_id=? AND environment='test' FOR UPDATE",[a.ctx.applicationId]);
    const ready = createFinancialCredentialResolver(pool,cipher,b.config,forbidden);
    const answer = await Promise.race([ready.resolveForReconciliation(b.localId,other.id),
      new Promise<never>((_,reject) => { const timer=setTimeout(() => reject(new Error('READY_BLOCKED_ON_OTHER_GATE')),2000); timer.unref(); })]);
    assert.ok(answer.available);
  } finally { await lock.rollback(); lock.release(); }
  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id IN (?,?)',[a.accountId,b.accountId]);
  const entered = deferred(), finish = deferred(), next = nextGrant(a.grant.sellerId);
  const resolver = createFinancialCredentialResolver(pool,cipher,a.config,{...forbidden,refreshCredentials:async (_input,retain) => {
    entered.resolve(); await finish.wait; await retain({...next,environment:'test'}); return next;
  }});
  const running = resolver.resolveForReconciliation(a.localId,op.id);
  await entered.wait;
  try { await assert.rejects(createMpOAuthService(b.config,adminStore,forbidden).refresh(b.ctx),code('AUTHORIZATION_BUSY')); }
  finally { finish.resolve(); }
  assert.ok((await running).available);
});

test('financial principal: missing scopes, corrupt envelope, seller impact and invalid hold prevent use without fallback', async () => {
  const a=await fixture(), op=await operation(a), resolver=createFinancialCredentialResolver(pool,cipher,a.config,forbidden,()=>true);
  await q("UPDATE mp_oauth_accounts SET scopes='offline_access' WHERE id=?",[a.accountId]);
  assert.equal((await resolver.resolveForReconciliation(a.localId,op.id)).available,false);
  await q("UPDATE mp_oauth_accounts SET scopes='read write offline_access',credentials_ciphertext='invalid-envelope' WHERE id=?",[a.accountId]);
  assert.equal((await resolver.resolveForReconciliation(a.localId,op.id)).available,false);
  await q('UPDATE mp_oauth_accounts SET credentials_ciphertext=? WHERE id=?',
    [cipher.encrypt(JSON.stringify({accessToken:'',refreshToken:a.grant.refreshToken}),`grant:${a.ctx.applicationId}:test:${a.grant.sellerId}`),a.accountId]);
  assert.equal((await resolver.resolveForReconciliation(a.localId,op.id)).available,false);
  await q('UPDATE mp_oauth_accounts SET credentials_ciphertext=? WHERE id=?',
    [cipher.encrypt(JSON.stringify({accessToken:a.grant.accessToken,refreshToken:a.grant.refreshToken}),`grant:${a.ctx.applicationId}:test:${a.grant.sellerId}`),a.accountId]);
  await q(`UPDATE pet_booking_operations SET payment_state='paid',accredited_amount='1.00',financial_evidence='{"fixture":true}'
    WHERE id=? AND local_id=?`,[op.id,a.localId]);
  assert.equal((await resolver.resolveForCreation(a.localId,op.id)).available,false);
  assert.equal((await resolver.resolveForReconciliation(a.localId,op.id)).available,true);
  await q("UPDATE pet_booking_operations SET payment_state='none',accredited_amount='0.00',financial_evidence=NULL WHERE id=? AND local_id=?",[op.id,a.localId]);
  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?',[a.accountId]);
  const pending=await adminStore.prepareRefresh(a.ctx); assert.equal(pending.status,'prepared');
  assert.equal((await resolver.resolveForReconciliation(a.localId,op.id)).available,false);
  await q("UPDATE locales SET business_type='BEAUTY' WHERE id=?",[a.localId]);
  assert.equal((await resolver.resolveForReconciliation(a.localId,op.id)).available,false);
});

test('financial principal: retained response is bound to origin/purpose in AAD and cannot continue another principal', async () => {
  const a=await fixture(), op=await operation(a);
  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?',[a.accountId]);
  const store=createFinancialOAuthStore(pool,cipher,{applicationId:a.ctx.applicationId,environment:'test'},a.localId,op.id,'reconciliation');
  const prepared=await store.prepareRefresh(); assert.equal(prepared.status,'prepared'); if(prepared.status!=='prepared')return;
  await assert.rejects(adminStore.dispatchRefresh(a.ctx,prepared.operationId),code('NOT_FOUND'));
  await store.dispatchRefresh(prepared.operationId);
  const next=nextGrant(a.grant.sellerId);
  await store.retainRefreshResult(prepared.operationId,{...next,environment:'test'});
  const [row]=await q<OAuthOperation[]>(`SELECT *,DATE_FORMAT(token_expires_at,'%Y-%m-%d %H:%i:%s.%f') AS token_expires_at
    FROM mp_oauth_operations WHERE id=? AND local_id=?`,[prepared.operationId,a.localId]);
  await assert.rejects(q('UPDATE mp_oauth_operations SET local_id=? WHERE id=? AND local_id=?',
    [a.localId+100000,prepared.operationId,a.localId]),/ER_NO_REFERENCED_ROW_2/);
  await assert.rejects(q('UPDATE mp_oauth_operations SET actor_user_id=? WHERE id=? AND local_id=?',
    [a.ctx.userId,prepared.operationId,a.localId]),/ER_CHECK_CONSTRAINT_VIOLATED/);
  await assert.rejects(q("UPDATE mp_oauth_operations SET principal_kind='admin' WHERE id=? AND local_id=?",
    [prepared.operationId,a.localId]),/ER_CHECK_CONSTRAINT_VIOLATED/);
  await assert.rejects(q("UPDATE mp_oauth_operations SET financial_purpose='arbitrary' WHERE id=? AND local_id=?",
    [prepared.operationId,a.localId]),/ER_CHECK_CONSTRAINT_VIOLATED/);
  const journal=createOAuthJournal(cipher);
  assert.ok(journal.readResult(row).accessToken===next.accessToken);
  // Simulate an envelope produced BEFORE principal columns existed; old AAD bytes stay exact.
  const legacyAAD=`operation:${row.application_id}:${row.environment}:${row.local_id}:${row.actor_user_id}:${row.id}:${row.fence}:${row.kind}:${row.account_id}:${row.base_revision}`;
  const legacy=cipher.encrypt(JSON.stringify({...next,environment:'test',tokenExpiresAt:row.token_expires_at}),legacyAAD);
  assert.ok(journal.readResult({...row,principal_kind:'admin',financial_operation_id:null,financial_purpose:null,result_ciphertext:legacy}).accessToken===next.accessToken);
  assert.throws(()=>journal.readResult({...row,financial_operation_id:randomUUID()}),code('CREDENTIAL_UNAVAILABLE'));
  assert.throws(()=>journal.readResult({...row,financial_purpose:'creation'}),code('CREDENTIAL_UNAVAILABLE'));
  await assert.rejects(createFinancialOAuthStore(pool,cipher,{applicationId:a.ctx.applicationId,environment:'test'},a.localId,op.id,'creation')
    .verifyRefreshResult(prepared.operationId,next),code('NOT_FOUND'));
  await store.verifyRefreshResult(prepared.operationId,next); await store.commitRefresh(prepared.operationId);
});

test('financial principal: post-dispatch cancellation/unlink preserves rotated pair but prevents new Order admission', async () => {
  const a=await fixture(), op=await operation(a);
  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?',[a.accountId]);
  const entered=deferred(), finish=deferred(), next=nextGrant(a.grant.sellerId);
  let calls=0;
  const resolver=createFinancialCredentialResolver(pool,cipher,a.config,{...forbidden,refreshCredentials:async (_input,retain)=>{
    calls++; entered.resolve(); await finish.wait; await retain({...next,environment:'test'}); return next;
  }},()=>true);
  const running=resolver.resolveForCreation(a.localId,op.id); await entered.wait;
  try {
    await adminStore.disconnectCurrentBinding(a.ctx);
    await q("UPDATE turnos SET estado='cancelado' WHERE id=? AND local_id=?",[op.turnoId,a.localId]);
  } finally { finish.resolve(); }
  assert.equal((await running).available,false);
  const historical=await resolver.resolveForReconciliation(a.localId,op.id);
  assert.ok(historical.available); if(historical.available) assert.equal(historical.credential.credentialRevision,2);
  assert.equal(calls,1);
});

test('financial principal: uncertain refresh retains encrypted rotating result and blocks old access', async () => {
  const a=await fixture(),op=await operation(a),next=nextGrant(a.grant.sellerId);
  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?',[a.accountId]);
  let calls=0;
  const resolver=createFinancialCredentialResolver(pool,cipher,a.config,{...forbidden,refreshCredentials:async (_input,retain)=>{
    calls++; await retain({...next,environment:'test'}); throw new Error('FIXTURE_IDENTITY_VALIDATION_FAILED');
  }});
  assert.equal((await resolver.resolveForReconciliation(a.localId,op.id)).available,false);
  assert.equal((await resolver.resolveForReconciliation(a.localId,op.id)).available,false); assert.equal(calls,1);
  const [row]=await q<RowDataPacket[]>('SELECT state,result_ciphertext,principal_kind FROM mp_oauth_operations WHERE application_id=?',[a.ctx.applicationId]);
  assert.equal(row.state,'uncertain'); assert.ok(row.result_ciphertext); assert.ok(!String(row.result_ciphertext).includes(next.accessToken));
});

test('financial principal: administrative recovery fences late internal refresh without overwriting pair or releasing new mutex owner',async()=>{
  const a=await fixture(),b=await fixture(a.ctx.applicationId,'7712346'),op=await operation(a);
  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?',[a.accountId]);
  const entered=deferred(),finish=deferred(),late=nextGrant(a.grant.sellerId),recovery=nextGrant(a.grant.sellerId);
  const resolver=createFinancialCredentialResolver(pool,cipher,a.config,{...forbidden,refreshCredentials:async(_input,retain)=>{
    entered.resolve();await finish.wait;await retain({...late,environment:'test'});return late;
  }});
  const running=resolver.resolveForReconciliation(a.localId,op.id);await entered.wait;
  try{
    const [old]=await q<RowDataPacket[]>('SELECT id,fence FROM mp_oauth_operations WHERE financial_operation_id=? AND local_id=?',[op.id,a.localId]);
    await q('UPDATE mp_oauth_operations SET deadline_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE id=? AND local_id=?',[old.id,a.localId]);
    await q("UPDATE mp_oauth_exchange_gates SET deadline_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE application_id=? AND environment='test'",[a.ctx.applicationId]);
    const service=createMpOAuthService(a.config,adminStore,{...forbidden,exchangeAuthorizationCode:async(_input,retain,subject)=>{
      await subject?.(recovery.sellerId);await retain?.({...recovery,environment:'test'});return recovery;
    }});
    const started=await service.start(a.ctx);
    await service.callback({state:new URL(started.authorizationUrl).searchParams.get('state')!,code:'fixture-code'});
    const status=await service.status(a.ctx);assert.ok(status.pendingConfirmation);
    await service.confirm(a.ctx,status.pendingConfirmation!.attemptId);
    const queued=await adminStore.createAttempt(b.ctx,'https://agenda-estilista-production.up.railway.app/api/mercadopago/oauth/callback');
    await adminStore.claimCallback(b.ctx.applicationId,'test',queued.state);
    const [owner]=await q<RowDataPacket[]>("SELECT generation,operation_id FROM mp_oauth_exchange_gates WHERE application_id=? AND environment='test'",[a.ctx.applicationId]);
    finish.resolve();assert.equal((await running).available,false);
    const access=await adminStore.readUsableAccess(a.ctx,0);assert.ok(access?.accessToken===recovery.accessToken);assert.equal(access?.credentialRevision,2);
    const [after]=await q<RowDataPacket[]>("SELECT generation,operation_id FROM mp_oauth_exchange_gates WHERE application_id=? AND environment='test'",[a.ctx.applicationId]);
    assert.deepEqual(after,owner);
    const [retained]=await q<RowDataPacket[]>('SELECT state,impact_scope,result_ciphertext FROM mp_oauth_operations WHERE id=? AND local_id=?',[old.id,a.localId]);
    assert.equal(retained.state,'uncertain');assert.equal(retained.impact_scope,'none');assert.ok(retained.result_ciphertext);
  }finally{finish.resolve();await running;}
});
