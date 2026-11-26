import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { pool } from '../../../config/db';
import { CredentialCipher } from './credentialCipher';
import { createMpOAuthStore } from './oauth.store';
import { createMpOAuthService } from './oauth.service';
import { createMpOAuthProvider, MP_OAUTH_REDIRECT_URI, type MpOAuthProvider } from './oauth.provider';
import { MpOAuthError, type ExchangedOAuthGrant, type OAuthContext } from './oauth.types';

const cipher = new CredentialCipher('v1', new Map([['v1', randomBytes(32)]]));
const store = createMpOAuthStore(pool, cipher);
const seller = '987654321';
const code = (expected: string) => (error: unknown) => error instanceof MpOAuthError && error.code === expected;
function grant(sellerId = seller): ExchangedOAuthGrant {
  return { sellerId, accessToken: `fixture-access-${randomUUID()}`, refreshToken: `fixture-refresh-${randomUUID()}`,
    scopes: ['read','write','offline_access'], expiresInSeconds: 3600 };
}
async function sql<T extends RowDataPacket[] | ResultSetHeader = RowDataPacket[]>(text: string, args: unknown[] = []): Promise<T> {
  try { const [rows] = await pool.query<T>(text, args); return rows; }
  catch { throw new Error('LOCAL_ORDERING_FIXTURE_SQL_FAILED'); }
}
async function fixture(run: (contexts: OAuthContext[]) => Promise<void>) {
  const app = `6${BigInt(`0x${randomBytes(10).toString('hex')}`).toString()}`;
  const locals: number[] = [];
  try {
    const contexts: OAuthContext[] = [];
    for (let index = 0; index < 4; index++) {
      const name = `oauth-order-${randomUUID()}`;
      const local = await sql<ResultSetHeader>("INSERT INTO locales(nombre,slug,business_type) VALUES (?,?,'PET_GROOMING')", [name, name]);
      locals.push(local.insertId);
      const actor = await sql<ResultSetHeader>("INSERT INTO usuarios(local_id,email,rol) VALUES (?,?,'admin')", [local.insertId, `${name}@test.invalid`]);
      contexts.push({ localId: local.insertId, userId: actor.insertId, applicationId: app, environment: 'test' });
    }
    await run(contexts);
  } finally {
    for (const id of locals) {
      await sql('DELETE FROM usuarios WHERE local_id=?', [id]);
      await sql('DELETE FROM locales WHERE id=?', [id]);
    }
    await sql('DELETE FROM mp_oauth_exchange_gates WHERE application_id=?', [app]);
    await sql('DELETE FROM mp_oauth_operations WHERE application_id=?', [app]);
    await sql('DELETE FROM mp_oauth_accounts WHERE application_id=?', [app]);
  }
}
function service(ctx: OAuthContext, provider: MpOAuthProvider, storage = store) {
  return createMpOAuthService({ clientId: ctx.applicationId, clientSecret: 'fixture-only',
    environment: ctx.environment, frontendUrl: 'https://frontend.test' }, storage, provider);
}
async function claim(ctx: OAuthContext) {
  const attempt = await store.createAttempt(ctx, MP_OAUTH_REDIRECT_URI);
  await store.claimCallback(ctx.applicationId, ctx.environment, attempt.state);
  return attempt;
}
async function stage(ctx: OAuthContext, next = grant()) {
  const attempt = await claim(ctx);
  await store.retainAuthorizationResult(ctx, attempt.attemptId, { ...next, environment: ctx.environment });
  await store.verifyAuthorizationResult(ctx, attempt.attemptId, next);
  await store.stageCallbackGrant(ctx, attempt.attemptId, next);
  return attempt;
}
async function expireMutex(ctx: OAuthContext) {
  await sql('UPDATE mp_oauth_exchange_gates SET deadline_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE application_id=? AND environment=?',
    [ctx.applicationId, ctx.environment]);
}
async function gate(ctx: OAuthContext) {
  const [row] = await sql('SELECT generation,phase,operation_id,owner_local_id,owner_attempt_id,deadline_at FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=?',
    [ctx.applicationId, ctx.environment]);
  return row;
}
function barrier() {
  let resolve!: () => void;
  const wait = new Promise<void>(done => { resolve = done; });
  return { wait, resolve };
}
after(async () => { await pool.end(); });

