import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { pool } from '../../../config/db';
import { CredentialCipher } from './credentialCipher';
import { createMpOAuthStore } from './oauth.store';
import { createMpOAuthService } from './oauth.service';
import { MpOAuthError, type OAuthContext, type ExchangedOAuthGrant } from './oauth.types';

const cipher = new CredentialCipher('v1', new Map([['v1', randomBytes(32)]]));
const store = createMpOAuthStore(pool, cipher);
const redirectUri = 'https://agenda-estilista-production.up.railway.app/api/mercadopago/oauth/callback';
const code = (expected: string) => (error: unknown) => error instanceof MpOAuthError && error.code === expected;
function grant(sellerId = '9012345', seconds = 3600): ExchangedOAuthGrant {
  return { sellerId, accessToken: `fixture-access-${randomUUID()}`, refreshToken: `fixture-refresh-${randomUUID()}`,
    expiresInSeconds: seconds, scopes: ['read', 'write', 'offline_access'] };
}
async function query(sql: string, args: unknown[] = []): Promise<RowDataPacket[]> {
  try { const [rows] = await pool.query<RowDataPacket[]>(sql, args); return rows; }
  catch { throw new Error('LOCAL_REVIEW_FIXTURE_SQL_FAILED'); }
}
async function fixture(run: (a: OAuthContext, b: OAuthContext) => Promise<void>) {
  const appId = `6${BigInt(`0x${randomBytes(10).toString('hex')}`).toString()}`;
  const locals: number[] = [];
  try {
    const contexts: OAuthContext[] = [];
    for (let index = 0; index < 2; index++) {
      const name = `oauth-review-${randomUUID()}`;
      const [local] = await pool.query<ResultSetHeader>("INSERT INTO locales(nombre,slug,business_type) VALUES (?,?,'PET_GROOMING')", [name, name]);
      locals.push(local.insertId);
      const [user] = await pool.query<ResultSetHeader>("INSERT INTO usuarios(local_id,email,rol) VALUES (?,?,'admin')", [local.insertId, `${name}@test.invalid`]);
      contexts.push({ localId: local.insertId, userId: user.insertId, applicationId: appId, environment: 'test' });
    }
    await run(contexts[0], contexts[1]);
  } finally {
    // These grants/gates belong only to this random test application, never to another tenant.
    for (const local of locals) {
      await query('DELETE FROM usuarios WHERE local_id=?', [local]);
      await query('DELETE FROM locales WHERE id=?', [local]);
    }
    await query('DELETE FROM mp_oauth_accounts WHERE application_id=?', [appId]);
    await query('DELETE FROM mp_oauth_exchange_gates WHERE application_id=?', [appId]);
    await query('DELETE FROM mp_oauth_operations WHERE application_id=?', [appId]);
  }
}
async function claim(ctx: OAuthContext) {
  const attempt = await store.createAttempt(ctx, redirectUri);
  const claimed = await store.claimCallback(ctx.applicationId, ctx.environment, attempt.state);
  return { attempt, claimed };
}
after(async () => { await pool.end(); });

