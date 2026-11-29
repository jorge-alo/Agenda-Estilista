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

test('OAuth token_type is case-insensitive; diagnostic reports only the structural field, never its value',async()=>{
  for(const tokenType of ['Bearer','BEARER','bEaReR']){
    let retained=false,identity=false;
    const fetchDouble:typeof fetch=async url=>String(url).endsWith('/oauth/token')?json({access_token:accessToken,refresh_token:refreshToken,
      token_type:tokenType,expires_in:3600,scope:'read write offline_access',user_id:'9812345',live_mode:false})
      :(identity=true,json({id:'9812345'}));
    const grant=await createMpOAuthProvider(fetchDouble).exchangeAuthorizationCode({clientId,clientSecret,code,state,
      codeVerifier:verifier,redirectUri:MP_OAUTH_REDIRECT_URI,environment:'test'},async()=>{retained=true;});
    assert.equal(retained,true);assert.equal(identity,true);assert.equal(grant.sellerId,'9812345');
  }
  for(const [bad,expected] of [[{token_type:'mac'},'token_type_invalid'],[{access_token:'bad token'},'access_token_invalid'],
    [{refresh_token:''},'refresh_token_invalid'],[{expires_in:0},'expires_in_invalid'],[{live_mode:'true'},'live_mode_invalid']] as const){
    const reasons:string[]=[],events:string[]=[],value={access_token:accessToken,refresh_token:refreshToken,token_type:'bearer',
      expires_in:3600,scope:'read write offline_access',user_id:'9812345',live_mode:false,...bad};
    let idCalls=0,retained=false;
    await assert.rejects(createMpOAuthProvider(async()=>{idCalls++;return json(value);}).exchangeAuthorizationCode({clientId,clientSecret,code,state,
      codeVerifier:verifier,redirectUri:MP_OAUTH_REDIRECT_URI,environment:'test'},async()=>{retained=true;},
      async()=>{events.push('subject_received');},async reason=>{reasons.push(reason);}),MpOAuthProviderError);
    assert.deepEqual(events,['subject_received']);assert.deepEqual(reasons,[expected]);assert.equal(idCalls,1);assert.equal(retained,false);
    assert.ok(!JSON.stringify(reasons).includes(clientSecret)&&!JSON.stringify(reasons).includes(accessToken));
  }
});

test('OAuth structural diagnostic callback failure never changes safe provider error',async()=>{
  await assert.rejects(createMpOAuthProvider(async()=>json({access_token:accessToken,refresh_token:refreshToken,token_type:'Bearer!',
    expires_in:3600,scope:'read write offline_access',user_id:'9812345'})).exchangeAuthorizationCode({clientId,clientSecret,code,state,
      codeVerifier:verifier,redirectUri:MP_OAUTH_REDIRECT_URI,environment:'test'},async()=>undefined,async()=>undefined,
      async()=>{throw new Error(`${clientSecret} PRIVATE_CALLBACK_DATA`);}),error=>{
        assert.ok(error instanceof MpOAuthProviderError);assert.ok(!String(error).includes(clientSecret)&&!String(error).includes('PRIVATE_CALLBACK_DATA'));return true;
      });
});

