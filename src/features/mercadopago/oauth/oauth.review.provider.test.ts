import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMpOAuthProvider, MP_OAUTH_REDIRECT_URI, MpOAuthProviderError } from './oauth.provider';

const input = { clientId: '123', clientSecret: 'fixture-only', code: 'fixture-code', state: 'S'.repeat(43),
  codeVerifier: 'V'.repeat(43), redirectUri: MP_OAUTH_REDIRECT_URI, environment: 'test' as const };
const token = { access_token: 'fixture-access', refresh_token: 'fixture-refresh', token_type: 'bearer',
  scope: 'read write offline_access', user_id: 456, expires_in: 3600, live_mode: false };

for (const stalled of ['token', 'identity'] as const) {
  test(`review H5: timeout covers headers AND stalled ${stalled} body and cancels the reader`, { timeout: 1000 }, async () => {
    let cancelled = false;
    let calls = 0;
    const fake: typeof fetch = async () => {
      calls++;
      if (stalled === 'identity' && calls === 1) return new Response(JSON.stringify(token), { status: 200 });
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode('{')); },
        cancel() { cancelled = true; },
      }), { status: 200 });
    };
    await assert.rejects(createMpOAuthProvider(fake, 25).exchangeAuthorizationCode(input), MpOAuthProviderError);
    assert.equal(cancelled, true);
    assert.equal(calls, stalled === 'token' ? 1 : 2);
  });
}
