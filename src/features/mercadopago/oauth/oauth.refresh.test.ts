import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { pool } from '../../../config/db';
import { CredentialCipher } from './credentialCipher';
import { createMpOAuthStore } from './oauth.store';
import { createMpOAuthService } from './oauth.service';
import { createMpOAuthProvider, type MpOAuthProvider } from './oauth.provider';
import { MpOAuthError, type ExchangedOAuthGrant, type OAuthContext, type OAuthTokenResult } from './oauth.types';

const cipher = new CredentialCipher('v1', new Map([['v1', randomBytes(32)]]));
const store = createMpOAuthStore(pool, cipher);
const code = (value: string) => (error: unknown) => error instanceof MpOAuthError && error.code === value && !('cause' in error);
const uri = 'https://agenda-estilista-production.up.railway.app/api/mercadopago/oauth/callback';
function grant(sellerId = '99456001'): ExchangedOAuthGrant {
  return { sellerId, accessToken: `fixture-access-${randomUUID()}`, refreshToken: `fixture-refresh-${randomUUID()}`,
    scopes: ['read','write','offline_access'], expiresInSeconds: 3600 };
}
async function sql<T extends RowDataPacket[] | ResultSetHeader = RowDataPacket[]>(text: string, args: unknown[] = []): Promise<T> {
  try { const [rows] = await pool.query<T>(text, args); return rows; }
  catch (error: unknown) {
    const name = error && typeof error === 'object' && 'code' in error ? error.code : '';
    throw new Error(name === 'ER_SIGNAL_EXCEPTION' ? 'ER_SIGNAL_EXCEPTION' : 'LOCAL_3B_FIXTURE_SQL_FAILED');
  }
}
async function fixture(run: (a: OAuthContext, b: OAuthContext) => Promise<void>) {
  const appId = `5${BigInt(`0x${randomBytes(10).toString('hex')}`).toString()}`;
  const locals: number[] = [];
  try {
    const contexts: OAuthContext[] = [];
    for (let index = 0; index < 2; index++) {
      const name = `oauth-3b-${randomUUID()}`;
      const local = await sql<ResultSetHeader>("INSERT INTO locales(nombre,slug,business_type) VALUES (?,?,'PET_GROOMING')", [name, name]);
      locals.push(local.insertId);
      const actor = await sql<ResultSetHeader>("INSERT INTO usuarios(local_id,email,rol) VALUES (?,?,'admin')", [local.insertId, `${name}@test.invalid`]);
      contexts.push({ localId: local.insertId, userId: actor.insertId, applicationId: appId, environment: 'test' });
    }
    await run(contexts[0], contexts[1]);
  } finally {
    for (const local of locals) {
      await sql('DELETE FROM usuarios WHERE local_id=?', [local]);
      await sql('DELETE FROM locales WHERE id=?', [local]);
    }
    await sql('DELETE FROM mp_oauth_exchange_gates WHERE application_id=?', [appId]);
    await sql('DELETE FROM mp_oauth_operations WHERE application_id=?', [appId]);
    await sql('DELETE FROM mp_oauth_accounts WHERE application_id=?', [appId]);
  }
}
async function due(accountId: number, seconds = 299) {
  await sql('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)) WHERE id=?', [seconds, accountId]);
}
function service(ctx: OAuthContext, provider: MpOAuthProvider, storage = store) {
  return createMpOAuthService({ clientId: ctx.applicationId, clientSecret: 'fixture-only', environment: ctx.environment,
    frontendUrl: 'https://frontend.test' }, storage, provider);
}
function fakeProvider(next: ExchangedOAuthGrant, before?: () => Promise<void>) {
  const calls: string[] = [];
  const provider: MpOAuthProvider = {
    exchangeAuthorizationCode: async () => { throw new Error('UNEXPECTED_AUTH_CODE_EXCHANGE'); },
    refreshCredentials: async (input, retain) => {
      calls.push(input.refreshToken);
      if (before) await before();
      await retain({ ...next, environment: input.environment });
      return next;
    },
  };
  return { provider, calls };
}
async function manualPrepared(ctx: OAuthContext, next: ExchangedOAuthGrant) {
  const prepared = await store.prepareRefresh(ctx);
  assert.equal(prepared.status, 'prepared');
  if (prepared.status !== 'prepared') throw new Error('EXPECTED_PREPARED');
  await store.dispatchRefresh(ctx, prepared.operationId);
  await store.retainRefreshResult(ctx, prepared.operationId, { ...next, environment: ctx.environment });
  await store.verifyRefreshResult(ctx, prepared.operationId, next);
  return prepared.operationId;
}
after(async () => { await pool.end(); });

