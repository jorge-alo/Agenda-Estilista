import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import type { QueryResult, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { pool } from '../../../config/db';
import { CredentialCipher } from './credentialCipher';
import { createMpOAuthStore } from './oauth.store';
import { MpOAuthError, type OAuthContext, type VerifiedGrant } from './oauth.types';

// Requires pagos.test.setup.ts: verified agenda_mysql/agenda_db, without reading .env.
const key1 = randomBytes(32);
const key2 = randomBytes(32);
const cipher = new CredentialCipher('v1', new Map([['v1', key1]]));
const store = createMpOAuthStore(pool, cipher);
const callback = 'https://local-backend.example/api/mercadopago/oauth/callback';
const hasCode = (code: string) => (error: unknown) => error instanceof MpOAuthError && error.code === code && !('cause' in error);

// Fixtures/errors never send SQL or credential-bearing row values to the test reporter.
async function query<T extends QueryResult>(sql: string, args: unknown[] = []): Promise<T> {
  try { const [rows] = await pool.query<T>(sql, args); return rows; }
  catch (error: unknown) {
    const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : '';
    const allowed = ['ER_DUP_ENTRY', 'ER_NO_REFERENCED_ROW_2', 'ER_CHECK_CONSTRAINT_VIOLATED', 'ER_SIGNAL_EXCEPTION'];
    throw new Error(allowed.includes(code) ? code : 'LOCAL_OAUTH_FIXTURE_FAILURE');
  }
}
function grant(sellerId = '900001', expectedRevision = 0): VerifiedGrant {
  return { sellerId, expectedRevision, accessToken: `fixture-access-${randomUUID()}`,
    refreshToken: `fixture-refresh-${randomUUID()}`, scopes: ['write', 'offline_access', 'read'], expiresInSeconds: 3600 };
}
interface Fixture { a: OAuthContext; b: OAuthContext; c: OAuthContext; otherAdmin: number }
async function fixture(run: (value: Fixture) => Promise<void>): Promise<void> {
  const locals: number[] = [];
  const applicationId = `8${BigInt('0x' + randomBytes(10).toString('hex')).toString()}`;
  try {
    const contexts: OAuthContext[] = [];
    for (const business of ['PET_GROOMING', 'BEAUTY', 'PET_GROOMING']) {
      const label = `oauth1a-${randomUUID()}`;
      const local = await query<ResultSetHeader>('INSERT INTO locales (nombre, slug, business_type) VALUES (?, ?, ?)', [label, label, business]);
      locals.push(local.insertId);
      const actor = await query<ResultSetHeader>("INSERT INTO usuarios (local_id, email, rol) VALUES (?, ?, 'admin')", [local.insertId, `${label}@test.invalid`]);
      contexts.push({ localId: local.insertId, userId: actor.insertId, applicationId, environment: 'test' });
    }
    const other = await query<ResultSetHeader>("INSERT INTO usuarios (local_id, rol) VALUES (?, 'admin')", [contexts[0].localId]);
    await run({ a: contexts[0], b: contexts[1], c: contexts[2], otherAdmin: other.insertId });
  } finally {
    for (const id of locals) {
      await query('DELETE FROM usuarios WHERE local_id = ?', [id]);
      // Cascades clean only this fixture's OAuth data, without bypassing history triggers.
      await query('DELETE FROM locales WHERE id = ?', [id]);
    }
    await query('DELETE FROM mp_oauth_accounts WHERE application_id IN (?, ?)', [applicationId, `${applicationId}1`]);
    await query('DELETE FROM mp_oauth_exchange_gates WHERE application_id IN (?, ?)', [applicationId, `${applicationId}1`]);
  }
}
after(async () => { await pool.end(); });

test('OAuth: PET and BEAUTY can share one seller without sharing bindings/history', async () => {
  await fixture(async ({ a, b, c }) => {
    const first = await store.saveVerifiedGrant(a, grant());
    const second = await store.saveVerifiedGrant(b, grant('900001', 1));
    assert.equal(first.accountId, second.accountId);
    assert.notEqual(first.id, second.id);
    assert.equal((await store.getBindingHistory(a)).length, 1);
    assert.equal((await store.getBindingHistory(b)).length, 1);
    assert.equal((await store.getEvents(a)).length, 1);
    assert.equal((await store.getEvents(b)).length, 1);
    assert.equal(await store.getCurrentBinding(c), null);
    assert.equal((await store.getEvents(c)).length, 0);
    const rows = await query<RowDataPacket[]>('SELECT COUNT(*) AS total FROM mp_oauth_accounts WHERE application_id = ?', [a.applicationId]);
    assert.equal(Number(rows[0].total), 1);
  });
});

test('OAuth: foreign binding IDs never authorize reads, rotation or disconnection', async () => {
  await fixture(async ({ a, b }) => {
    const binding = await store.saveVerifiedGrant(a, grant());
    await assert.rejects(store.readCredentialsForBinding(b, binding.id), hasCode('NOT_FOUND'));
    await assert.rejects(store.disconnect(b, binding.id), hasCode('NOT_FOUND'));
    await assert.rejects(store.rewrapCredentials(b, binding.id, 1), hasCode('NOT_FOUND'));
    await assert.rejects(store.getCurrentBinding({ ...b, userId: a.userId }), hasCode('NOT_AUTHORIZED'));
    assert.equal((await store.getCurrentBinding(a))?.id, binding.id);
  });
});

test('OAuth: inactive/non-admin actors and forged local context are rejected', async () => {
  await fixture(async ({ a, b }) => {
    await assert.rejects(store.saveVerifiedGrant({ ...a, localId: b.localId }, grant()), hasCode('NOT_AUTHORIZED'));
    await query("UPDATE usuarios SET rol = 'estilista' WHERE id = ? AND local_id = ?", [a.userId, a.localId]);
    await assert.rejects(store.createAttempt(a, callback), hasCode('NOT_AUTHORIZED'));
    await query("UPDATE usuarios SET rol = 'admin', activo = 0 WHERE id = ? AND local_id = ?", [a.userId, a.localId]);
    await assert.rejects(store.getBindingHistory(a), hasCode('NOT_AUTHORIZED'));
  });
});

test('OAuth: account identity includes application and environment; forged scopes cannot read credentials', async () => {
  await fixture(async ({ a }) => {
    const first = await store.saveVerifiedGrant(a, grant());
    const second = await store.saveVerifiedGrant({ ...a, environment: 'production' }, grant());
    const third = await store.saveVerifiedGrant({ ...a, applicationId: `${a.applicationId}1` }, grant());
    assert.notEqual(first.accountId, second.accountId);
    assert.notEqual(first.accountId, third.accountId);
    await assert.rejects(store.readCredentialsForBinding({ ...a, environment: 'production' }, first.id), hasCode('NOT_FOUND'));
  });
});

test('OAuth: tokens encrypted at rest; safe projections exclude credentials and ciphertext', async () => {
  await fixture(async ({ a }) => {
    const input = grant();
    const binding = await store.saveVerifiedGrant(a, input);
    const rows = await query<RowDataPacket[]>('SELECT credentials_ciphertext FROM mp_oauth_accounts WHERE id = ?', [binding.accountId]);
    const encrypted: string = rows[0].credentials_ciphertext;
    assert.ok(encrypted.startsWith('1.v1.') && !encrypted.includes(input.accessToken) && !encrypted.includes(input.refreshToken));
    const recovered = await store.readCredentialsForBinding(a, binding.id);
    assert.ok(recovered.accessToken === input.accessToken && recovered.refreshToken === input.refreshToken);
    const safe = JSON.stringify([binding, await store.getCurrentBinding(a), await store.getBindingHistory(a), await store.getEvents(a)]);
    assert.ok(!safe.includes(input.accessToken) && !safe.includes(input.refreshToken) && !safe.includes(encrypted));
  });
});

test('OAuth: reconnection updates the pair atomically with CAS, preserving binding/history', async () => {
  await fixture(async ({ a }) => {
    const binding = await store.saveVerifiedGrant(a, grant());
    const update = grant('900001', 1);
    const result = await store.saveVerifiedGrant(a, update);
    assert.equal(result.id, binding.id);
    assert.equal(result.credentialRevision, 2);
    await assert.rejects(store.saveVerifiedGrant(a, grant('900001', 1)), hasCode('REVISION_CONFLICT'));
    const pair = await store.readCredentialsForBinding(a, binding.id);
    assert.ok(pair.accessToken === update.accessToken && pair.refreshToken === update.refreshToken);
    assert.deepEqual((await store.getEvents(a)).map(row => row.type), ['connected', 'reconnected']);
  });
});

test('OAuth: concurrent credential writes across shared locals have exactly one CAS winner', async () => {
  await fixture(async ({ a, b }) => {
    const bindingA = await store.saveVerifiedGrant(a, grant());
    const bindingB = await store.saveVerifiedGrant(b, grant('900001', 1));
    const inputs = [grant('900001', 2), grant('900001', 2)];
    const results = await Promise.allSettled([store.saveVerifiedGrant(a, inputs[0]), store.saveVerifiedGrant(b, inputs[1])]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const winner = results.findIndex(result => result.status === 'fulfilled');
    for (const [ctx, id] of [[a, bindingA.id], [b, bindingB.id]] as const) {
      const pair = await store.readCredentialsForBinding(ctx, id);
      assert.ok(pair.accessToken === inputs[winner].accessToken && pair.refreshToken === inputs[winner].refreshToken);
      assert.equal(pair.binding.credentialRevision, 3);
    }
  });
});

test('OAuth: seller changes fail closed before modifying either authorization', async () => {
  await fixture(async ({ a, b }) => {
    const first = await store.saveVerifiedGrant(a, grant());
    const other = await store.saveVerifiedGrant(b, grant('900002'));
    await assert.rejects(store.saveVerifiedGrant(a, grant('900002', 1)), hasCode('SELLER_CHANGE_UNAVAILABLE'));
    await store.disconnect(a, first.id);
    await assert.rejects(store.saveVerifiedGrant(a, grant('900002', 1)), hasCode('SELLER_CHANGE_UNAVAILABLE'));
    assert.equal((await store.getCurrentBinding(b))?.credentialRevision, other.credentialRevision);
    assert.equal((await store.getBindingHistory(a)).length, 1);
  });
});

test('OAuth: legacy manual token is preserved and requires review, without account fallback', async () => {
  await fixture(async ({ a }) => {
    await query('UPDATE locales SET mp_access_token = ? WHERE id = ?', ['fixture-manual', a.localId]);
    await assert.rejects(store.saveVerifiedGrant(a, grant()), hasCode('LEGACY_REQUIRES_REVIEW'));
    assert.equal(await store.getCurrentBinding(a), null);
    const rows = await query<RowDataPacket[]>('SELECT (mp_access_token = ?) AS unchanged FROM locales WHERE id = ?', ['fixture-manual', a.localId]);
    assert.equal(Number(rows[0].unchanged), 1);
  });
});

test('OAuth: disconnection is local/idempotent; credentials and previous bindings survive reconnect', async () => {
  await fixture(async ({ a, b }) => {
    const bindingA = await store.saveVerifiedGrant(a, grant());
    const bindingB = await store.saveVerifiedGrant(b, grant('900001', 1));
    await store.disconnect(a, bindingA.id);
    await store.disconnect(a, bindingA.id);
    assert.equal(await store.getCurrentBinding(a), null);
    assert.equal((await store.getCurrentBinding(b))?.id, bindingB.id);
    await store.readCredentialsForBinding(a, bindingA.id);
    const reconnected = await store.saveVerifiedGrant(a, grant('900001', 2));
    assert.notEqual(reconnected.id, bindingA.id);
    const history = await store.getBindingHistory(a);
    assert.equal(history.length, 2);
    assert.ok(history[0].disconnectedAt !== null && history[1].disconnectedAt === null);
    assert.deepEqual((await store.getEvents(a)).map(row => row.type), ['connected', 'disconnected', 'connected']);
    const old = await store.readCredentialsForBinding(a, bindingA.id);
    assert.equal(old.binding.credentialRevision, 3);
  });
});

test('OAuth: key rotation rewraps shared authorization without reconnecting or extending expiry', async () => {
  await fixture(async ({ a, b }) => {
    const first = await store.saveVerifiedGrant(a, grant());
    const second = await store.saveVerifiedGrant(b, grant('900001', 1));
    const before = await store.readCredentialsForBinding(b, second.id);
    await store.disconnect(a, first.id);
    const rotated = createMpOAuthStore(pool, new CredentialCipher('v2', new Map([['v1', key1], ['v2', key2]])));
    await rotated.rewrapCredentials(a, first.id, 2);
    const newOnly = createMpOAuthStore(pool, new CredentialCipher('v2', new Map([['v2', key2]])));
    const afterPair = await newOnly.readCredentialsForBinding(b, second.id);
    assert.ok(afterPair.accessToken === before.accessToken && afterPair.refreshToken === before.refreshToken);
    assert.equal(afterPair.binding.expiresAt, before.binding.expiresAt);
    assert.equal(await store.getCurrentBinding(a), null);
    await assert.rejects(store.readCredentialsForBinding(b, second.id), hasCode('CREDENTIAL_UNAVAILABLE'));
    await assert.rejects(rotated.rewrapCredentials(a, first.id, 2), hasCode('REVISION_CONFLICT'));
  });
});

test('OAuth: ciphertext substitution across sellers is rejected without leaking raw crypto/SQL errors', async () => {
  await fixture(async ({ a, b }) => {
    const first = await store.saveVerifiedGrant(a, grant());
    const second = await store.saveVerifiedGrant(b, grant('900002'));
    await query(`UPDATE mp_oauth_accounts target JOIN mp_oauth_accounts source ON source.id = ?
      SET target.credentials_ciphertext = source.credentials_ciphertext WHERE target.id = ?`, [second.accountId, first.accountId]);
    await assert.rejects(store.readCredentialsForBinding(a, first.id), hasCode('CREDENTIAL_UNAVAILABLE'));
  });
});

test('OAuth: invalid grant/scope/identity inputs fail before persistence', async () => {
  await fixture(async ({ a }) => {
    for (const input of [{ ...grant(), scopes: ['read', 'write'] },
      {...grant(),scopes:['write','offline_access','READ']}, {...grant(),scopes:['read','offline_access','write/extra']},
      {...grant(),scopes:['read','write','offline_access','bad"value']},
      {...grant(),scopes:['read','write','offline_access','bad\\value']},
      {...grant(),scopes:['read','write','offline_access','x'.repeat(65)]}, { ...grant(), sellerId: '01' },
      { ...grant(), expiresInSeconds: 0 }, { ...grant(), expectedRevision: -1 },
      { ...grant(), refreshToken: '' }, { ...grant(), accessToken: 'fixture\nsecret' }]) {
      await assert.rejects(store.saveVerifiedGrant(a, input), hasCode('INVALID_INPUT'));
    }
    assert.equal(await store.getCurrentBinding(a), null);
    await assert.rejects(store.getCurrentBinding({ ...a, localId: 0 }), hasCode('INVALID_INPUT'));
  });
});

test('OAuth PKCE: only hash/state and encrypted verifier persist; consume yields matching S256', async () => {
  await fixture(async ({ a }) => {
    const attempt = await store.createAttempt(a, callback);
    const rows = await query<RowDataPacket[]>('SELECT state_hash, verifier_ciphertext FROM mp_oauth_attempts WHERE local_id = ?', [a.localId]);
    assert.ok(Buffer.isBuffer(rows[0].state_hash));
    assert.ok(rows[0].state_hash.equals(createHash('sha256').update(attempt.state).digest()));
    const consumed = await store.consumeAttempt(a, attempt.state);
    assert.equal(createHash('sha256').update(consumed.codeVerifier).digest('base64url'), attempt.codeChallenge);
    assert.equal(attempt.codeChallengeMethod, 'S256');
    assert.ok(!rows[0].verifier_ciphertext.includes(consumed.codeVerifier));
    assert.equal(consumed.redirectUri, callback);
    await assert.rejects(store.consumeAttempt(a, attempt.state), hasCode('ATTEMPT_UNAVAILABLE'));
  });
});

test('OAuth PKCE: tenant/actor/application/environment cannot consume another attempt', async () => {
  await fixture(async ({ a, b, otherAdmin }) => {
    const attempt = await store.createAttempt(a, callback);
    for (const ctx of [b, { ...a, userId: otherAdmin }, { ...a, environment: 'production' as const }, { ...a, applicationId: '123' }]) {
      await assert.rejects(store.consumeAttempt(ctx, attempt.state), hasCode('ATTEMPT_UNAVAILABLE'));
    }
    await store.consumeAttempt(a, attempt.state);
  });
});

test('OAuth PKCE: expiry and concurrent consumption cannot replay or extend an attempt', async () => {
  await fixture(async ({ a }) => {
    const expired = await store.createAttempt(a, callback);
    await query(`UPDATE mp_oauth_attempts SET created_at = TIMESTAMPADD(SECOND, -601, UTC_TIMESTAMP(3)),
      expires_at = UTC_TIMESTAMP(3) WHERE local_id = ?`, [a.localId]);
    await assert.rejects(store.consumeAttempt(a, expired.state), hasCode('ATTEMPT_UNAVAILABLE'));
    const fresh = await store.createAttempt(a, callback);
    const results = await Promise.allSettled([store.consumeAttempt(a, fresh.state), store.consumeAttempt(a, fresh.state)]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const lost = results.find(result => result.status === 'rejected');
    assert.ok(lost?.status === 'rejected' && hasCode('ATTEMPT_UNAVAILABLE')(lost.reason));
  });
});

test('OAuth PKCE: rejects unsafe redirects and corrupted verifier without consuming state', async () => {
  await fixture(async ({ a }) => {
    for (const url of ['http://local.test/callback', 'https://user:password@local.test/callback', `${callback}?local_id=1`, `${callback}#fragment`]) {
      await assert.rejects(store.createAttempt(a, url), hasCode('INVALID_INPUT'));
    }
    const attempt = await store.createAttempt(a, callback);
    await query('UPDATE mp_oauth_attempts SET verifier_ciphertext = ? WHERE local_id = ?', ['invalid-envelope', a.localId]);
    await assert.rejects(store.consumeAttempt(a, attempt.state), hasCode('CREDENTIAL_UNAVAILABLE'));
    const rows = await query<RowDataPacket[]>('SELECT consumed_at FROM mp_oauth_attempts WHERE local_id = ?', [a.localId]);
    assert.equal(rows[0].consumed_at, null);
  });
});

test('OAuth schema: active UNIQUE, tenant/account FK and immutable event history enforced by MySQL', async () => {
  await fixture(async ({ a, b }) => {
    const binding = await store.saveVerifiedGrant(a, grant());
    await assert.rejects(query(`INSERT INTO mp_oauth_bindings
      (local_id, account_id, application_id, environment, connected_by, connected_at)
      VALUES (?, ?, ?, 'test', ?, UTC_TIMESTAMP(3))`, [a.localId, binding.accountId, a.applicationId, a.userId]), /ER_DUP_ENTRY/);
    await assert.rejects(query(`INSERT INTO mp_oauth_events
      (local_id, binding_id, account_id, actor_user_id, event_type, credential_revision, created_at)
      VALUES (?, ?, ?, ?, 'connected', 1, UTC_TIMESTAMP(3))`, [b.localId, binding.id, binding.accountId, b.userId]), /ER_NO_REFERENCED_ROW_2/);
    await assert.rejects(query(`INSERT INTO mp_oauth_bindings
      (local_id, account_id, application_id, environment, connected_by, connected_at)
      VALUES (?, ?, ?, 'production', ?, UTC_TIMESTAMP(3))`, [b.localId, binding.accountId, a.applicationId, b.userId]), /ER_NO_REFERENCED_ROW_2/);
    await assert.rejects(query('UPDATE mp_oauth_events SET credential_revision = 99 WHERE local_id = ?', [a.localId]), /ER_SIGNAL_EXCEPTION/);
    await assert.rejects(query('DELETE FROM mp_oauth_events WHERE local_id = ?', [a.localId]), /ER_SIGNAL_EXCEPTION/);
    await assert.rejects(query('UPDATE mp_oauth_accounts SET credential_revision = 0 WHERE id = ?', [binding.accountId]), /ER_CHECK_CONSTRAINT_VIOLATED/);
    await assert.rejects(query("UPDATE mp_oauth_accounts SET environment = 'other' WHERE id = ?", [binding.accountId]), /ER_CHECK_CONSTRAINT_VIOLATED/);
  });
});

test('OAuth: DB failures are sanitized even when driver errors contain credentials/SQL', async () => {
  const sentinel = `fixture-sensitive-${randomUUID()}`;
  const failing = createMpOAuthStore({ getConnection: async () => { throw new Error(sentinel); } }, cipher);
  await assert.rejects(failing.getCurrentBinding({ localId: 1, userId: 1, applicationId: '1', environment: 'test' }), error => {
    assert.ok(hasCode('PERSISTENCE_UNAVAILABLE')(error));
    assert.ok(!String(error).includes(sentinel));
    return true;
  });
});

test('OAuth: history-write failure rolls back grant replacement, binding and events together', async () => {
  await fixture(async ({ a, b }) => {
    const original = grant();
    const binding = await store.saveVerifiedGrant(a, original);
    const failing = createMpOAuthStore({ getConnection: async () => {
      const connection = await pool.getConnection();
      return new Proxy(connection, { get(target, property) {
        if (property === 'query') return (sql: unknown, ...args: unknown[]) => {
          if (typeof sql === 'string' && sql.includes('INSERT INTO mp_oauth_events')) {
            throw new Error('fixture-sensitive-driver-error');
          }
          return Reflect.apply(target.query, target, [sql, ...args]);
        };
        const value: unknown = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    } }, cipher);
    await assert.rejects(failing.saveVerifiedGrant(a, grant('900001', 1)), hasCode('PERSISTENCE_UNAVAILABLE'));
    const recovered = await store.readCredentialsForBinding(a, binding.id);
    assert.ok(recovered.accessToken === original.accessToken && recovered.refreshToken === original.refreshToken);
    assert.equal(recovered.binding.credentialRevision, 1);
    assert.equal((await store.getEvents(a)).length, 1);
    await assert.rejects(failing.saveVerifiedGrant(b, grant('900002')), hasCode('PERSISTENCE_UNAVAILABLE'));
    assert.equal(await store.getCurrentBinding(b), null);
    const rows = await query<RowDataPacket[]>('SELECT COUNT(*) AS total FROM mp_oauth_accounts WHERE application_id = ?', [a.applicationId]);
    assert.equal(Number(rows[0].total), 1);
  });
});