test('review H2: seller-unknown callbacks are serialized BEFORE HTTP, across locals, through confirmation', async () => {
  await fixture(async (a, b) => {
    const attemptA = await store.createAttempt(a, redirectUri);
    const attemptB = await store.createAttempt(b, redirectUri);
    let entered!: () => void;
    const enteredRemote = new Promise<void>(resolve => { entered = resolve; });
    let finish!: (value: ExchangedOAuthGrant) => void;
    let remoteCalls = 0;
    const service = createMpOAuthService({ clientId: a.applicationId, clientSecret: 'fixture-only', environment: 'test',
      frontendUrl: 'https://frontend.test' }, store, { exchangeAuthorizationCode: () => {
      remoteCalls++;
      entered();
      return new Promise<ExchangedOAuthGrant>(resolve => { finish = resolve; });
    } });
    const pendingA = service.callback({ state: attemptA.state, code: 'fixture-code-A' });
    await enteredRemote;
    const responseB = await service.callback({ state: attemptB.state, code: 'fixture-code-B' });
    assert.equal(new URL(responseB.redirectUrl).searchParams.get('mp_oauth'), 'error');
    assert.equal(remoteCalls, 1);
    const initial = grant();
    finish(initial);
    await pendingA;
    await assert.rejects(store.createAttempt(b, redirectUri), code('AUTHORIZATION_BUSY'));
    const confirmedA = await store.confirmCallback(a, attemptA.attemptId);
    assert.equal(confirmedA.status, 'confirmed');
    if (confirmedA.status !== 'confirmed') return;
    const next = await claim(b);
    const newer = grant(initial.sellerId);
    await store.stageCallbackGrant(b, next.attempt.attemptId, newer);
    const confirmedB = await store.confirmCallback(b, next.attempt.attemptId);
    assert.equal(confirmedB.status, 'confirmed');
    // An old callback cannot overwrite B even after the gate becomes idle again.
    await assert.rejects(store.stageCallbackGrant(a, attemptA.attemptId, initial), code('ATTEMPT_UNAVAILABLE'));
    const saved = await store.readCredentialsForBinding(a, confirmedA.binding.id);
    assert.ok(saved.accessToken === newer.accessToken && saved.refreshToken === newer.refreshToken);
    const [gate] = await query('SELECT generation,phase FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=?', [a.applicationId, a.environment]);
    assert.equal(gate.generation, 2);
    assert.equal(gate.phase, 'idle');
  });
});

test('review H2: ambiguous exchange never expires into a new owner; delayed remote result is fenced', async () => {
  await fixture(async (a, b) => {
    const initial = grant();
    const connected = await store.saveVerifiedGrant(a, { ...initial, expectedRevision: 0 });
    const { attempt, claimed } = await claim(a);
    await store.failCallback(claimed.context, claimed.attemptId);
    await query('UPDATE mp_oauth_exchange_gates SET deadline_at=TIMESTAMPADD(SECOND,-60,UTC_TIMESTAMP(3)) WHERE application_id=? AND environment=?',
      [a.applicationId, a.environment]);
    await assert.rejects(store.createAttempt(b, redirectUri), code('EXCHANGE_REVIEW_REQUIRED'));
    await assert.rejects(store.stageCallbackGrant(a, attempt.attemptId, grant()), code('ATTEMPT_UNAVAILABLE'));
    await assert.rejects(store.saveVerifiedGrant(b, { ...grant(), expectedRevision: 1 }), code('EXCHANGE_REVIEW_REQUIRED'));
    const saved = await store.readCredentialsForBinding(a, connected.id);
    assert.ok(saved.accessToken === initial.accessToken && saved.refreshToken === initial.refreshToken);
    const [gate] = await query('SELECT generation,phase FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=?', [a.applicationId, a.environment]);
    assert.equal(gate.generation, 1);
    assert.equal(gate.phase, 'uncertain');
  });
});

test('review H3: original state expiry cannot admit a second attempt while exchange deadline remains live', async () => {
  await fixture(async a => {
    const { attempt } = await claim(a);
    await query(`UPDATE mp_oauth_attempts SET created_at=TIMESTAMPADD(SECOND,-602,UTC_TIMESTAMP(3)),
      consumed_at=TIMESTAMPADD(SECOND,-2,UTC_TIMESTAMP(3)),expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3))
      WHERE id=? AND local_id=?`, [attempt.attemptId, a.localId]);
    assert.equal((await store.getOAuthStatus(a)).authorizationInProgress, true);
    await assert.rejects(store.createAttempt(a, redirectUri), code('AUTHORIZATION_BUSY'));
    await store.stageCallbackGrant(a, attempt.attemptId, grant());
    assert.equal((await store.confirmCallback(a, attempt.attemptId)).status, 'confirmed');
  });
});