test('3B: fresh credential is used without refresh, SQL gate or new operation', async () => {
  await fixture(async a => {
    const initial = grant();
    await store.saveVerifiedGrant(a, { ...initial, expectedRevision: 0 });
    const fake = fakeProvider(grant());
    const svc = service(a, fake.provider);
    assert.equal((await svc.refresh(a)).status, 'ready');
    const access = await svc.getUsableAccess(a);
    assert.ok(access.accessToken === initial.accessToken);
    assert.equal(fake.calls.length, 0);
    const [count] = await sql('SELECT COUNT(*) AS total FROM mp_oauth_operations WHERE application_id=?', [a.applicationId]);
    assert.equal(Number(count.total), 0);
  });
});

test('3B: expired access never falls back to old access and demand refresh remains tenant-bound', async () => {
  await fixture(async (a, b) => {
    const initial = grant();
    const binding = await store.saveVerifiedGrant(a, { ...initial, expectedRevision: 0 });
    await sql(`UPDATE mp_oauth_accounts SET created_at=TIMESTAMPADD(SECOND,-7200,UTC_TIMESTAMP(3)),
      credential_updated_at=TIMESTAMPADD(SECOND,-3600,UTC_TIMESTAMP(3)),expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3))
      WHERE id=? AND application_id=? AND environment=?`, [binding.accountId, a.applicationId, a.environment]);
    assert.equal(await store.readUsableAccess(a, 0), null);
    assert.equal(await store.readUsableAccess(b, 0), null);
    await assert.rejects(store.readUsableAccess({ ...a, localId: b.localId }, 0), code('NOT_AUTHORIZED'));
    const next = grant();
    const fake = fakeProvider(next);
    const access = await service(a, fake.provider).getUsableAccess(a);
    assert.ok(access.accessToken === next.accessToken && access.accessToken !== initial.accessToken);
    assert.equal(fake.calls.length, 1);
  });
});

test('3B: five-minute demand rotates both tokens once for a shared account, with immutable audit and no token leakage', async () => {
  await fixture(async (a, b) => {
    const initial = grant();
    const first = await store.saveVerifiedGrant(a, { ...initial, expectedRevision: 0 });
    const shared = await store.saveVerifiedGrant(b, { ...initial, expectedRevision: 1 });
    await due(first.accountId);
    const next = grant();
    const fake = fakeProvider(next);
    assert.equal((await service(a, fake.provider).refresh(a)).status, 'renewed');
    assert.equal(fake.calls.length, 1);
    assert.ok(fake.calls[0] === initial.refreshToken);
    for (const [ctx, id] of [[a, first.id], [b, shared.id]] as const) {
      const pair = await store.readCredentialsForBinding(ctx, id);
      assert.ok(pair.accessToken === next.accessToken && pair.refreshToken === next.refreshToken);
      assert.equal(pair.binding.credentialRevision, 3);
    }
    assert.equal((await service(b, fake.provider).refresh(b)).status, 'ready');
    assert.equal(fake.calls.length, 1);
    const [op] = await sql('SELECT id,state,result_ciphertext,result_revision FROM mp_oauth_operations WHERE application_id=?', [a.applicationId]);
    assert.equal(op.state, 'committed');
    assert.equal(op.result_ciphertext, null);
    assert.equal(op.result_revision, 3);
    const events = await sql('SELECT event_type FROM mp_oauth_operation_events WHERE operation_id=? ORDER BY id', [op.id]);
    assert.deepEqual(events.map(row => row.event_type), ['prepared','dispatched','result_retained','verified','committed']);
    await assert.rejects(sql('DELETE FROM mp_oauth_operation_events WHERE operation_id=?', [op.id]), /ER_SIGNAL_EXCEPTION/);
    const publicState = JSON.stringify(await store.getOAuthStatus(a));
    assert.ok(!publicState.includes(next.accessToken) && !publicState.includes(next.refreshToken));
  });
});