test('sandbox post-retention validation emits only static stage codes for environment, scopes and identity',async()=>{
  const redirect='https://callback-local.example.test/api/mercadopago/oauth/callback';
  const cases=[
    {token:{live_mode:false},identity:{id:'9812345',site_id:'MLA',tags:['test_user']},reason:'environment_mismatch',identityCalls:0,http:undefined},
    {token:{scope:'read'},identity:{id:'9812345',site_id:'MLA',tags:['test_user']},reason:'required_scope_missing',identityCalls:0,http:undefined},
    {token:{},identity:{id:'9812345',site_id:'MLA',tags:['test_user']},reason:'identity_lookup_failed',identityCalls:1,http:503},
    {token:{},identity:{id:'9812346',site_id:'MLA',tags:['test_user']},reason:'identity_seller_mismatch',identityCalls:1,http:undefined},
    {token:{},identity:{id:'9812345',site_id:'MLB',tags:['test_user']},reason:'sandbox_site_mismatch',identityCalls:1,http:undefined},
    {token:{},identity:{id:'9812345',site_id:'MLA',tags:[]},reason:'sandbox_test_user_missing',identityCalls:1,http:undefined},
  ] as const;
  for(const scenario of cases){
    const reasons:string[]=[],order:string[]=[];let identityCalls=0;
    const fake:typeof fetch=async url=>{
      if(String(url).endsWith('/oauth/token'))return json({access_token:accessToken,refresh_token:refreshToken,token_type:'BeArEr',
        expires_in:3600,scope:'read write offline_access',user_id:'9812345',live_mode:true,...scenario.token});
      identityCalls++;return scenario.http?json({private:'not-retained'},scenario.http):json(scenario.identity);
    };
    await assert.rejects(createMpOAuthProvider(fake,5000,{redirectUri:redirect,sandboxOnly:true}).exchangeAuthorizationCode({
      clientId,clientSecret,code,state,codeVerifier:verifier,redirectUri:redirect,environment:'production'},
      async()=>{order.push('retained');},async()=>{order.push('subject');},async reason=>{reasons.push(reason);}),MpOAuthProviderError);
    assert.deepEqual(order,['subject','retained']);assert.equal(identityCalls,scenario.identityCalls);
    assert.deepEqual(reasons,[scenario.reason]);
    const sanitized=JSON.stringify(reasons);for(const secret of [clientSecret,accessToken,refreshToken,code,state,'private'])assert.ok(!sanitized.includes(secret));
  }
});

test('OAuth post-retention identity event is still produced for the fixed seller, while test identity fields remain unreturned',async()=>{
  const redirect='https://callback-local.example.test/api/mercadopago/oauth/callback';let calls=0;
  const fake:typeof fetch=async url=>{calls++;return String(url).endsWith('/oauth/token')
    ?json({access_token:accessToken,refresh_token:refreshToken,token_type:'Bearer',expires_in:3600,
      scope:'read write offline_access',user_id:'9812345',live_mode:true})
    :json({id:'9812345',site_id:'MLA',tags:['test_user'],email:'PRIVATE_EMAIL'});};
  const result=await createMpOAuthProvider(fake,5000,{redirectUri:redirect,sandboxOnly:true}).exchangeAuthorizationCode({
    clientId,clientSecret,code,state,codeVerifier:verifier,redirectUri:redirect,environment:'production'});
  assert.equal(calls,2);assert.equal(result.sellerId,'9812345');assert.ok(!JSON.stringify(result).includes('PRIVATE_EMAIL'));
});