test('ordering: auth HTTP blocks refresh dispatch; staged seller blocks refresh after mutex release', async () => {
  await fixture(async ([a, b]) => {
    const linked = await store.saveVerifiedGrant(a, { ...grant(), expectedRevision: 0 });
    await sql('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?', [linked.accountId]);
    const entered = barrier(), finish = barrier();
    let posts = 0;
    const next = grant();
    const provider: MpOAuthProvider = { exchangeAuthorizationCode: async (_input, retain) => {
      posts++; entered.resolve(); await finish.wait;
      await retain!({ ...next, environment: 'test' }); return next;
    }, refreshCredentials: async () => { posts++; throw new Error('UNEXPECTED_REFRESH'); } };
    const svc = service(b, provider);
    const state = new URL((await svc.start(b)).authorizationUrl).searchParams.get('state')!;
    const running = svc.callback({ state, code: 'fixture-code' });
    try {
      await entered.wait;
      await assert.rejects(service(a, provider).refresh(a), code('AUTHORIZATION_BUSY'));
      assert.equal(posts, 1);
    } finally { finish.resolve(); await running; }
    assert.equal((await gate(a)).phase, 'idle');
    await assert.rejects(service(a, provider).refresh(a), code('AUTHORIZATION_BUSY'));
    assert.equal(posts, 1);
  });
});

test('ordering: refresh HTTP prevents auth token POST, even though start is allowed', async () => {
  await fixture(async ([a, b]) => {
    const linked = await store.saveVerifiedGrant(a, { ...grant(), expectedRevision: 0 });
    await sql('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?', [linked.accountId]);
    const entered = barrier(), finish = barrier();
    let authPosts = 0, refreshPosts = 0;
    const next = grant();
    const provider: MpOAuthProvider = { exchangeAuthorizationCode: async () => { authPosts++; return grant(); },
      refreshCredentials: async (_input, retain) => {
        refreshPosts++; entered.resolve(); await finish.wait;
        await retain({ ...next, environment: 'test' }); return next;
      } };
    const running = service(a, provider).refresh(a);
    try {
      await entered.wait;
      const svc = service(b, provider);
      const state = new URL((await svc.start(b)).authorizationUrl).searchParams.get('state')!;
      assert.equal(new URL((await svc.callback({ state, code: 'fixture-code' })).redirectUrl).searchParams.get('mp_oauth'), 'error');
      assert.equal(authPosts, 0);
      assert.equal(refreshPosts, 1);
    } finally { finish.resolve(); await running; }
  });
});

for (const newerFirst of [false, true]) {
test(`ordering: shared seller rejects older confirmation ${newerFirst ? 'after newer commit' : 'before either changes revision'}`, async () => {
  await fixture(async ([a, b]) => {
    const initial = grant();
    await store.saveVerifiedGrant(a, { ...initial, expectedRevision: 0 });
    await store.saveVerifiedGrant(b, { ...initial, expectedRevision: 1 });
    const old = await stage(a);
    const latest = grant();
    const newer = await stage(b, latest);
    if (newerFirst) assert.equal((await store.confirmCallback(b, newer.attemptId)).status, 'confirmed');
    if (newerFirst) await assert.rejects(store.confirmCallback(a, old.attemptId), code('ATTEMPT_UNAVAILABLE'));
    else assert.deepEqual(await store.confirmCallback(a, old.attemptId), { status: 'blocked', code: 'REVISION_CONFLICT' });
    if (!newerFirst) assert.equal((await store.confirmCallback(b, newer.attemptId)).status, 'confirmed');
    assert.ok((await store.readUsableAccess(b))?.accessToken === latest.accessToken);
    // Closing A AFTER the recovery must not restore its already resolved seller impact.
    assert.ok((await store.readUsableAccess(a))?.accessToken === latest.accessToken);
    assert.equal((await store.getCurrentBinding(a))?.credentialRevision, 3);
  });
});
}