test('3B: concurrent refresh, reconnect and rewrap cannot issue incompatible exchanges', async () => {
  await fixture(async (a, b) => {
    const initial = grant();
    const first = await store.saveVerifiedGrant(a, { ...initial, expectedRevision: 0 });
    const second = await store.saveVerifiedGrant(b, { ...initial, expectedRevision: 1 });
    await due(first.accountId);
    let entered!: () => void;
    const entry = new Promise<void>(resolve => { entered = resolve; });
    let finish!: () => void;
    const paused = new Promise<void>(resolve => { finish = resolve; });
    const fake = fakeProvider(grant(), async () => { entered(); await paused; });
    const running = service(a, fake.provider).refresh(a);
    try {
      await entry;
      await assert.rejects(service(b, fake.provider).refresh(b), code('AUTHORIZATION_BUSY'));
      const attempt = await store.createAttempt(b, uri);
      await assert.rejects(store.claimCallback(b.applicationId, b.environment, attempt.state), code('AUTHORIZATION_BUSY'));
      await assert.rejects(store.rewrapCredentials(b, second.id, 2), code('AUTHORIZATION_BUSY'));
      assert.equal(fake.calls.length, 1);
    } finally { finish(); await running; }
  });
});

test('3B: valid OTHER seller does not wait for active/uncertain global gate, including a held SQL gate lock', async () => {
  await fixture(async (a, b) => {
    const first = await store.saveVerifiedGrant(a, { ...grant(), expectedRevision: 0 });
    const independent = grant('99456002');
    await store.saveVerifiedGrant(b, { ...independent, expectedRevision: 0 });
    await due(first.accountId);
    const prepared = await store.prepareRefresh(a);
    assert.equal(prepared.status, 'prepared');
    if (prepared.status !== 'prepared') return;
    await store.dispatchRefresh(a, prepared.operationId);
    await store.failRefresh(a, prepared.operationId);
    const blocker = await pool.getConnection();
    const fake = fakeProvider(grant('99456002'));
    let request: Promise<unknown> | undefined;
    try {
      await blocker.beginTransaction();
      await blocker.query('SELECT generation FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=? FOR UPDATE', [a.applicationId, a.environment]);
      const svc = service(b, fake.provider);
      request = Promise.all([svc.getUsableAccess(b), svc.refresh(b)]);
      const result = await Promise.race([request, delay(1000).then(() => null)]);
      assert.ok(result !== null, 'Valid unrelated seller must not acquire the gate');
      const [access, state] = result as [Awaited<ReturnType<typeof svc.getUsableAccess>>, { status: string }];
      assert.ok(access.accessToken === independent.accessToken);
      assert.equal(state.status, 'ready');
      assert.equal(fake.calls.length, 0);
    } finally { await blocker.rollback(); blocker.release(); if (request) await request; }
  });
});

