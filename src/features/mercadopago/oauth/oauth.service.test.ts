import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { CredentialCipher } from './credentialCipher';
import { createMpOAuthService, resolveMpOAuthRuntimeConfig, MpOAuthConfigurationError, type MpOAuthStore } from './oauth.service';
import { MpOAuthError, type OAuthContext } from './oauth.types';
import type { MpOAuthProvider } from './oauth.provider';

const config = { clientId: '123456789', clientSecret: 'fixture-secret-do-not-return', environment: 'test' as const,
  frontendUrl: 'https://app.example.test' };
const context: OAuthContext = { localId: 41, userId: 72, applicationId: config.clientId, environment: 'test' };
const state = randomBytes(32).toString('base64url');
const verifier = randomBytes(32).toString('base64url');
const grant = { sellerId: '9812345', accessToken: 'staged-access', refreshToken: 'staged-refresh',
  scopes: ['read', 'write', 'offline_access'], expiresInSeconds: 3600 };

function fakeStore(overrides: Record<string, unknown> = {}) {
  const calls: Array<[string, unknown[]]> = [];
  const store = {
    createAttempt: async (...args: unknown[]) => { calls.push(['createAttempt', args]); return {
      attemptId: 91, state, codeChallenge: 'S256_CHALLENGE', codeChallengeMethod: 'S256' as const, expiresAt: '2030-01-01T00:10:00.000Z',
    }; },
    claimCallback: async (...args: unknown[]) => { calls.push(['claimCallback', args]); return {
      attemptId: 91, context, codeVerifier: verifier,
      redirectUri: 'https://agenda-estilista-production.up.railway.app/api/mercadopago/oauth/callback',
    }; },
    rejectCallback: async (...args: unknown[]) => { calls.push(['rejectCallback', args]); return { attemptId: 91, context }; },
    stageCallbackGrant: async (...args: unknown[]) => { calls.push(['stageCallbackGrant', args]); },
    failCallback: async (...args: unknown[]) => { calls.push(['failCallback', args]); },
    getOAuthStatus: async (...args: unknown[]) => { calls.push(['getOAuthStatus', args]); return { binding: null, pendingConfirmation: null, legacyTokenConfigured: false }; },
    confirmCallback: async (...args: unknown[]) => { calls.push(['confirmCallback', args]); return { status: 'confirmed' as const, binding: {} as never }; },
    calls,
    ...overrides,
  };
  return store;
}

test('OAuth service: start builds exact static callback and PKCE S256 authorization URL, without secret', async () => {
  const store = fakeStore();
  const service = createMpOAuthService(config, store as unknown as MpOAuthStore, {} as MpOAuthProvider);
  const result = await service.start(context);
  const url = new URL(result.authorizationUrl);
  assert.equal(url.origin, 'https://auth.mercadopago.com.ar');
  assert.equal(url.pathname, '/authorization');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('client_id'), config.clientId);
  assert.equal(url.searchParams.get('platform_id'), 'mp');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://agenda-estilista-production.up.railway.app/api/mercadopago/oauth/callback');
  assert.equal(url.searchParams.get('state'), state);
  assert.equal(url.searchParams.get('code_challenge'), 'S256_CHALLENGE');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(!result.authorizationUrl.includes(config.clientSecret));
  assert.deepEqual(store.calls[0], ['createAttempt', [context, 'https://agenda-estilista-production.up.railway.app/api/mercadopago/oauth/callback']]);
});

test('OAuth service: callback exchanges only state-bound verifier and stages before authenticated confirmation', async () => {
  const store = fakeStore();
  const providerCalls: unknown[] = [];
  const provider: MpOAuthProvider = { exchangeAuthorizationCode: async input => { providerCalls.push(input); return grant; } };
  const service = createMpOAuthService(config, store as unknown as MpOAuthStore, provider);
  const result = await service.callback({ code: 'provider-code', state });
  assert.equal(providerCalls.length, 1);
  assert.deepEqual(providerCalls[0], { clientId: config.clientId, clientSecret: config.clientSecret, code: 'provider-code',
    state, codeVerifier: verifier, redirectUri: 'https://agenda-estilista-production.up.railway.app/api/mercadopago/oauth/callback', environment: 'test' });
  assert.deepEqual(store.calls.map(call => call[0]), ['claimCallback', 'stageCallbackGrant']);
  const redirect = new URL(result.redirectUrl);
  assert.equal(redirect.origin, config.frontendUrl);
  assert.equal(redirect.pathname, '/admin');
  assert.equal(redirect.searchParams.get('tab'), 'configuracion');
  assert.equal(redirect.searchParams.get('mp_oauth'), 'confirmation');
  assert.equal(redirect.searchParams.get('attempt_id'), '91');
  assert.ok(!result.redirectUrl.includes(verifier) && !result.redirectUrl.includes('provider-code')
    && !result.redirectUrl.includes(config.clientSecret));
});