test('ordering: later unknown invalidates an old confirmation but never blocks future authorization or refresh', async () => {
  await fixture(async ([a, b, c]) => {
    const old = await stage(a);
    const unknown = await claim(b);
    // While unknown HTTP owns the mutex, confirmation must not jump ahead of classification.
    assert.deepEqual(await store.confirmCallback(a, old.attemptId), { status: 'blocked', code: 'AUTHORIZATION_BUSY' });
    await store.failCallback(b, unknown.attemptId);
    assert.deepEqual(await store.confirmCallback(a, old.attemptId), { status: 'blocked', code: 'REVISION_CONFLICT' });
    const recovery = await stage(c);
    const result = await store.confirmCallback(c, recovery.attemptId);
    assert.equal(result.status, 'confirmed');
    if (result.status !== 'confirmed') return;
    const [op] = await sql("SELECT state,impact_scope FROM mp_oauth_operations WHERE application_id=? AND oauth_attempt_id=?", [b.applicationId, unknown.attemptId]);
    assert.deepEqual(op, { state: 'uncertain', impact_scope: 'unknown' });
    await sql('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?', [result.binding.accountId]);
    let posts = 0;
    const next = grant();
    await service(c, { exchangeAuthorizationCode: async () => { throw new Error('UNEXPECTED_AUTH'); },
      refreshCredentials: async (_input, retain) => { posts++; await retain({ ...next, environment: 'test' }); return next; } }).refresh(c);
    assert.equal(posts, 1);
    assert.ok((await store.readUsableAccess(c))?.accessToken === next.accessToken);
  });
});

test('ordering: expiry fences old staging/dispatch and stale cleanup cannot release a new mutex owner', async () => {
  await fixture(async ([a, b, c]) => {
    const initial = grant();
    const binding = await store.saveVerifiedGrant(a, { ...initial, expectedRevision: 0 });
    const old = await claim(a);
    await expireMutex(a);
    const latest = grant();
    const recovery = await stage(b, latest);
    assert.equal((await store.confirmCallback(b, recovery.attemptId)).status, 'confirmed');
    const owner = await claim(c);
    const before = await gate(c);
    const late = grant();
    await assert.rejects(store.retainAuthorizationResult(a, old.attemptId, { ...late, environment: 'test' }), code('EXCHANGE_REVIEW_REQUIRED'));
    await assert.rejects(store.verifyAuthorizationResult(a, old.attemptId, late), code('ATTEMPT_UNAVAILABLE'));
    await assert.rejects(store.stageCallbackGrant(a, old.attemptId, late), code('ATTEMPT_UNAVAILABLE'));
    await store.failCallback(a, old.attemptId);
    assert.deepEqual(await gate(c), before);
    const saved = await store.readCredentialsForBinding(a, binding.id);
    assert.ok(saved.accessToken === latest.accessToken);
    assert.equal(saved.binding.credentialRevision, 2);
    const [oldOp] = await sql('SELECT state,impact_scope,result_ciphertext FROM mp_oauth_operations WHERE application_id=? AND oauth_attempt_id=?', [a.applicationId, old.attemptId]);
    assert.equal(oldOp.state, 'uncertain');
    assert.equal(oldOp.impact_scope, 'none');
    assert.ok(oldOp.result_ciphertext);
    await store.failCallback(c, owner.attemptId);
  });
});

test('ordering: prepared refresh cannot dispatch after takeover, even if its account revision is unchanged', async () => {
  await fixture(async ([a, b]) => {
    const binding = await store.saveVerifiedGrant(a, { ...grant(), expectedRevision: 0 });
    await sql('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?', [binding.accountId]);
    const prepared = await store.prepareRefresh(a);
    if (prepared.status !== 'prepared') throw new Error('EXPECTED_PREPARED');
    await expireMutex(a);
    const newOwner = await claim(b);
    const before = await gate(b);
    await assert.rejects(store.dispatchRefresh(a, prepared.operationId), code('ATTEMPT_UNAVAILABLE'));
    await store.failRefresh(a, prepared.operationId);
    assert.deepEqual(await gate(b), before);
    const [op] = await sql('SELECT state,dispatched_at FROM mp_oauth_operations WHERE id=?', [prepared.operationId]);
    assert.equal(op.state, 'uncertain');
    assert.equal(op.dispatched_at, null);
    await store.failCallback(b, newOwner.attemptId);
  });
});

