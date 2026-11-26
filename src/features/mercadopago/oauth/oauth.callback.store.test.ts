import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import type { QueryResult, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { pool } from '../../../config/db';
import { CredentialCipher } from './credentialCipher';
import { createMpOAuthStore } from './oauth.store';
import { MpOAuthError, type OAuthContext, type ExchangedOAuthGrant } from './oauth.types';

// Requires pagos.test.setup.ts plus the local-only migration 20261125_003.
const appId = `7${BigInt(`0x${randomBytes(10).toString('hex')}`).toString()}`;
const store = createMpOAuthStore(pool, new CredentialCipher('v1', new Map([['v1', randomBytes(32)]])));
const redirectUri = 'https://agenda-estilista-production.up.railway.app/api/mercadopago/oauth/callback';
const hasCode = (code: string) => (error: unknown) => error instanceof MpOAuthError && error.code === code && !('cause' in error);

async function query<T extends QueryResult>(sql: string, args: unknown[] = []): Promise<T> {
  try { const [result] = await pool.query<T>(sql, args); return result; }
  catch (error: unknown) {
    const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : '';
    throw new Error(['ER_DUP_ENTRY', 'ER_NO_REFERENCED_ROW_2', 'ER_CHECK_CONSTRAINT_VIOLATED'].includes(code) ? code : 'OAUTH_CALLBACK_TEST_DB_FAILURE');
  }
}

function exchanged(sellerId = '91234001', suffix = randomUUID()): ExchangedOAuthGrant {
  return { sellerId, accessToken: `fixture-access-${suffix}`, refreshToken: `fixture-refresh-${suffix}`,
    scopes: ['read', 'write', 'offline_access'], expiresInSeconds: 3600 };
}

interface Fixture { a: OAuthContext; b: OAuthContext; otherAdminA: number }
async function fixture(run: (value: Fixture) => Promise<void>): Promise<void> {
  const locals: number[] = [];
  try {
    const contexts: OAuthContext[] = [];
    for (let i = 0; i < 2; i++) {
      const label = `oauth2-${randomUUID()}`;
      const local = await query<ResultSetHeader>("INSERT INTO locales (nombre, slug, business_type) VALUES (?, ?, 'PET_GROOMING')", [label, label]);
      locals.push(local.insertId);
      const actor = await query<ResultSetHeader>("INSERT INTO usuarios (local_id, email, rol) VALUES (?, ?, 'admin')", [local.insertId, `${label}@test.invalid`]);
      contexts.push({ localId: local.insertId, userId: actor.insertId, applicationId: appId, environment: 'test' });
    }
    const other = await query<ResultSetHeader>("INSERT INTO usuarios (local_id, rol) VALUES (?, 'admin')", [contexts[0].localId]);
    await run({ a: contexts[0], b: contexts[1], otherAdminA: other.insertId });
  } finally {
    for (const localId of locals) {
      await query('DELETE FROM usuarios WHERE local_id = ?', [localId]);
      await query('DELETE FROM locales WHERE id = ?', [localId]);
    }
    await query('DELETE FROM mp_oauth_accounts WHERE application_id = ?', [appId]);
    await query('DELETE FROM mp_oauth_exchange_gates WHERE application_id = ?', [appId]);
    await query('DELETE FROM mp_oauth_operations WHERE application_id = ?', [appId]);
  }
}

async function createClaim(ctx: OAuthContext) {
  const attempt = await store.createAttempt(ctx, redirectUri);
  const claim = await store.claimCallback(ctx.applicationId, ctx.environment, attempt.state);
  return { attempt, claim };
}

after(async () => { await pool.end(); });

test('OAuth callback store: stages tokens encrypted and confirms only for the initiating admin', async () => {
  await fixture(async ({ a, b, otherAdminA }) => {
    const { attempt, claim } = await createClaim(a);
    assert.equal(claim.context.localId, a.localId);
    assert.equal(claim.context.userId, a.userId);
    assert.equal(claim.codeVerifier.length, 43);
    assert.equal(claim.redirectUri, redirectUri);
    const result = exchanged();
    await store.stageCallbackGrant(claim.context, claim.attemptId, result);

    const [persisted] = await query<(RowDataPacket & { callback_status: string; pending_grant_ciphertext: string; pending_seller_id: string })[]>(
      'SELECT callback_status, pending_grant_ciphertext, pending_seller_id FROM mp_oauth_attempts WHERE id = ? AND local_id = ?',
      [claim.attemptId, a.localId]);
    assert.equal(persisted.callback_status, 'awaiting_confirmation');
    assert.equal(persisted.pending_seller_id, result.sellerId);
    assert.ok(!persisted.pending_grant_ciphertext.includes(result.accessToken));
    assert.ok(!persisted.pending_grant_ciphertext.includes(result.refreshToken));
    await assert.rejects(query('UPDATE mp_oauth_attempts SET pending_expires_in = NULL WHERE id = ?', [claim.attemptId]),
      /ER_CHECK_CONSTRAINT_VIOLATED/);

    const ownStatus = await store.getOAuthStatus(a, attempt.attemptId);
    assert.equal(ownStatus.pendingConfirmation?.attemptId, attempt.attemptId);
    assert.equal((await store.getOAuthStatus(b, attempt.attemptId)).pendingConfirmation, null);
    assert.equal((await store.getOAuthStatus({ ...a, userId: otherAdminA }, attempt.attemptId)).pendingConfirmation, null);
    await assert.rejects(store.confirmCallback({ ...a, userId: otherAdminA }, attempt.attemptId), hasCode('ATTEMPT_UNAVAILABLE'));
    await assert.rejects(store.confirmCallback(b, attempt.attemptId), hasCode('ATTEMPT_UNAVAILABLE'));
    assert.equal((await store.getCurrentBinding(a)), null);

    const confirmed = await store.confirmCallback(a, attempt.attemptId);
    assert.equal(confirmed.status, 'confirmed');
    if (confirmed.status !== 'confirmed') return;
    const credentials = await store.readCredentialsForBinding(a, confirmed.binding.id);
    assert.equal(credentials.accessToken, result.accessToken);
    assert.equal(credentials.refreshToken, result.refreshToken);
    assert.equal((await store.getOAuthStatus(a, attempt.attemptId)).pendingConfirmation, null);
    const [finished] = await query<(RowDataPacket & { callback_status: string; pending_grant_ciphertext: string | null })[]>(
      'SELECT callback_status, pending_grant_ciphertext FROM mp_oauth_attempts WHERE id = ?', [attempt.attemptId]);
    assert.equal(finished.callback_status, 'confirmed');
    assert.equal(finished.pending_grant_ciphertext, null);
    await assert.rejects(store.confirmCallback(a, attempt.attemptId), hasCode('ATTEMPT_UNAVAILABLE'));
  });
});

test('OAuth callback store: state is app/environment scoped and callback claim is single-use', async () => {
  await fixture(async ({ a }) => {
    const attempt = await store.createAttempt(a, redirectUri);
    await assert.rejects(store.claimCallback('123', 'test', attempt.state), hasCode('ATTEMPT_UNAVAILABLE'));
    await assert.rejects(store.claimCallback(a.applicationId, 'production', attempt.state), hasCode('ATTEMPT_UNAVAILABLE'));
    const claim = await store.claimCallback(a.applicationId, 'test', attempt.state);
    assert.equal(claim.attemptId, attempt.attemptId);
    await assert.rejects(store.claimCallback(a.applicationId, 'test', attempt.state), hasCode('ATTEMPT_UNAVAILABLE'));
    await store.failCallback(claim.context, claim.attemptId);
    const [row] = await query<(RowDataPacket & { callback_status: string; verifier_ciphertext: string })[]>(
      'SELECT callback_status, verifier_ciphertext FROM mp_oauth_attempts WHERE id = ?', [attempt.attemptId]);
    assert.equal(row.callback_status, 'failed');
    assert.equal(row.verifier_ciphertext, '');
  });
});

test('OAuth callback store: permits one live authorization per local/app/environment but isolates other locals', async () => {
  await fixture(async ({ a, b, otherAdminA }) => {
    const first = await store.createAttempt(a, redirectUri);
    assert.equal((await store.getOAuthStatus(a)).authorizationInProgress, true);
    await assert.rejects(store.createAttempt({ ...a, userId: otherAdminA }, redirectUri), hasCode('ATTEMPT_UNAVAILABLE'));
    const otherLocal = await store.createAttempt(b, redirectUri);
    assert.notEqual(first.attemptId, otherLocal.attemptId);
    assert.equal((await store.getOAuthStatus(b)).authorizationInProgress, true);
    assert.equal((await store.getOAuthStatus(a)).pendingConfirmation, null);
  });
});

test('OAuth callback store: denial consumes state without creating a binding', async () => {
  await fixture(async ({ a }) => {
    const attempt = await store.createAttempt(a, redirectUri);
    const rejected = await store.rejectCallback(a.applicationId, 'test', attempt.state, 'denied');
    assert.equal(rejected.attemptId, attempt.attemptId);
    await assert.rejects(store.claimCallback(a.applicationId, 'test', attempt.state), hasCode('ATTEMPT_UNAVAILABLE'));
    assert.equal(await store.getCurrentBinding(a), null);
    const [row] = await query<(RowDataPacket & { callback_status: string; verifier_ciphertext: string })[]>(
      'SELECT callback_status, verifier_ciphertext FROM mp_oauth_attempts WHERE id = ?', [attempt.attemptId]);
    assert.equal(row.callback_status, 'denied');
    assert.equal(row.verifier_ciphertext, '');
  });
});

test('OAuth callback store: two locals can confirm the same seller without sharing status', async () => {
  await fixture(async ({ a, b }) => {
    const first = await createClaim(a);
    const firstGrant = exchanged('91234002');
    await store.stageCallbackGrant(first.claim.context, first.claim.attemptId, firstGrant);
    const confirmedA = await store.confirmCallback(a, first.claim.attemptId);
    assert.equal(confirmedA.status, 'confirmed');
    if (confirmedA.status !== 'confirmed') return;

    const second = await createClaim(b);
    const secondGrant = exchanged('91234002');
    await store.stageCallbackGrant(second.claim.context, second.claim.attemptId, secondGrant);
    const confirmedB = await store.confirmCallback(b, second.claim.attemptId);
    assert.equal(confirmedB.status, 'confirmed');
    if (confirmedB.status !== 'confirmed') return;
    assert.equal(confirmedA.binding.accountId, confirmedB.binding.accountId);
    assert.equal((await store.getOAuthStatus(a)).binding?.id, confirmedA.binding.id);
    assert.equal((await store.getOAuthStatus(b)).binding?.id, confirmedB.binding.id);
    assert.equal((await store.getOAuthStatus(a, second.claim.attemptId)).pendingConfirmation, null);
  });
});

test('OAuth callback store: seller changes and manual-token locals fail closed before activation', async () => {
  await fixture(async ({ a }) => {
    const first = await createClaim(a);
    await store.stageCallbackGrant(first.claim.context, first.claim.attemptId, exchanged('91234003'));
    const connected = await store.confirmCallback(a, first.claim.attemptId);
    assert.equal(connected.status, 'confirmed');

    const changed = await createClaim(a);
    await assert.rejects(store.stageCallbackGrant(changed.claim.context, changed.claim.attemptId, exchanged('91234004')),
      hasCode('SELLER_CHANGE_UNAVAILABLE'));
    await store.failCallback(changed.claim.context, changed.claim.attemptId);
    assert.equal((await store.getOAuthStatus(a)).binding?.sellerId, '91234003');

    await query('UPDATE locales SET mp_access_token = ? WHERE id = ?', ['fixture-manual-token', a.localId]);
    await assert.rejects(store.createAttempt(a, redirectUri), hasCode('LEGACY_REQUIRES_REVIEW'));
  });
});

test('OAuth callback store: concurrent confirmations commit exactly once', async () => {
  await fixture(async ({ a }) => {
    const { attempt, claim } = await createClaim(a);
    await store.stageCallbackGrant(claim.context, claim.attemptId, exchanged());
    const results = await Promise.allSettled([store.confirmCallback(a, attempt.attemptId), store.confirmCallback(a, attempt.attemptId)]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.filter(result => result.status === 'rejected' && hasCode('ATTEMPT_UNAVAILABLE')(result.reason)).length, 1);
    assert.equal((await store.getEvents(a)).length, 1);
  });
});

test('OAuth callback store: expired staged grants are not confirmable and are erased on tenant status refresh', async () => {
  await fixture(async ({ a }) => {
    const { attempt, claim } = await createClaim(a);
    await store.stageCallbackGrant(claim.context, claim.attemptId, exchanged());
    const [before] = await query<(RowDataPacket & { pending_grant_ciphertext: string | null })[]>(
      'SELECT pending_grant_ciphertext FROM mp_oauth_attempts WHERE id = ?', [attempt.attemptId]);
    assert.ok(before.pending_grant_ciphertext);
    await query('UPDATE mp_oauth_attempts SET confirmation_expires_at = UTC_TIMESTAMP(3) WHERE id = ? AND local_id = ?',
      [attempt.attemptId, a.localId]);
    const status = await store.getOAuthStatus(a, attempt.attemptId);
    assert.equal(status.pendingConfirmation, null);
    const [after] = await query<(RowDataPacket & { callback_status: string; pending_grant_ciphertext: string | null })[]>(
      'SELECT callback_status, pending_grant_ciphertext FROM mp_oauth_attempts WHERE id = ?', [attempt.attemptId]);
    assert.equal(after.callback_status, 'failed');
    assert.equal(after.pending_grant_ciphertext, null);
    await assert.rejects(store.confirmCallback(a, attempt.attemptId), hasCode('ATTEMPT_UNAVAILABLE'));
  });
});

test('OAuth callback store: unlink is local, cancels pending confirmation and retains account credentials/history', async () => {
  await fixture(async ({ a, b }) => {
    const first = await createClaim(a);
    await store.stageCallbackGrant(first.claim.context, first.claim.attemptId, exchanged('91234005'));
    const bindingA = await store.confirmCallback(a, first.claim.attemptId);
    assert.equal(bindingA.status, 'confirmed');
    if (bindingA.status !== 'confirmed') return;

    const shared = await createClaim(b);
    await store.stageCallbackGrant(shared.claim.context, shared.claim.attemptId, exchanged('91234005'));
    const bindingB = await store.confirmCallback(b, shared.claim.attemptId);
    assert.equal(bindingB.status, 'confirmed');
    if (bindingB.status !== 'confirmed') return;
    assert.equal(bindingA.binding.accountId, bindingB.binding.accountId);

    const reauth = await createClaim(a);
    await store.stageCallbackGrant(reauth.claim.context, reauth.claim.attemptId, exchanged('91234005'));
    const disconnected = await store.disconnectCurrentBinding(a);
    assert.ok(disconnected?.disconnectedAt !== null);
    const [cancelledAttempt] = await query<(RowDataPacket & { callback_status: string; pending_grant_ciphertext: string | null })[]>(
      'SELECT callback_status, pending_grant_ciphertext FROM mp_oauth_attempts WHERE id = ?', [reauth.attempt.attemptId]);
    assert.equal(cancelledAttempt.callback_status, 'failed');
    assert.equal(cancelledAttempt.pending_grant_ciphertext, null);
    assert.equal(await store.getCurrentBinding(a), null);
    assert.equal((await store.getCurrentBinding(b))?.id, bindingB.binding.id);
    const retained = await store.readCredentialsForBinding(a, bindingA.binding.id);
    assert.equal(retained.binding.accountId, bindingA.binding.accountId);
    assert.deepEqual((await store.getEvents(a)).map(event => event.type), ['connected', 'disconnected']);
    assert.equal(await store.disconnectCurrentBinding(a), null);
  });
});