test('3B: uncertainty retains encrypted rotating pair before identity failure and forbids another token POST', async () => {
  await fixture(async a => {
    const initial = grant();
    const first = await store.saveVerifiedGrant(a, { ...initial, expectedRevision: 0 });
    await due(first.accountId);
    let posts = 0;
    const next = grant();
    const fake: typeof fetch = async url => {
      if (String(url).endsWith('/oauth/token')) {
        posts++;
        return new Response(JSON.stringify({ access_token: next.accessToken, refresh_token: next.refreshToken,
          token_type: 'bearer', user_id: Number(next.sellerId), live_mode: false, expires_in: 3600, scope: next.scopes.join(' ') }), { status: 200 });
      }
      throw new Error('fixture identity uncertainty');
    };
    const svc = service(a, createMpOAuthProvider(fake));
    await assert.rejects(svc.refresh(a), code('EXCHANGE_REVIEW_REQUIRED'));
    await assert.rejects(svc.refresh(a), code('EXCHANGE_REVIEW_REQUIRED'));
    const [op] = await sql('SELECT state,result_ciphertext FROM mp_oauth_operations WHERE application_id=?', [a.applicationId]);
    assert.equal(op.state, 'uncertain');
    assert.ok(typeof op.result_ciphertext === 'string' && !op.result_ciphertext.includes(next.refreshToken));
    assert.equal((await store.getOAuthStatus(a)).credentialStatus, 'review_required');
    assert.equal(posts, 1);
  });
});

test('3B: prepared crash and dispatched/no-response state keep durable fence without automatic retry', async () => {
  await fixture(async (a, b) => {
    const first = await store.saveVerifiedGrant(a, { ...grant(), expectedRevision: 0 });
    await due(first.accountId);
    const prepared = await store.prepareRefresh(a);
    assert.equal(prepared.status, 'prepared');
    if (prepared.status !== 'prepared') return;
    const [before] = await sql('SELECT state,dispatched_at FROM mp_oauth_operations WHERE id=?', [prepared.operationId]);
    assert.equal(before.state, 'prepared');
    assert.equal(before.dispatched_at, null);
    await assert.rejects(store.dispatchRefresh(b, prepared.operationId), code('NOT_FOUND'));
    await store.dispatchRefresh(a, prepared.operationId);
    await assert.rejects(store.dispatchRefresh(a, prepared.operationId), code('EXCHANGE_REVIEW_REQUIRED'));
    await sql('UPDATE mp_oauth_exchange_gates SET deadline_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE application_id=?', [a.applicationId]);
    await store.getOAuthStatus(a);
    const [after] = await sql('SELECT state,result_ciphertext FROM mp_oauth_operations WHERE id=?', [prepared.operationId]);
    assert.equal(after.state, 'uncertain');
    assert.equal(after.result_ciphertext, null);
    assert.ok(await store.createAttempt(b, uri)); // Starting reauthorization must remain possible.
    await assert.rejects(store.prepareRefresh(a), code('EXCHANGE_REVIEW_REQUIRED'));
  });
});

test('3B: unlink while refreshing preserves historical access/shared grant without reconnecting the local', async () => {
  await fixture(async (a, b) => {
    const initial = grant();
    const first = await store.saveVerifiedGrant(a, { ...initial, expectedRevision: 0 });
    const shared = await store.saveVerifiedGrant(b, { ...initial, expectedRevision: 1 });
    await due(first.accountId);
    const next = grant();
    const id = await manualPrepared(a, next);
    await store.disconnectCurrentBinding(a);
    await store.commitRefresh(a, id);
    assert.equal(await store.getCurrentBinding(a), null);
    assert.equal((await store.getCurrentBinding(b))?.id, shared.id);
    const historical = await store.readCredentialsForBinding(a, first.id);
    assert.ok(historical.refreshToken === next.refreshToken);
    assert.deepEqual((await store.getEvents(a)).map(event => event.type), ['connected','disconnected']);
  });
});