test('ordering: a process paused before HTTP can send after recovery, but its result cannot overwrite or release the new owner', async () => {
  await fixture(async ([a, b, c]) => {
    const linked = await store.saveVerifiedGrant(a, { ...grant(), expectedRevision: 0 });
    await sql('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?', [linked.accountId]);
    const entered = barrier(), send = barrier();
    const sends: string[] = [];
    const late = grant();
    const provider: MpOAuthProvider = { exchangeAuthorizationCode: async () => { throw new Error('UNEXPECTED_AUTH'); },
      refreshCredentials: async (_input, retain) => {
        entered.resolve(); await send.wait; // Ownership was checked, but HTTP has not been sent yet.
        sends.push('old-refresh'); await retain({ ...late, environment: 'test' }); return late;
      } };
    const running = service(a, provider).refresh(a);
    const rejected = assert.rejects(running, code('EXCHANGE_REVIEW_REQUIRED'));
    try {
      await entered.wait;
      await expireMutex(a);
      const latest = grant();
      const recovery = await stage(b, latest);
      assert.equal((await store.confirmCallback(b, recovery.attemptId)).status, 'confirmed');
      sends.push('new-authorization');
      const newOwner = await claim(c);
      const before = await gate(c);
      send.resolve(); await rejected;
      assert.deepEqual(sends, ['new-authorization','old-refresh']); // Explicitly NO remote exclusion guarantee.
      assert.deepEqual(await gate(c), before);
      const pair = await store.readCredentialsForBinding(a, linked.id);
      assert.ok(pair.accessToken === latest.accessToken && pair.refreshToken === latest.refreshToken);
      assert.equal(pair.binding.credentialRevision, 2);
      const [op] = await sql("SELECT id,state,impact_scope FROM mp_oauth_operations WHERE application_id=? AND kind='refresh'", [a.applicationId]);
      assert.equal(op.state, 'uncertain');
      assert.equal(op.impact_scope, 'none');
      await assert.rejects(store.commitRefresh(a, op.id as string), code('ATTEMPT_UNAVAILABLE'));
      await store.failCallback(c, newOwner.attemptId);
    } finally { send.resolve(); await rejected; }
  });
});

