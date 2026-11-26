import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMpOAuthProvider, MpOAuthProviderError, MP_OAUTH_REDIRECT_URI } from './oauth.provider';

const clientId = '123456789';
const clientSecret = 'fixture-client-secret-never-log';
const accessToken = 'fixture-access-token-never-return-from-controller';
const refreshToken = 'fixture-refresh-token-never-return-from-controller';
const verifier = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_';
const code = 'TG-fixture-code-123456';
const state = 'A'.repeat(43);

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

test('MP OAuth provider: authorization_code includes PKCE/state/registered redirect and verifies seller', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchDouble: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    if (String(input) === 'https://api.mercadopago.com/oauth/token') return json({
      access_token: accessToken, refresh_token: refreshToken, token_type: 'bearer', expires_in: 15552000,
      scope: 'read write offline_access', user_id: 9812345, live_mode: false, public_key: 'not-persisted',
    });
    return json({ id: 9812345, nickname: 'not-persisted' });
  };
  const grant = await createMpOAuthProvider(fetchDouble).exchangeAuthorizationCode({ clientId, clientSecret, code, state,
    codeVerifier: verifier, redirectUri: MP_OAUTH_REDIRECT_URI, environment: 'test' });
  assert.equal(calls.length, 2);
  const body = JSON.parse(String(calls[0].init.body));
  assert.deepEqual(body, { client_id: clientId, client_secret: clientSecret, grant_type: 'authorization_code', code,
    code_verifier: verifier, redirect_uri: MP_OAUTH_REDIRECT_URI, state, test_token: 'true' });
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal((calls[0].init.headers as Record<string, string>)['Content-Type'], 'application/json');
  assert.equal((calls[1].init.headers as Record<string, string>).Authorization, `Bearer ${accessToken}`);
  assert.deepEqual(grant, { sellerId: '9812345', accessToken, refreshToken,
    scopes: ['offline_access', 'read', 'write'], expiresInSeconds: 15552000 });
  assert.ok(!JSON.stringify(grant).includes(clientSecret));
});

test('MP OAuth provider: production mode sends test_token=false and accepts matching live response', async () => {
  const calls: RequestInit[] = [];
  const fetchDouble: typeof fetch = async (_input, init) => {
    calls.push(init ?? {});
    return calls.length === 1 ? json({ access_token: accessToken, refresh_token: refreshToken,
      token_type: 'bearer', expires_in: 3600, scope: 'read write offline_access', user_id: '9812345', live_mode: true })
      : json({ id: '9812345' });
  };
  await createMpOAuthProvider(fetchDouble).exchangeAuthorizationCode({ clientId, clientSecret, code, state,
    codeVerifier: verifier, redirectUri: MP_OAUTH_REDIRECT_URI, environment: 'production' });
  assert.equal(JSON.parse(String(calls[0].body)).test_token, 'false');
});

test('MP OAuth provider: rejects seller mismatch, missing scopes, wrong environment and malformed token response', async () => {
  const token = { access_token: accessToken, refresh_token: refreshToken, token_type: 'bearer', expires_in: 3600,
    scope: 'read write offline_access', user_id: 9812345, live_mode: false };
  for (const [response, identity] of [
    [{ ...token, scope: 'read write' }, { id: 9812345 }],
    [token, { id: 9812346 }],
    [{ ...token, live_mode: true }, { id: 9812345 }],
    [{ ...token, live_mode: null }, { id: 9812345 }],
    [{ ...token, live_mode: 'false' }, { id: 9812345 }],
    [{ ...token, token_type: 'mac' }, { id: 9812345 }],
    [{ ...token, expires_in: 0 }, { id: 9812345 }],
    [{ ...token, user_id: Number.MAX_SAFE_INTEGER + 1 }, { id: 9812345 }],
    [{ ...token, access_token: 'unsafe\r\nheader' }, { id: 9812345 }],
  ] as const) {
    let count = 0;
    const fetchDouble: typeof fetch = async () => json(count++ === 0 ? response : identity);
    await assert.rejects(createMpOAuthProvider(fetchDouble).exchangeAuthorizationCode({ clientId, clientSecret, code, state,
      codeVerifier: verifier, redirectUri: MP_OAUTH_REDIRECT_URI, environment: 'test' }), MpOAuthProviderError);
  }
});

test('MP OAuth provider: absent live_mode uses configured environment, never infers test from absence', async () => {
  for (const environment of ['test','production'] as const) {
    let tokenPosts = 0, identityGets = 0;
    const provider = createMpOAuthProvider(async (url, init) => {
      if (String(url).endsWith('/oauth/token')) {
        tokenPosts++;
        assert.equal(JSON.parse(String(init?.body)).test_token, environment === 'test' ? 'true' : 'false');
        return json({ access_token: accessToken, refresh_token: refreshToken, token_type: 'bearer', expires_in: 3600,
          scope: 'read write offline_access', user_id: 9812345 });
      }
      identityGets++; return json({ id: 9812345 });
    });
    await provider.exchangeAuthorizationCode({ clientId, clientSecret, code, state, codeVerifier: verifier,
      redirectUri: MP_OAUTH_REDIRECT_URI, environment }, async result => { assert.equal(result.environment, environment); });
    await provider.refreshCredentials!({ clientId, clientSecret, environment, sellerId: '9812345', refreshToken },
      async result => { assert.equal(result.environment, environment); });
    assert.equal(tokenPosts, 2);
    assert.equal(identityGets, 2);
  }
});

test('MP OAuth provider: ignores remote error body, blocks redirects and bounds response size', async () => {
  for (const fetchDouble of [
    (async () => json({ error: clientSecret, description: refreshToken }, 401)) as typeof fetch,
    (async () => new Response('x'.repeat(32769), { status: 200 })) as typeof fetch,
  ]) {
    await assert.rejects(createMpOAuthProvider(fetchDouble).exchangeAuthorizationCode({ clientId, clientSecret, code, state,
      codeVerifier: verifier, redirectUri: MP_OAUTH_REDIRECT_URI, environment: 'test' }), error => {
      assert.ok(error instanceof MpOAuthProviderError);
      assert.ok(!String(error).includes(clientSecret) && !String(error).includes(refreshToken));
      return true;
    });
  }
  const redirecting: typeof fetch = async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example' } });
  await assert.rejects(createMpOAuthProvider(redirecting).exchangeAuthorizationCode({ clientId, clientSecret, code, state,
    codeVerifier: verifier, redirectUri: MP_OAUTH_REDIRECT_URI, environment: 'test' }), MpOAuthProviderError);
});