test('OAuth service: denial/error and provider failure consume or fail state without reflecting provider text', async () => {
  const deniedStore = fakeStore();
  const denied = await createMpOAuthService(config, deniedStore as unknown as MpOAuthStore, {} as MpOAuthProvider)
    .callback({ state, providerError: 'access_denied' });
  assert.deepEqual(deniedStore.calls.map(call => call[0]), ['rejectCallback']);
  assert.equal(new URL(denied.redirectUrl).searchParams.get('mp_oauth'), 'denied');
  assert.ok(!denied.redirectUrl.includes('access_denied'));

  const failedStore = fakeStore();
  const provider: MpOAuthProvider = { exchangeAuthorizationCode: async () => { throw new Error('secret remote body'); } };
  const failed = await createMpOAuthService(config, failedStore as unknown as MpOAuthStore, provider)
    .callback({ state, code: 'provider-code' });
  assert.deepEqual(failedStore.calls.map(call => call[0]), ['claimCallback', 'failCallback']);
  assert.equal(new URL(failed.redirectUrl).searchParams.get('mp_oauth'), 'error');
  assert.ok(!failed.redirectUrl.includes('secret') && !failed.redirectUrl.includes('provider-code'));
});

test('OAuth service: blocked seller change destroys staged state and reports only a fixed outcome', async () => {
  const blockedStore = fakeStore({ stageCallbackGrant: async (...args: unknown[]) => {
    blockedStore.calls.push(['stageCallbackGrant', args]);
    throw new MpOAuthError('SELLER_CHANGE_UNAVAILABLE');
  } });
  const service = createMpOAuthService(config, blockedStore as unknown as MpOAuthStore,
    { exchangeAuthorizationCode: async () => grant } as MpOAuthProvider);
  const result = await service.callback({ state, code: 'provider-code' });
  assert.deepEqual(blockedStore.calls.map(call => call[0]), ['claimCallback', 'stageCallbackGrant', 'failCallback']);
  assert.equal(new URL(result.redirectUrl).searchParams.get('mp_oauth'), 'blocked');
  assert.ok(!result.redirectUrl.includes('SELLER_CHANGE_UNAVAILABLE'));
});

test('OAuth config: missing/unsafe settings and global SaaS token never enable OAuth', () => {
  for (const env of [{}, { MP_ACCESS_TOKEN: config.clientSecret },
    { MP_DEPOSITS_CLIENT_ID: config.clientId, MP_DEPOSITS_CLIENT_SECRET: config.clientSecret,
      MP_DEPOSITS_ENVIRONMENT: 'production', FRONTEND_URL: 'http://app.example.test' },
    { MP_DEPOSITS_CLIENT_ID: config.clientId, MP_DEPOSITS_CLIENT_SECRET: config.clientSecret,
      MP_DEPOSITS_ENVIRONMENT: 'production', FRONTEND_URL: 'https://user:password@app.example.test' }]) {
    assert.throws(() => resolveMpOAuthRuntimeConfig({ ...env, NODE_ENV: 'production' }), MpOAuthConfigurationError);
  }
  const resolved = resolveMpOAuthRuntimeConfig({ MP_DEPOSITS_CLIENT_ID: config.clientId,
    MP_DEPOSITS_CLIENT_SECRET: config.clientSecret, MP_DEPOSITS_ENVIRONMENT: 'production',
    FRONTEND_URL: 'https://app.example.test/', NODE_ENV: 'production' });
  assert.equal(resolved.frontendUrl, 'https://app.example.test');
});