test('local sandbox diagnostics classify post-retention failures without persisting identity values',async()=>{
  const redirect='https://callback-local.example.test/api/mercadopago/oauth/callback';
  const scenarios=[
    {token:{live_mode:false},identity:{id:'9812345',site_id:'MLA',tags:['test_user']},diagnostic:'environment_mismatch',identityCalls:0,http:undefined},
    {token:{scope:'read'},identity:{id:'9812345',site_id:'MLA',tags:['test_user']},diagnostic:'required_scope_missing',identityCalls:0,http:undefined},
    {token:{},identity:{id:'9812345',site_id:'MLB',tags:['test_user']},diagnostic:'sandbox_site_mismatch',identityCalls:1,http:undefined},
    {token:{},identity:{id:'9812345',site_id:'MLA',tags:[]},diagnostic:'sandbox_test_user_missing',identityCalls:1,http:undefined},
    {token:{},identity:{id:'9812346',site_id:'MLA',tags:['test_user']},diagnostic:'identity_seller_mismatch',identityCalls:1,http:undefined},
  ] as const;
  for(const scenario of scenarios){
    const events:string[]=[],reasons:string[]=[];let identityCalls=0,retained=false;
    const fake:typeof fetch=async url=>{
      if(String(url)==='https://api.mercadopago.com/oauth/token')return json({access_token:accessToken,refresh_token:refreshToken,
        token_type:'Bearer',expires_in:3600,scope:'read write offline_access',user_id:'9812345',live_mode:true,...scenario.token});
      identityCalls++;return json({...scenario.identity,email:'PRIVATE_EMAIL_SENTINEL'});
    };
    await assert.rejects(createMpOAuthProvider(fake,5000,{redirectUri:redirect,sandboxOnly:true}).exchangeAuthorizationCode({
      clientId,clientSecret,code,state,codeVerifier:verifier,redirectUri:redirect,environment:'production'},
      async()=>{retained=true;events.push('result_retained');},async()=>{events.push('subject_received');},async reason=>{reasons.push(reason);}),MpOAuthProviderError);
    assert.equal(retained,true);assert.equal(events[0],'subject_received');assert.equal(identityCalls,scenario.identityCalls);
    assert.deepEqual(reasons,[scenario.diagnostic]);
    assert.ok(!JSON.stringify({events,reasons}).includes('PRIVATE_EMAIL_SENTINEL'));
  }
  const events:string[]=[],reasons:string[]=[];let retained=false;
  const lookupFailure=createMpOAuthProvider(async url=>String(url).endsWith('/oauth/token')
    ?json({access_token:accessToken,refresh_token:refreshToken,token_type:'bearer',expires_in:3600,
      scope:'read write offline_access',user_id:'9812345',live_mode:true})
    :new Response('PRIVATE_IDENTITY_BODY',{status:503}),5000,{redirectUri:redirect,sandboxOnly:true});
  await assert.rejects(lookupFailure.exchangeAuthorizationCode({clientId,clientSecret,code,state,codeVerifier:verifier,
    redirectUri:redirect,environment:'production'},async()=>{retained=true;events.push('result_retained');},
    async()=>{events.push('subject_received');},async reason=>{reasons.push(reason);}),MpOAuthProviderError);
  assert.equal(retained,true);assert.deepEqual(events,['subject_received','result_retained']);assert.deepEqual(reasons,['identity_lookup_failed']);
  assert.ok(!JSON.stringify(reasons).includes('PRIVATE_IDENTITY_BODY'));
});