test('review H3: elapsed exchange window is quarantined, never restarted or staged after deadline', async () => {
  await fixture(async (a, b) => {
    const { attempt } = await claim(a);
    await query(`UPDATE mp_oauth_attempts SET created_at=TIMESTAMPADD(SECOND,-100,UTC_TIMESTAMP(3)),
      consumed_at=TIMESTAMPADD(SECOND,-31,UTC_TIMESTAMP(3)),exchange_deadline_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3))
      WHERE id=? AND local_id=?`, [attempt.attemptId, a.localId]);
    await query('UPDATE mp_oauth_exchange_gates SET deadline_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE application_id=? AND environment=?', [a.applicationId, a.environment]);
    assert.equal((await store.getOAuthStatus(a)).authorizationInProgress, false);
    await assert.rejects(store.stageCallbackGrant(a, attempt.attemptId, grant()), code('ATTEMPT_UNAVAILABLE'));
    await assert.rejects(store.createAttempt(b, redirectUri), code('EXCHANGE_REVIEW_REQUIRED'));
  });
});

test('review H4: confirmation preserves the absolute provider deadline instead of restarting expires_in', async () => {
  await fixture(async a => {
    const { attempt } = await claim(a);
    await store.stageCallbackGrant(a, attempt.attemptId, grant());
    const [row] = await query("SELECT DATE_FORMAT(pending_token_expires_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS expiry FROM mp_oauth_attempts WHERE id=? AND local_id=?", [attempt.attemptId, a.localId]);
    await delay(30);
    const result = await store.confirmCallback(a, attempt.attemptId);
    assert.equal(result.status, 'confirmed');
    if (result.status === 'confirmed') assert.equal(result.binding.expiresAt, row.expiry);
  });
});

test('review H4: a token that expires during confirmation wait cannot create a binding', async () => {
  await fixture(async a => {
    const { attempt } = await claim(a);
    await store.stageCallbackGrant(a, attempt.attemptId, grant('9012345', 1));
    await delay(1100);
    await assert.rejects(store.confirmCallback(a, attempt.attemptId), code('ATTEMPT_UNAVAILABLE'));
    assert.equal(await store.getCurrentBinding(a), null);
  });
});

test('review H3: confirmation rechecks its deadline AFTER waiting for the shared account lock', { timeout: 15000 }, async () => {
  await fixture(async a => {
    const original = grant();
    const binding = await store.saveVerifiedGrant(a, { ...original, expectedRevision: 0 });
    const { attempt } = await claim(a);
    await store.stageCallbackGrant(a, attempt.attemptId, grant());
    const blocker = await pool.getConnection();
    let reached!: () => void;
    const reachedAccount = new Promise<void>(resolve => { reached = resolve; });
    const instrumented = createMpOAuthStore({ getConnection: async () => {
      const actual = await pool.getConnection();
      return new Proxy(actual, { get(target, property) {
        if (property === 'query') return (sql: unknown, ...args: unknown[]) => {
          if (typeof sql === 'string' && sql.includes('SELECT id, credential_revision, credentials_ciphertext') && sql.includes('FOR UPDATE')) reached();
          return Reflect.apply(target.query, target, [sql, ...args]);
        };
        const value: unknown = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    } }, cipher);
    let pending: Promise<unknown> | undefined;
    try {
      await blocker.beginTransaction();
      await blocker.query('SELECT id FROM mp_oauth_accounts WHERE id=? FOR UPDATE', [binding.accountId]);
      await query('UPDATE mp_oauth_attempts SET confirmation_expires_at=TIMESTAMPADD(SECOND,2,UTC_TIMESTAMP(3)) WHERE id=? AND local_id=?', [attempt.attemptId, a.localId]);
      pending = instrumented.confirmCallback(a, attempt.attemptId);
      // Attach rejection handling before releasing the barrier to avoid unhandled failures.
      const rejected = assert.rejects(pending, code('ATTEMPT_UNAVAILABLE'));
      await reachedAccount;
      await delay(2100);
      await blocker.commit();
      await rejected;
      const saved = await store.readCredentialsForBinding(a, binding.id);
      assert.ok(saved.accessToken === original.accessToken && saved.refreshToken === original.refreshToken);
      assert.equal(saved.binding.credentialRevision, 1);
      assert.equal((await store.getEvents(a)).length, 1);
    } finally {
      await blocker.rollback();
      blocker.release();
      if (pending) await pending.catch(() => undefined);
    }
  });
});