test('ordering: recovery resolves only older known impacts for its seller and rolls back on resolution-audit failure', async () => {
  await fixture(async ([a, b]) => {
    const initial = grant();
    const binding = await store.saveVerifiedGrant(a, { ...initial, expectedRevision: 0 });
    const old = await claim(a);
    await store.retainAuthorizationResult(a, old.attemptId, { ...grant(), environment: 'test' });
    await store.failCallback(a, old.attemptId);
    const next = grant();
    const recovery = await stage(b, next);
    const [r] = await sql('SELECT fence FROM mp_oauth_operations WHERE application_id=? AND oauth_attempt_id=?', [b.applicationId, recovery.attemptId]);
    const unrelated = randomUUID(), unknown = randomUUID(), later = randomUUID();
    for (const [id, fence, subject, impact] of [[unrelated, 100, '987654322', 'seller'], [unknown, 101, null, 'unknown'], [later, 102, seller, 'seller']] as const) {
      // Legacy incomplete records have no dispatched_at. They must not be silently cleared by R.
      await sql(`INSERT INTO mp_oauth_operations(id,application_id,environment,local_id,kind,state,fence,seller_id,
        impact_scope,affected_seller_id,prepared_at,deadline_at) VALUES (?,?,?,?,'authorization_code','uncertain',?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
      [id, a.applicationId, a.environment, a.localId, fence, subject, impact, impact === 'seller' ? subject : null]);
    }
    assert.ok(Number(r.fence) < 100);
    const failing = createMpOAuthStore({ getConnection: async () => {
      const actual = await pool.getConnection();
      return new Proxy(actual, { get(target, key) {
        if (key === 'query') return (text: unknown, ...args: unknown[]) => {
          if (typeof text === 'string' && text.includes('INSERT INTO mp_oauth_operation_events')
            && Array.isArray(args[0]) && args[0][2] === 'resolved_by_reauth') throw new Error('fixture recovery audit failure');
          return Reflect.apply(target.query, target, [text, ...args]);
        };
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    } }, cipher);
    await assert.rejects(failing.confirmCallback(b, recovery.attemptId), code('PERSISTENCE_UNAVAILABLE'));
    assert.equal((await store.readCredentialsForBinding(a, binding.id)).binding.credentialRevision, 1);
    const [before] = await sql('SELECT impact_scope FROM mp_oauth_operations WHERE application_id=? AND oauth_attempt_id=?', [a.applicationId, old.attemptId]);
    assert.equal(before.impact_scope, 'seller');
    assert.equal((await store.confirmCallback(b, recovery.attemptId)).status, 'confirmed');
    const [resolved] = await sql('SELECT impact_scope FROM mp_oauth_operations WHERE application_id=? AND oauth_attempt_id=?', [a.applicationId, old.attemptId]);
    assert.equal(resolved.impact_scope, 'none');
    const others = await sql('SELECT id,impact_scope FROM mp_oauth_operations WHERE id IN (?,?,?) ORDER BY fence', [unrelated, unknown, later]);
    assert.deepEqual(others.map(row => row.impact_scope), ['seller','unknown','seller']);
    const [events] = await sql("SELECT COUNT(*) AS total FROM mp_oauth_operation_events WHERE event_type='resolved_by_reauth' AND operation_id IN (SELECT id FROM mp_oauth_operations WHERE application_id=?)", [a.applicationId]);
    assert.equal(Number(events.total), 1);
    const [resolution] = await sql("SELECT reason_code FROM mp_oauth_operation_events WHERE event_type='resolved_by_reauth' AND operation_id IN (SELECT id FROM mp_oauth_operations WHERE application_id=?)", [a.applicationId]);
    assert.equal(resolution.reason_code, `reauth_fence_${r.fence}`);
  });
});

test('ordering: explicit invalid_grant requires reconnection without leaving a mutex or retrying token POST', async () => {
  await fixture(async ([a, b]) => {
    const linked = await store.saveVerifiedGrant(a, { ...grant(), expectedRevision: 0 });
    await sql('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?', [linked.accountId]);
    let posts = 0;
    const provider = createMpOAuthProvider(async () => { posts++; return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }); });
    const svc = service(a, provider);
    await assert.rejects(svc.refresh(a), code('RECONNECT_REQUIRED'));
    await assert.rejects(svc.refresh(a), code('RECONNECT_REQUIRED'));
    assert.equal(posts, 1);
    assert.equal((await gate(a)).phase, 'idle');
    assert.equal((await store.getOAuthStatus(a)).credentialStatus, 'reconnect_required');
    assert.ok(await claim(b));
  });
});

test('ordering: repeated unknown outcomes cannot persistently block a future refresh or authorization', async () => {
  await fixture(async ([a, b]) => {
    const linked = await store.saveVerifiedGrant(a, { ...grant(), expectedRevision: 0 });
    await sql('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?', [linked.accountId]);
    for (let index = 0; index < 3; index++) {
      const unknown = await claim(b);
      await store.failCallback(b, unknown.attemptId);
      assert.equal((await gate(b)).phase, 'idle');
    }
    let posts = 0;
    const next = grant();
    const svc = service(a, { exchangeAuthorizationCode: async () => { throw new Error('UNEXPECTED_AUTH'); },
      refreshCredentials: async (_input, retain) => { posts++; await retain({ ...next, environment: 'test' }); return next; } });
    assert.equal((await svc.refresh(a)).status, 'renewed');
    assert.equal(posts, 1);
    assert.ok((await store.readUsableAccess(a))?.accessToken === next.accessToken);
    const again = await claim(b);
    await store.failCallback(b, again.attemptId);
  });
});

test('ordering: lost recovery commit acknowledgement preserves exactly one revision and one resolution audit', async () => {
  await fixture(async ([a, b]) => {
    const linked = await store.saveVerifiedGrant(a, { ...grant(), expectedRevision: 0 });
    const old = await claim(a);
    await store.retainAuthorizationResult(a, old.attemptId, { ...grant(), environment: 'test' });
    await store.failCallback(a, old.attemptId);
    const latest = grant();
    const recovery = await stage(b, latest);
    let lost = false;
    const storage = createMpOAuthStore({ getConnection: async () => {
      const actual = await pool.getConnection();
      let writesPair = false;
      return new Proxy(actual, { get(target, key) {
        if (key === 'query') return (text: unknown, ...args: unknown[]) => {
          if (typeof text === 'string' && text.includes('UPDATE mp_oauth_accounts SET credentials_ciphertext')) writesPair = true;
          return Reflect.apply(target.query, target, [text, ...args]);
        };
        if (key === 'commit') return async () => {
          await target.commit();
          if (writesPair && !lost) { lost = true; throw new Error('fixture lost recovery ack'); }
        };
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    } }, cipher);
    await assert.rejects(storage.confirmCallback(b, recovery.attemptId), code('PERSISTENCE_UNAVAILABLE'));
    await assert.rejects(storage.confirmCallback(b, recovery.attemptId), code('ATTEMPT_UNAVAILABLE'));
    const pair = await store.readCredentialsForBinding(a, linked.id);
    assert.ok(pair.accessToken === latest.accessToken && pair.refreshToken === latest.refreshToken);
    assert.equal(pair.binding.credentialRevision, 2);
    assert.ok(await store.readUsableAccess(a));
    const [events] = await sql("SELECT COUNT(*) AS total FROM mp_oauth_operation_events WHERE event_type='resolved_by_reauth' AND operation_id IN (SELECT id FROM mp_oauth_operations WHERE application_id=?)", [a.applicationId]);
    assert.equal(Number(events.total), 1);
    const [posts] = await sql('SELECT COUNT(*) AS total FROM mp_oauth_operations WHERE application_id=? AND dispatched_at IS NOT NULL', [a.applicationId]);
    assert.equal(Number(posts.total), 2); // Old grant + recovery; confirmation replay never dispatches HTTP.
  });
});

const malformedSubjectPayloads: Array<[string, Record<string, unknown>]> = [
  ['null live_mode', { live_mode: null }],
  ['string live_mode', { live_mode: 'false' }],
  ['invalid token_type', { token_type: 'mac' }],
  ['missing refresh token', { refresh_token: null }],
  ['invalid access token', { access_token: 'unsafe\r\nheader' }],
  ['invalid expiration', { expires_in: 0 }],
];
function tokenPayload(next: ExchangedOAuthGrant, changes: Record<string, unknown> = {}) {
  return { user_id: next.sellerId, access_token: next.accessToken, refresh_token: next.refreshToken,
    token_type: 'bearer', expires_in: next.expiresInSeconds, scope: next.scopes.join(' '), live_mode: false, ...changes };
}
function jsonPayload(payload: Record<string, unknown>) {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

for (const [label, changes] of malformedSubjectPayloads) {
test(`H1: ${label} rejects activation but durably fences the received seller and all shared locals`, async () => {
  await fixture(async ([a, b, c, d]) => {
    const initial = grant(), unrelated = grant('987654322');
    const linked = await store.saveVerifiedGrant(a, { ...initial, expectedRevision: 0 });
    await store.saveVerifiedGrant(b, { ...initial, expectedRevision: 1 });
    await store.saveVerifiedGrant(c, { ...unrelated, expectedRevision: 0 });
    let posts = 0, identityRequests = 0;
    const provider = createMpOAuthProvider(async url => {
      if (!String(url).endsWith('/oauth/token')) { identityRequests++; throw new Error('UNEXPECTED_IDENTITY'); }
      posts++; return jsonPayload(tokenPayload(grant(), changes));
    });
    const svc = service(d, provider);
    const state = new URL((await svc.start(d)).authorizationUrl).searchParams.get('state')!;
    const result = new URL((await svc.callback({ state, code: 'fixture-code' })).redirectUrl);
    assert.equal(result.searchParams.get('mp_oauth'), 'error');
    const attemptId = Number(result.searchParams.get('attempt_id'));
    const [op] = await sql(`SELECT id,state,seller_id,impact_scope,affected_seller_id,verified_at,result_ciphertext
      FROM mp_oauth_operations WHERE application_id=? AND oauth_attempt_id=?`, [d.applicationId, attemptId]);
    assert.equal(op.state, 'uncertain');
    assert.equal(op.seller_id, seller);
    assert.equal(op.impact_scope, 'seller');
    assert.equal(op.affected_seller_id, seller);
    assert.equal(op.verified_at, null); // Received identity is NOT verified identity.
    assert.equal(op.result_ciphertext, null); // A malformed payload never becomes a grant candidate.
    const events = await sql('SELECT event_type FROM mp_oauth_operation_events WHERE operation_id=?', [op.id]);
    assert.ok(events.some(row => row.event_type === 'subject_received'));
    assert.ok(!events.some(row => ['verified','committed'].includes(row.event_type as string)));
    for (const ctx of [a, b]) {
      assert.equal(await store.readUsableAccess(ctx), null);
      assert.equal((await store.getOAuthStatus(ctx)).credentialStatus, 'review_required');
      await assert.rejects(service(ctx, provider).refresh(ctx), code('EXCHANGE_REVIEW_REQUIRED'));
    }
    assert.ok((await store.readUsableAccess(c))?.accessToken === unrelated.accessToken);
    assert.equal((await store.getOAuthStatus(c)).credentialStatus, 'ready');
    assert.equal(await store.getCurrentBinding(d), null);
    assert.equal((await store.getOAuthStatus(d, attemptId)).pendingConfirmation, null);
    await assert.rejects(store.confirmCallback(d, attemptId), code('ATTEMPT_UNAVAILABLE'));
    const unchanged = await store.readCredentialsForBinding(a, linked.id);
    assert.ok(unchanged.accessToken === initial.accessToken && unchanged.refreshToken === initial.refreshToken);
    assert.equal(unchanged.binding.credentialRevision, 2);
    assert.equal((await gate(d)).phase, 'idle');
    assert.equal(posts, 1);
    assert.equal(identityRequests, 0);
  });
});
}

for (const recoveredBeforeSubject of [false, true]) {
test(`H1: late subject-only response ${recoveredBeforeSubject ? 'after' : 'before'} recovery respects the watermark and new mutex owner`, async () => {
  await fixture(async ([a, b, c, d]) => {
    const initial = grant(), latest = grant(), unrelated = grant('987654322');
    const linked = await store.saveVerifiedGrant(a, { ...initial, expectedRevision: 0 });
    await store.saveVerifiedGrant(b, { ...initial, expectedRevision: 1 });
    await store.saveVerifiedGrant(c, { ...unrelated, expectedRevision: 0 });
    const entered = barrier(), respond = barrier();
    let posts = 0;
    const svc = service(d, createMpOAuthProvider(async url => {
      if (!String(url).endsWith('/oauth/token')) throw new Error('UNEXPECTED_IDENTITY');
      posts++; entered.resolve(); await respond.wait;
      return jsonPayload(tokenPayload(grant(), { live_mode: null }));
    }));
    const state = new URL((await svc.start(d)).authorizationUrl).searchParams.get('state')!;
    const running = svc.callback({ state, code: 'fixture-code' });
    try {
      await entered.wait;
      await expireMutex(d);
      if (recoveredBeforeSubject) {
        const recovery = await stage(b, latest);
        assert.equal((await store.confirmCallback(b, recovery.attemptId)).status, 'confirmed');
      }
      const owner = await claim(c);
      const before = await gate(c);
      respond.resolve();
      const result = new URL((await running).redirectUrl);
      assert.equal(result.searchParams.get('mp_oauth'), 'error');
      const attemptId = Number(result.searchParams.get('attempt_id'));
      const [op] = await sql(`SELECT id,state,seller_id,impact_scope,verified_at,result_ciphertext
        FROM mp_oauth_operations WHERE application_id=? AND oauth_attempt_id=?`, [d.applicationId, attemptId]);
      assert.equal(op.state, 'uncertain');
      assert.equal(op.seller_id, seller);
      assert.equal(op.impact_scope, recoveredBeforeSubject ? 'none' : 'seller');
      assert.equal(op.verified_at, null);
      assert.equal(op.result_ciphertext, null);
      await assert.rejects(store.receiveAuthorizationSubject(d, attemptId, seller), code('EXCHANGE_REVIEW_REQUIRED'));
      await assert.rejects(store.stageCallbackGrant(d, attemptId, grant()), code('ATTEMPT_UNAVAILABLE'));
      assert.deepEqual(await gate(c), before);
      assert.equal(await store.getCurrentBinding(d), null);
      const pair = await store.readCredentialsForBinding(a, linked.id);
      assert.ok(pair.accessToken === (recoveredBeforeSubject ? latest : initial).accessToken);
      assert.equal(pair.binding.credentialRevision, recoveredBeforeSubject ? 3 : 2);
      assert.equal(Boolean(await store.readUsableAccess(a)), recoveredBeforeSubject);
      assert.ok((await store.readUsableAccess(c))?.accessToken === unrelated.accessToken);
      const audit = await sql("SELECT COUNT(*) AS total FROM mp_oauth_operation_events WHERE operation_id=? AND event_type='subject_received'", [op.id]);
      assert.equal(Number(audit[0].total), 1); // A repeated late continuation does not reactivate/audit twice.
      await store.failCallback(c, owner.attemptId);
      if (!recoveredBeforeSubject) {
        const recovery = await stage(b, latest);
        assert.equal((await store.confirmCallback(b, recovery.attemptId)).status, 'confirmed');
        const [resolved] = await sql('SELECT impact_scope,verified_at FROM mp_oauth_operations WHERE id=?', [op.id]);
        assert.equal(resolved.impact_scope, 'none');
        assert.equal(resolved.verified_at, null);
        assert.ok((await store.readUsableAccess(a))?.accessToken === latest.accessToken);
        await assert.rejects(store.receiveAuthorizationSubject(d, attemptId, seller), code('EXCHANGE_REVIEW_REQUIRED'));
        assert.ok((await store.readUsableAccess(a))?.accessToken === latest.accessToken);
      }
      assert.equal(posts, 1);
    } finally { respond.resolve(); await running; }
  });
});
}

test('H1: invalid user_id remains unknown advisory without inventing received or verified identity', async () => {
  await fixture(async ([a, , , d]) => {
    const initial = grant();
    await store.saveVerifiedGrant(a, { ...initial, expectedRevision: 0 });
    const svc = service(d, createMpOAuthProvider(async () => jsonPayload(tokenPayload(grant(), { user_id: 0, live_mode: null }))));
    const state = new URL((await svc.start(d)).authorizationUrl).searchParams.get('state')!;
    const result = new URL((await svc.callback({ state, code: 'fixture-code' })).redirectUrl);
    assert.equal(result.searchParams.get('mp_oauth'), 'error');
    const [op] = await sql('SELECT id,seller_id,impact_scope,verified_at FROM mp_oauth_operations WHERE application_id=? AND oauth_attempt_id=?',
      [d.applicationId, Number(result.searchParams.get('attempt_id'))]);
    assert.equal(op.seller_id, null);
    assert.equal(op.impact_scope, 'unknown');
    assert.equal(op.verified_at, null);
    const [audit] = await sql("SELECT COUNT(*) AS total FROM mp_oauth_operation_events WHERE operation_id=? AND event_type='subject_received'", [op.id]);
    assert.equal(Number(audit.total), 0);
    assert.ok((await store.readUsableAccess(a))?.accessToken === initial.accessToken);
    const next = await claim(d);
    await store.failCallback(d, next.attemptId);
  });
});

test('H1: received subject remains unverified until /users/me succeeds and credentials activate only on confirmation', async () => {
  await fixture(async ([a, , , d]) => {
    const initial = grant(), latest = grant();
    const linked = await store.saveVerifiedGrant(a, { ...initial, expectedRevision: 0 });
    const entered = barrier(), identity = barrier();
    let posts = 0;
    const svc = service(d, createMpOAuthProvider(async url => {
      if (String(url).endsWith('/oauth/token')) { posts++; return jsonPayload(tokenPayload(latest)); }
      entered.resolve(); await identity.wait;
      return jsonPayload({ id: seller });
    }));
    const state = new URL((await svc.start(d)).authorizationUrl).searchParams.get('state')!;
    const running = svc.callback({ state, code: 'fixture-code' });
    try {
      await entered.wait;
      const [received] = await sql('SELECT seller_id,verified_at,result_ciphertext FROM mp_oauth_operations WHERE application_id=?', [d.applicationId]);
      assert.equal(received.seller_id, seller);
      assert.equal(received.verified_at, null);
      assert.ok(received.result_ciphertext); // Complete pair retained, but still not verified or activated.
      assert.equal(await store.getCurrentBinding(d), null);
      assert.ok((await store.readCredentialsForBinding(a, linked.id)).accessToken === initial.accessToken);
      identity.resolve();
      const result = new URL((await running).redirectUrl);
      assert.equal(result.searchParams.get('mp_oauth'), 'confirmation');
      const [verified] = await sql('SELECT verified_at FROM mp_oauth_operations WHERE application_id=?', [d.applicationId]);
      assert.ok(verified.verified_at);
      assert.equal(await store.getCurrentBinding(d), null);
      assert.equal((await store.confirmCallback(d, Number(result.searchParams.get('attempt_id')))).status, 'confirmed');
      const pair = await store.readCredentialsForBinding(a, linked.id);
      assert.ok(pair.accessToken === latest.accessToken && pair.refreshToken === latest.refreshToken);
      assert.equal(pair.binding.credentialRevision, 2);
      assert.equal(posts, 1);
    } finally { identity.resolve(); await running; }
  });
});
