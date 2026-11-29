import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMpOAuthProvider, MpOAuthProviderError } from './oauth.provider';
import type { OAuthTokenResult } from './oauth.types';

const input = { clientId: '123', clientSecret: 'fixture-secret', environment: 'test' as const,
  sellerId: '456', refreshToken: 'fixture-old-refresh' };
const payload = { access_token: 'fixture-new-access', refresh_token: 'fixture-new-refresh', token_type: 'bearer',
  user_id: 456, live_mode: false, expires_in: 3600, scope: 'read write offline_access' };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

test('3B provider: refresh rotates pair, has no authorization code/PKCE and retains BEFORE identity request', async () => {
  const sequence: string[] = [];
  let body: Record<string, unknown> = {};
  let retained: OAuthTokenResult | undefined;
  const fake: typeof fetch = async (url, options) => {
    if (String(url).endsWith('/oauth/token')) {
      sequence.push('token');
      body = JSON.parse(String(options?.body));
      return json(payload);
    }
    sequence.push('identity');
    assert.ok(retained?.refreshToken === payload.refresh_token);
    return json({ id: 456 });
  };
  const provider = createMpOAuthProvider(fake);
  const result = await provider.refreshCredentials!(input, async value => { sequence.push('retain'); retained = value; });
  assert.deepEqual(sequence, ['token','retain','identity']);
  assert.deepEqual(Object.keys(body).sort(), ['client_id','client_secret','grant_type','refresh_token','test_token']);
  assert.equal(body.grant_type, 'refresh_token');
  assert.ok(body.refresh_token === input.refreshToken && result.refreshToken === payload.refresh_token);
  assert.ok(result.accessToken === payload.access_token);
});

test('3B provider: keeps complete encrypted-store candidate even if identity, scopes or environment validation fails', async () => {
  for (const [token, identity] of [[payload, { id: 999 }], [{ ...payload, scope: 'read' }, { id: 456 }],
    [{ ...payload, scope: '' }, { id: 456 }],
    [{ ...payload, live_mode: true }, { id: 456 }]] as const) {
    let retained = false;
    const fake: typeof fetch = async url => String(url).endsWith('/oauth/token') ? json(token) : json(identity);
    await assert.rejects(createMpOAuthProvider(fake).refreshCredentials!(input, async value => {
      retained = value.refreshToken === payload.refresh_token;
    }), MpOAuthProviderError);
    assert.equal(retained, true);
  }
});

test('3B provider: remote uncertainty is not retried, and retained rotating token survives identity timeout', { timeout: 1500 }, async () => {
  let tokenCalls = 0;
  let retained = false;
  let cancelled = false;
  const fake: typeof fetch = async url => {
    if (String(url).endsWith('/oauth/token')) { tokenCalls++; return json(payload); }
    return new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } }), { status: 200 });
  };
  await assert.rejects(createMpOAuthProvider(fake, 25).refreshCredentials!(input, async () => { retained = true; }), MpOAuthProviderError);
  assert.equal(tokenCalls, 1);
  assert.equal(retained, true);
  assert.equal(cancelled, true);
});

test('3B provider: authorization-code exchange also retains the token response before validation', async () => {
  let retained = false;
  const fake: typeof fetch = async url => String(url).endsWith('/oauth/token') ? json(payload) : json({ id: 999 });
  await assert.rejects(createMpOAuthProvider(fake).exchangeAuthorizationCode({ ...input, code: 'fixture-code',
    state: 's'.repeat(43), codeVerifier: 'v'.repeat(43),
    redirectUri: 'https://agenda-estilista-production.up.railway.app/api/mercadopago/oauth/callback' },
  async value => { retained = value.refreshToken === payload.refresh_token; }), MpOAuthProviderError);
  assert.equal(retained, true);
});

test('refresh uses RFC syntax but never infers omitted, malformed or incomplete scopes from the old grant',async()=>{
  for(const scope of ['read write offline_access https://example.test/Scope 9Custom',
    undefined,'read write','READ write offline_access','read write offline_access bad\\value','read\twrite offline_access']){
    let retained:OAuthTokenResult|undefined,identityCalls=0,tokenCalls=0;
    const provider=createMpOAuthProvider(async url=>{
      if(String(url).endsWith('/oauth/token')){tokenCalls++;return json({...payload,scope});}
      assert.ok(retained);identityCalls++;return json({id:456});
    });
    const promise=provider.refreshCredentials!(input,async result=>{retained=result;});
    const accepted=scope?.includes('https://')===true;
    if(accepted){
      const result=await promise;
      assert.deepEqual(result.scopes,['9Custom','https://example.test/Scope','offline_access','read','write']);
    }else await assert.rejects(promise,MpOAuthProviderError);
    assert.equal(retained?.refreshToken,payload.refresh_token);
    assert.equal(tokenCalls,1);assert.equal(identityCalls,accepted?1:0);
  }
});