test('3B: failed persistence rolls back pair, retains result and allows only replaying the SAME local commit', async () => {
  await fixture(async a => {
    const initial = grant();
    const binding = await store.saveVerifiedGrant(a, { ...initial, expectedRevision: 0 });
    await due(binding.accountId);
    const next = grant();
    const id = await manualPrepared(a, next);
    const failing = createMpOAuthStore({ getConnection: async () => {
      const actual = await pool.getConnection();
      return new Proxy(actual, { get(target, key) {
        if (key === 'query') return (text: unknown, ...args: unknown[]) => {
          const values = args[0];
          if (typeof text === 'string' && text.includes("UPDATE mp_oauth_operations SET state='committed'")
            && Array.isArray(values)) throw new Error('fixture SQL failure');
          return Reflect.apply(target.query, target, [text, ...args]);
        };
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    } }, cipher);
    await assert.rejects(failing.commitRefresh(a, id), code('PERSISTENCE_UNAVAILABLE'));
    const unchanged = await store.readCredentialsForBinding(a, binding.id);
    assert.ok(unchanged.refreshToken === initial.refreshToken);
    const [retained] = await sql('SELECT state,result_ciphertext FROM mp_oauth_operations WHERE id=?', [id]);
    assert.equal(retained.state, 'result_retained');
    assert.ok(retained.result_ciphertext);
    await store.commitRefresh(a, id);
    await store.commitRefresh(a, id);
    const pair = await store.readCredentialsForBinding(a, binding.id);
    assert.ok(pair.refreshToken === next.refreshToken);
    assert.equal(pair.binding.credentialRevision, 2);
  });
});

test('3B: lost commit acknowledgement does not issue another refresh and returns fresh credentials on retry', async () => {
  await fixture(async a => {
    const binding = await store.saveVerifiedGrant(a, { ...grant(), expectedRevision: 0 });
    await due(binding.accountId);
    let lost = false;
    const db: Pick<Pool, 'getConnection'> = { getConnection: async () => {
      const actual = await pool.getConnection();
      let changedPair = false;
      return new Proxy(actual, { get(target, key) {
        if (key === 'query') return (text: unknown, ...args: unknown[]) => {
          if (typeof text === 'string' && text.includes('UPDATE mp_oauth_accounts SET credentials_ciphertext')) changedPair = true;
          return Reflect.apply(target.query, target, [text, ...args]);
        };
        if (key === 'commit') return async () => {
          await target.commit();
          if (changedPair && !lost) { lost = true; throw new Error('fixture lost ack'); }
        };
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    } };
    const storage = createMpOAuthStore(db, cipher);
    const next = grant();
    const fake = fakeProvider(next);
    const svc = service(a, fake.provider, storage);
    await assert.rejects(svc.refresh(a), code('PERSISTENCE_UNAVAILABLE'));
    assert.equal((await svc.refresh(a)).status, 'ready');
    assert.equal(fake.calls.length, 1);
    assert.ok((await store.readCredentialsForBinding(a, binding.id)).refreshToken === next.refreshToken);
  });
});

test('3B: auth-code and refresh share the journal/gate; response survives later validation failure', async () => {
  await fixture(async (a, b) => {
    const initial = grant();
    const binding = await store.saveVerifiedGrant(a, { ...initial, expectedRevision: 0 });
    await due(binding.accountId);
    const attempt = await store.createAttempt(b, uri);
    const claimed = await store.claimCallback(b.applicationId, b.environment, attempt.state);
    await assert.rejects(store.prepareRefresh(a), code('AUTHORIZATION_BUSY'));
    const raw: OAuthTokenResult = { ...grant('99456002'), environment: b.environment };
    await store.retainAuthorizationResult(b, claimed.attemptId, raw);
    await store.failCallback(b, claimed.attemptId);
    const [op] = await sql("SELECT state,result_ciphertext FROM mp_oauth_operations WHERE application_id=? AND kind='authorization_code'", [a.applicationId]);
    assert.equal(op.state, 'uncertain');
    assert.ok(op.result_ciphertext && !String(op.result_ciphertext).includes(raw.refreshToken));
    const refresh = await store.prepareRefresh(a);
    assert.equal(refresh.status, 'prepared'); // B is known and unrelated; no durable global gate.
    if (refresh.status === 'prepared') await store.failRefresh(a, refresh.operationId);
  });
});
