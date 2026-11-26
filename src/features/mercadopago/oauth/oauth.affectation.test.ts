import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { pool } from '../../../config/db';
import { CredentialCipher } from './credentialCipher';
import { createMpOAuthStore } from './oauth.store';
import { createOAuthJournal, type OAuthOperation } from './oauth.journal';
import { createMpOAuthService } from './oauth.service';
import { createMpOAuthProvider } from './oauth.provider';
import { MpOAuthError, type ExchangedOAuthGrant, type OAuthContext } from './oauth.types';

const cipher = new CredentialCipher('v1', new Map([['v1', randomBytes(32)]]));
const store = createMpOAuthStore(pool, cipher);
const journal = createOAuthJournal(cipher);
const uri = 'https://agenda-estilista-production.up.railway.app/api/mercadopago/oauth/callback';
const hasCode = (expected: string) => (error: unknown) => error instanceof MpOAuthError && error.code === expected;
function grant(sellerId = '98765001'): ExchangedOAuthGrant {
  return { sellerId, accessToken: `fixture-access-${randomUUID()}`, refreshToken: `fixture-refresh-${randomUUID()}`,
    scopes: ['read','write','offline_access'], expiresInSeconds: 3600 };
}
async function sql<T extends RowDataPacket[] | ResultSetHeader = RowDataPacket[]>(query: string, args: unknown[] = []): Promise<T> {
  try { const [result] = await pool.query<T>(query, args); return result; }
  catch (error: unknown) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : '';
    throw new Error(code === 'ER_CHECK_CONSTRAINT_VIOLATED' ? 'ER_CHECK_CONSTRAINT_VIOLATED' : 'AFFECTATION_FIXTURE_FAILURE');
  }
}
async function fixture(run: (a: OAuthContext, b: OAuthContext) => Promise<void>) {
  const app = `4${BigInt(`0x${randomBytes(10).toString('hex')}`).toString()}`;
  const locals: number[] = [];
  try {
    const contexts: OAuthContext[] = [];
    for (let index = 0; index < 2; index++) {
      const name = `oauth-impact-${randomUUID()}`;
      const local = await sql<ResultSetHeader>("INSERT INTO locales(nombre,slug,business_type) VALUES (?,?,'PET_GROOMING')", [name, name]);
      locals.push(local.insertId);
      const user = await sql<ResultSetHeader>("INSERT INTO usuarios(local_id,email,rol) VALUES (?,?,'admin')", [local.insertId, `${name}@test.invalid`]);
      contexts.push({ localId: local.insertId, userId: user.insertId, applicationId: app, environment: 'test' });
    }
    await run(contexts[0], contexts[1]);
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
async function claim(ctx: OAuthContext) {
  const attempt = await store.createAttempt(ctx, uri);
  await store.claimCallback(ctx.applicationId, ctx.environment, attempt.state);
  return attempt;
}
function svc(ctx: OAuthContext, fetchDouble: typeof fetch, storage = store) {
  return createMpOAuthService({ clientId: ctx.applicationId, clientSecret: 'fixture-only',
    environment: ctx.environment, frontendUrl: 'https://frontend.test' }, storage, createMpOAuthProvider(fetchDouble));
}
function token(next: ExchangedOAuthGrant) {
  return new Response(JSON.stringify({ user_id: Number(next.sellerId), access_token: next.accessToken,
    refresh_token: next.refreshToken, token_type: 'bearer', expires_in: next.expiresInSeconds,
    scope: next.scopes.join(' '), live_mode: false }), { status: 200 });
}
after(async () => { await pool.end(); });

test('ordering: token-response subject fences only its seller before /users/me, not another environment', async () => {
  await fixture(async (a, b) => {
    const previous = grant();
    const aBinding = await store.saveVerifiedGrant(a, { ...previous, expectedRevision: 0 });
    await store.saveVerifiedGrant(b, { ...grant('98765002'), expectedRevision: 0 });
    const production = { ...b, environment: 'production' as const };
    const isolated = grant('98765002');
    await store.saveVerifiedGrant(production, { ...isolated, expectedRevision: 0 });
    let posts = 0;
    const next = grant();
    const fake: typeof fetch = async url => {
      if (String(url).endsWith('/oauth/token')) { posts++; return token(next); }
      throw new Error('fixture identity timeout');
    };
    const service = svc(a, fake);
    const state = new URL((await service.start(a)).authorizationUrl).searchParams.get('state')!;
    await service.callback({ state, code: 'fixture-code' });
    const [operation] = await sql('SELECT state,impact_scope FROM mp_oauth_operations WHERE application_id=?', [a.applicationId]);
    assert.equal(operation.state, 'uncertain');
    assert.equal(operation.impact_scope, 'seller');
    assert.equal(await store.readUsableAccess(a), null);
    assert.ok(await store.readUsableAccess(b));
    await assert.rejects(service.getUsableAccess(a), hasCode('EXCHANGE_REVIEW_REQUIRED'));
    assert.ok(await service.getUsableAccess(b));
    assert.equal((await store.getOAuthStatus(a)).credentialStatus, 'review_required');
    assert.equal((await store.getOAuthStatus(b)).credentialStatus, 'ready');
    const untouched = await store.readCredentialsForBinding(a, aBinding.id);
    assert.ok(untouched.accessToken === previous.accessToken); // Retention is not permission to use.
    assert.ok((await store.readUsableAccess(production))?.accessToken === isolated.accessToken);
    assert.equal(posts, 1);
  });
});

test('REVIEW H1: proven seller narrows uncertainty before staging failure; unrelated vendor stays on fast path', async () => {
  await fixture(async (a, b) => {
    await store.saveVerifiedGrant(a, { ...grant(), expectedRevision: 0 });
    const unrelated = grant('98765002');
    await store.saveVerifiedGrant(b, { ...unrelated, expectedRevision: 0 });
    const next = grant();
    let posts = 0;
    const fake: typeof fetch = async url => {
      if (String(url).endsWith('/oauth/token')) { posts++; return token(next); }
      return new Response(JSON.stringify({ id: Number(next.sellerId) }), { status: 200 });
    };
    const storage = { ...store, stageCallbackGrant: async () => { throw new MpOAuthError('PERSISTENCE_UNAVAILABLE'); } };
    const service = svc(a, fake, storage);
    const state = new URL((await service.start(a)).authorizationUrl).searchParams.get('state')!;
    await service.callback({ state, code: 'fixture-code' });
    const [op] = await sql('SELECT state,impact_scope,affected_seller_id FROM mp_oauth_operations WHERE application_id=?', [a.applicationId]);
    assert.equal(op.state, 'uncertain');
    assert.equal(op.impact_scope, 'seller');
    assert.equal(op.affected_seller_id, next.sellerId);
    assert.equal(await store.readUsableAccess(a), null);
    assert.ok((await service.getUsableAccess(b)).accessToken === unrelated.accessToken);
    assert.equal((await service.refresh(b)).status, 'ready');
    assert.equal((await store.getOAuthStatus(b)).credentialStatus, 'ready');
    await assert.rejects(service.getUsableAccess(a), hasCode('EXCHANGE_REVIEW_REQUIRED'));
    assert.equal(posts, 1);
  });
});

test('ordering: legacy unknown is advisory and cannot retain the global mutex', async () => {
  await fixture(async (a, b) => {
    await store.saveVerifiedGrant(a, { ...grant(), expectedRevision: 0 });
    await store.saveVerifiedGrant(b, { ...grant('98765002'), expectedRevision: 0 });
    const id = randomUUID();
    await sql(`INSERT INTO mp_oauth_operations(id,application_id,environment,local_id,kind,state,fence,
      oauth_attempt_id,prepared_at,deadline_at) VALUES (?,?,?,?,'authorization_code','uncertain',99,999,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
    [id, a.applicationId, a.environment, a.localId]);
    await sql(`UPDATE mp_oauth_exchange_gates SET generation=99,phase='uncertain',owner_local_id=?,owner_attempt_id=999,
      operation_id=?,deadline_at=UTC_TIMESTAMP(3) WHERE application_id=? AND environment=?`, [a.localId, id, a.applicationId, a.environment]);
    for (const ctx of [a, b]) {
      assert.ok(await store.readUsableAccess(ctx));
      assert.equal((await store.prepareRefresh(ctx)).status, 'ready');
    }
    const attempt = await store.createAttempt(b, uri);
    await store.claimCallback(b.applicationId, b.environment, attempt.state);
    const [gate] = await sql('SELECT generation,phase FROM mp_oauth_exchange_gates WHERE application_id=?', [a.applicationId]);
    assert.equal(gate.generation, 100);
    assert.equal(gate.phase, 'exchanging');
    await store.failCallback(b, attempt.attemptId);
    assert.ok(await store.createAttempt(a, uri));
  });
});

test('REVIEW H1/AAD: narrowing subject preserves v006 envelope, does not permit cross-actor verification or release fence', async () => {
  await fixture(async (a, b) => {
    const attempt = await claim(a);
    const next = grant();
    await store.retainAuthorizationResult(a, attempt.attemptId, { ...next, environment: a.environment });
    const [before] = await sql<OAuthOperation[]>(`SELECT *,DATE_FORMAT(token_expires_at,'%Y-%m-%d %H:%i:%s.%f') AS token_expires_at
      FROM mp_oauth_operations WHERE application_id=?`, [a.applicationId]);
    const aad006 = `operation:${a.applicationId}:${a.environment}:${a.localId}:${a.userId}:${before.id}:${before.fence}:authorization_code:null:null`;
    const legacyEnvelope = cipher.encrypt(JSON.stringify({ ...next, environment: a.environment, tokenExpiresAt: before.token_expires_at }), aad006);
    await sql('UPDATE mp_oauth_operations SET result_ciphertext=? WHERE id=? AND local_id=?', [legacyEnvelope, before.id, a.localId]);
    await assert.rejects(store.verifyAuthorizationResult(b, attempt.attemptId, next), hasCode('ATTEMPT_UNAVAILABLE'));
    await store.verifyAuthorizationResult(a, attempt.attemptId, next);
    const [afterRow] = await sql<OAuthOperation[]>(`SELECT *,DATE_FORMAT(token_expires_at,'%Y-%m-%d %H:%i:%s.%f') AS token_expires_at
      FROM mp_oauth_operations WHERE id=? AND local_id=?`, [before.id, a.localId]);
    assert.equal(afterRow.account_id, null);
    assert.equal(afterRow.base_revision, null);
    assert.equal(afterRow.result_ciphertext, legacyEnvelope);
    assert.equal(afterRow.impact_scope, 'seller');
    assert.ok(journal.readResult(afterRow).refreshToken === next.refreshToken);
    const [gate] = await sql('SELECT phase,generation FROM mp_oauth_exchange_gates WHERE application_id=?', [a.applicationId]);
    assert.equal(gate.phase, 'exchanging');
    assert.equal(gate.generation, before.fence);
  });
});

for (const reconnect of [false, true]) {
  test(`REVIEW H2: ${reconnect ? 'reconnection' : 'new authorization'} snapshots full association atomically before purge and survives local hard delete`, async () => {
    await fixture(async a => {
      if (reconnect) await store.saveVerifiedGrant(a, { ...grant(), expectedRevision: 0 });
      const attempt = await claim(a);
      const next = grant();
      await store.retainAuthorizationResult(a, attempt.attemptId, { ...next, environment: a.environment });
      await store.verifyAuthorizationResult(a, attempt.attemptId, next);
      await store.stageCallbackGrant(a, attempt.attemptId, next);
      const confirmed = await store.confirmCallback(a, attempt.attemptId);
      assert.equal(confirmed.status, 'confirmed');
      if (confirmed.status !== 'confirmed') return;
      const [op] = await sql('SELECT * FROM mp_oauth_operations WHERE application_id=?', [a.applicationId]);
      assert.equal(op.account_id, confirmed.binding.accountId);
      assert.equal(op.binding_id, confirmed.binding.id);
      assert.equal(op.seller_id, next.sellerId);
      assert.equal(op.base_revision, reconnect ? 1 : 0);
      assert.equal(op.result_revision, reconnect ? 2 : 1);
      assert.equal(op.association_status, 'complete');
      assert.equal(op.impact_scope, 'none');
      assert.equal(op.result_ciphertext, null);
      assert.ok((await store.readUsableAccess(a))?.accessToken === next.accessToken);
      await sql('DELETE FROM usuarios WHERE local_id=?', [a.localId]);
      await sql('DELETE FROM locales WHERE id=?', [a.localId]);
      const [retained] = await sql('SELECT account_id,binding_id,seller_id,base_revision,result_revision FROM mp_oauth_operations WHERE id=? AND application_id=?', [op.id, a.applicationId]);
      assert.deepEqual(retained, { account_id: op.account_id, binding_id: op.binding_id, seller_id: next.sellerId,
        base_revision: op.base_revision, result_revision: op.result_revision });
      const [audit] = await sql("SELECT COUNT(*) AS total FROM mp_oauth_operation_events WHERE operation_id=? AND event_type='committed'", [op.id]);
      assert.equal(Number(audit.total), 1);
    });
  });
}

test('REVIEW H1: expired unconfirmed known exchange retains affectation instead of reviving the old credential', async () => {
  await fixture(async (a, b) => {
    const previous = await store.saveVerifiedGrant(a, { ...grant(), expectedRevision: 0 });
    const other = grant('98765002');
    await store.saveVerifiedGrant(b, { ...other, expectedRevision: 0 });
    const attempt = await claim(a);
    const next = grant();
    await store.retainAuthorizationResult(a, attempt.attemptId, { ...next, environment: a.environment });
    await store.verifyAuthorizationResult(a, attempt.attemptId, next);
    await store.stageCallbackGrant(a, attempt.attemptId, next);
    await sql('UPDATE mp_oauth_attempts SET confirmation_expires_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?', [attempt.attemptId, a.localId]);
    assert.equal((await store.getOAuthStatus(a)).credentialStatus, 'review_required');
    const [op] = await sql('SELECT state,impact_scope,seller_id,account_id,binding_id,base_revision,result_revision,result_ciphertext FROM mp_oauth_operations WHERE application_id=?', [a.applicationId]);
    assert.equal(op.state, 'closed_unconfirmed');
    assert.equal(op.impact_scope, 'seller');
    assert.equal(op.seller_id, next.sellerId);
    assert.equal(op.account_id, previous.accountId);
    assert.equal(op.binding_id, previous.id);
    assert.equal(op.base_revision, 1);
    assert.equal(op.result_revision, null); // No credential was applied: never invent a resulting revision.
    assert.equal(op.result_ciphertext, null);
    assert.equal(await store.readUsableAccess(a), null);
    assert.ok((await store.readUsableAccess(b))?.accessToken === other.accessToken);
  });
});

test('REVIEW H2: audit failure rolls association/purge/binding back together; the original AAD remains usable', async () => {
  await fixture(async a => {
    const attempt = await claim(a);
    const next = grant();
    await store.retainAuthorizationResult(a, attempt.attemptId, { ...next, environment: a.environment });
    await store.verifyAuthorizationResult(a, attempt.attemptId, next);
    await store.stageCallbackGrant(a, attempt.attemptId, next);
    const failing = createMpOAuthStore({ getConnection: async () => {
      const actual = await pool.getConnection();
      return new Proxy(actual, { get(target, key) {
        if (key === 'query') return (text: unknown, ...args: unknown[]) => {
          if (typeof text === 'string' && text.includes('INSERT INTO mp_oauth_operation_events')
            && Array.isArray(args[0]) && args[0][2] === 'committed') throw new Error('fixture audit failure');
          return Reflect.apply(target.query, target, [text, ...args]);
        };
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    } }, cipher);
    await assert.rejects(failing.confirmCallback(a, attempt.attemptId), hasCode('PERSISTENCE_UNAVAILABLE'));
    const [op] = await sql<OAuthOperation[]>(`SELECT *,DATE_FORMAT(token_expires_at,'%Y-%m-%d %H:%i:%s.%f') AS token_expires_at
      FROM mp_oauth_operations WHERE application_id=?`, [a.applicationId]);
    assert.equal(op.state, 'result_retained');
    assert.equal(op.account_id, null);
    assert.equal(op.base_revision, null);
    assert.equal(op.association_status, 'unresolved');
    assert.ok(journal.readResult(op).refreshToken === next.refreshToken);
    assert.equal(await store.getCurrentBinding(a), null);
    const [count] = await sql('SELECT COUNT(*) AS total FROM mp_oauth_accounts WHERE application_id=?', [a.applicationId]);
    assert.equal(Number(count.total), 0);
    assert.equal((await store.confirmCallback(a, attempt.attemptId)).status, 'confirmed');
  });
});