test('OAuth scope failures emit specific static diagnostics after retaining the rotating token pair',async()=>{
  const scenarios:{label:string;scope:unknown;expected:string;normalized:string[]}[]=[
    {label:'scope absent',scope:undefined,expected:'scope_absent',normalized:[]},
    {label:'scope empty',scope:'   ',expected:'scope_empty',normalized:[]},
    {label:'newline is malformed, not an empty scope',scope:'\n',expected:'scope_malformed',normalized:[]},
    {label:'scope wrong type',scope:42,expected:'scope_not_string',normalized:[]},
    {label:'scope too long',scope:'x'.repeat(2049),expected:'scope_too_long',normalized:[]},
    {label:'scope too many',scope:Array.from({length:33},(_,i)=>`s${i}`).join(' '),expected:'scope_too_many',normalized:[]},
    {label:'scope malformed',scope:'read write bad\\value',expected:'scope_malformed',normalized:[]},
    {label:'unsupported scope with required scope missing',scope:'read write profile_extra',expected:'scope_unsupported',normalized:['profile_extra','read','write']},
    {label:'required scope missing',scope:'read',expected:'required_scope_missing',normalized:['read']},
  ];
  for(const {label,scope,expected,normalized} of scenarios){
    const reasons:string[]=[],order:string[]=[];let identityCalls=0;
    const token:Record<string,unknown>={access_token:accessToken,refresh_token:refreshToken,token_type:'Bearer',
      expires_in:3600,user_id:'9812345',live_mode:true};
    if(scope!==undefined)token.scope=scope;
    const provider=createMpOAuthProvider(async url=>{
      if(String(url).endsWith('/oauth/token'))return json(token);
      identityCalls++;return json({id:'9812345'});
    });
    await assert.rejects(provider.exchangeAuthorizationCode({clientId,clientSecret,code,state,codeVerifier:verifier,
      redirectUri:MP_OAUTH_REDIRECT_URI,environment:'production'},async result=>{
        order.push('retained');assert.deepEqual(result.scopes,normalized);
      },async()=>{order.push('subject');},async reason=>{reasons.push(reason);}),MpOAuthProviderError,label);
    assert.deepEqual(order,['subject','retained'],label);
    assert.deepEqual(reasons,[expected],label);
    assert.equal(identityCalls,0,label);
    const sanitized=JSON.stringify(reasons);
    for(const sensitive of [clientSecret,accessToken,refreshToken,code,state,'bad\\value','profile_extra'])assert.ok(!sanitized.includes(sensitive),label);
  }
  // An additional syntactically-valid scope does not change the existing grant acceptance rule.
  let calls=0;
  const accepted=await createMpOAuthProvider(async()=>json(++calls===1?{access_token:accessToken,refresh_token:refreshToken,
    token_type:'Bearer',expires_in:3600,scope:'read write offline_access profile_extra',user_id:'9812345',live_mode:true}:{id:'9812345'}))
    .exchangeAuthorizationCode({clientId,clientSecret,code,state,codeVerifier:verifier,redirectUri:MP_OAUTH_REDIRECT_URI,environment:'production'});
  assert.ok(accepted.scopes.includes('profile_extra'));
});

test('OAuth provider accepts RFC scope tokens while rejecting malformed syntax, missing permissions and oversized sets',async()=>{
  const required=['read','write','offline_access'];
  const extras=['https://example.test/Scope','9Custom','UPPER','!#$%&\'()*+,-./:;<=>?@[]^_`{|}~','x'.repeat(64)];
  const scenarios=[
    {scope:[...required,...extras,'read'].join(' '),accepted:true},
    ...['read','write','offline_access'].map(missing=>({
      scope:[...required.filter(scope=>scope!==missing),missing.toUpperCase(),`${missing}/extra`].join(' '),accepted:false,
    })),
    ...['read write offline_access bad"value','read write offline_access bad\\value',
      'read\twrite offline_access','read\nwrite offline_access','read write offline_access\n',
      'read\u00a0write offline_access','read write offline_access é',' read write offline_access',
      'read  write offline_access','read write offline_access ',`read write offline_access ${'x'.repeat(65)}`,
      [...required,...Array.from({length:30},(_,i)=>`s${i}`)].join(' '),
      [...required,...Array.from({length:29},(_,i)=>`${i}`.padEnd(64,'x'))].join(' ')+' '.repeat(200),
    ].map(scope=>({scope,accepted:false})),
  ];
  for(const {scope,accepted} of scenarios){
    let retained=false,identityCalls=0;
    const provider=createMpOAuthProvider(async url=>{
      if(String(url).endsWith('/oauth/token'))return json({access_token:accessToken,refresh_token:refreshToken,
        token_type:'Bearer',expires_in:3600,scope,user_id:'9812345',live_mode:false});
      assert.equal(retained,true);identityCalls++;return json({id:'9812345'});
    });
    const promise=provider.exchangeAuthorizationCode({clientId,clientSecret,code,state,codeVerifier:verifier,
      redirectUri:MP_OAUTH_REDIRECT_URI,environment:'test'},async()=>{retained=true;});
    if(accepted)assert.deepEqual((await promise).scopes,[...new Set([...required,...extras])].sort());
    else await assert.rejects(promise,MpOAuthProviderError);
    assert.equal(retained,true);assert.equal(identityCalls,accepted?1:0);
  }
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
