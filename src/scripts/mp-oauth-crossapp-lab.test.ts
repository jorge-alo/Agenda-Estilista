import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExchangeCodeInput, MpOAuthProvider } from '../features/mercadopago/oauth/oauth.provider';
import {
  buildCrossAppOrderPayload, CROSS_APP_ID, CROSS_APP_LAST_ORDER_ID, CROSS_APP_LAST_ORDER_REFERENCE,
  CROSS_APP_SELLER, LAB_AUTHORIZATION_CHECKOUT, LAB_AUTHORIZATION_LAST_ORDER, LAB_AUTHORIZATION_OAUTH,
  LAB_AUTHORIZATION_ORDER, LAB_AUTHORIZATION_RECONCILE,
  createCrossAppLab, createPkce, parseLabCallbackQuery, resolveCrossAppLabConfig,
} from './mp-oauth-crossapp-lab';

const TOKEN = 'APP_USR-FIXTURE-SECRET-NOT-A-REAL-TOKEN';
const REFRESH = 'PRIVATE_REFRESH_FIXTURE';
const SECRET = 'PRIVATE_CLIENT_SECRET_FIXTURE';
const REDIRECT = 'https://tunnel.example.com/api/mercadopago/oauth/callback';
const ORDER = 'ORDTST01M8S4ZKFKP2TJGC2R9H482YD8';
const NOW = Date.parse('2026-12-03T12:00:00Z');
const PHRASES = {
  oauth: `${LAB_AUTHORIZATION_OAUTH} fixture`, lastOrder: `${LAB_AUTHORIZATION_LAST_ORDER} fixture`,
  order: `${LAB_AUTHORIZATION_ORDER} fixture`, checkout: `${LAB_AUTHORIZATION_CHECKOUT} fixture`,
  reconcile: `${LAB_AUTHORIZATION_RECONCILE} fixture`,
};
const config = { applicationId: CROSS_APP_ID, clientSecret: SECRET, redirectUri: REDIRECT,
  sellerId: CROSS_APP_SELLER, lastOrderId: CROSS_APP_LAST_ORDER_ID,
  lastOrderReference: CROSS_APP_LAST_ORDER_REFERENCE };

type HttpCall = { url: string; method: string; body?: string; headers: Headers };
function fixture(options: { seller?: string; orderPatch?: Record<string, unknown>;
  lastOrderPatch?: Record<string, unknown>; lastOrderHttpStatus?: number;
  reconcilePatch?: Record<string, unknown>; transportFailure?: string; persistFailure?: string } = {}) {
  const events: Record<string, unknown>[] = [], exchanges: ExchangeCodeInput[] = [], calls: HttpCall[] = [];
  let sent: Record<string, unknown> | undefined;
  const provider: Pick<MpOAuthProvider, 'exchangeAuthorizationCode'> = {
    async exchangeAuthorizationCode(input) {
      exchanges.push(structuredClone(input));
      if (options.seller === 'throw') throw new Error(`PRIVATE_PROVIDER_ERROR ${TOKEN}`);
      return { sellerId: options.seller ?? CROSS_APP_SELLER, accessToken: TOKEN, refreshToken: REFRESH,
        scopes: ['offline_access', 'read', 'write'], expiresInSeconds: 3600 };
    },
  };
  const transport: typeof fetch = async (url, init) => {
    const path = String(url).replace('https://api.mercadopago.com', ''), method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    calls.push({ url: String(url), method, body: init?.body as string | undefined, headers });
    assert.equal(headers.get('authorization'), `Bearer ${TOKEN}`);
    if (options.transportFailure === path) throw new Error(`PRIVATE_TRANSPORT_ERROR ${TOKEN}`);
    if (method === 'GET' && path === `/v1/orders/${CROSS_APP_LAST_ORDER_ID}`) {
      return Response.json({ id: CROSS_APP_LAST_ORDER_ID, user_id: CROSS_APP_SELLER,
        integration_data: { application_id: CROSS_APP_ID }, external_reference: CROSS_APP_LAST_ORDER_REFERENCE,
        total_amount: '7500.00', currency: 'ARS', type: 'online', processing_mode: 'manual',
        status: 'canceled', status_detail: 'expired', total_paid_amount: '0.00',
        transactions: { payments: [], refunds: [], chargebacks: [] },
        checkout_url: 'https://www.mercadopago.com.ar/checkout/private-secret',
        ...options.lastOrderPatch }, { status: options.lastOrderHttpStatus ?? 200,
        headers: { 'x-request-id': '87654321-4321-4321-4321-cba987654321' } });
    }
    if (method === 'POST' && path === '/v1/orders') {
      const parsed = JSON.parse(init?.body as string) as Record<string, unknown>;
      sent = parsed;
      return Response.json({ id: ORDER, user_id: CROSS_APP_SELLER, integration_data: { application_id: CROSS_APP_ID },
        external_reference: parsed.external_reference, total_amount: '7500.00', currency: 'ARS', type: 'online',
        processing_mode: 'manual', status: 'created', status_detail: 'created', total_paid_amount: '0.00',
        transactions: { payments: [], refunds: [], chargebacks: [] },
        checkout_url: 'https://www.mercadopago.com.ar/checkout/private-secret',
        payer: { email: 'private-buyer@example.invalid', identification: { number: '12345678' } },
        ...options.orderPatch }, { status: 201, headers: { 'x-request-id': '12345678-1234-1234-1234-123456789abc' } });
    }
    if (method === 'GET' && path === `/v1/orders/${ORDER}`) {
      return Response.json({ id: ORDER, user_id: CROSS_APP_SELLER, integration_data: { application_id: CROSS_APP_ID },
        external_reference: sent!.external_reference, total_amount: '7500.00', currency: 'ARS', type: 'online',
        processing_mode: 'manual', status: 'created', status_detail: 'created', total_paid_amount: '0.00',
        transactions: { payments: [], refunds: [], chargebacks: [] },
        checkout_url: 'https://www.mercadopago.com.ar/checkout/private-secret',
        ...options.reconcilePatch }, { status: 200, headers: { 'x-request-id': '12345678-1234-1234-1234-123456789abc' } });
    }
    throw new Error(`UNEXPECTED_FIXTURE_PATH ${path}`);
  };
  const lab = createCrossAppLab({ provider, transport, config, phrases: PHRASES, now: () => NOW,
    persist: async event => {
      if (event.event === options.persistFailure) throw new Error('FIXTURE_PERSISTENCE_FAILURE');
      events.push(structuredClone(event));
    } });
  return { lab, events, exchanges, calls,
    http: (method?: string) => calls.filter(call => method === undefined || call.method === method) };
}
async function ready(f = fixture()) {
  await f.lab.authorizeOAuth(PHRASES.oauth);
  await f.lab.completeOAuth({ code: 'CODE', state: 'STATE', expectedState: 'STATE',
    codeVerifier: 'A'.repeat(43), redirectUri: REDIRECT });
  return f;
}
async function lastOrderVerified(f = fixture()) {
  await ready(f);
  await f.lab.verifyLastOrder(PHRASES.lastOrder);
  return f;
}
async function orderCreated(f = fixture()) {
  await lastOrderVerified(f);
  await f.lab.createOrder(PHRASES.order);
  return f;
}
async function checkoutExposed(f = fixture()) {
  await orderCreated(f);
  await f.lab.exposeCheckout(PHRASES.checkout);
  return f;
}

test('config is local-only, pins app/seller and rejects production or unsafe ports', () => {
  const env = { NODE_ENV: 'development', MP_CROSSAPP_CLIENT_ID: CROSS_APP_ID, MP_CROSSAPP_CLIENT_SECRET: SECRET,
    MP_CROSSAPP_REDIRECT_URI: REDIRECT, MP_CROSSAPP_FRONTEND_ORIGIN: 'http://localhost:5173',
    MP_CROSSAPP_RELAY_PORT: '3001', MP_CROSSAPP_CALLBACK_PORT: '3002',
    MP_CROSSAPP_LAST_ORDER_ID: CROSS_APP_LAST_ORDER_ID };
  assert.equal(resolveCrossAppLabConfig(env).applicationId, CROSS_APP_ID);
  assert.equal(resolveCrossAppLabConfig(env).sellerId, CROSS_APP_SELLER);
  assert.equal(resolveCrossAppLabConfig(env).lastOrderId, CROSS_APP_LAST_ORDER_ID);
  assert.equal(resolveCrossAppLabConfig(env).lastOrderReference, CROSS_APP_LAST_ORDER_REFERENCE);
  for (const patch of [{ NODE_ENV: 'production' }, { MP_CROSSAPP_CLIENT_ID: '999' },
    { MP_CROSSAPP_SELLER_ID: '999' }, { MP_CROSSAPP_REDIRECT_URI: 'https://localhost:8443/api/mercadopago/oauth/callback' },
    { MP_CROSSAPP_RELAY_PORT: '3002' }, { MP_CROSSAPP_CALLBACK_PORT: '0' },
    { MP_CROSSAPP_LAST_ORDER_ID: undefined }, { MP_CROSSAPP_LAST_ORDER_ID: 'ORDTST01M8Z0RGQTBGZJQMSFYX66N7Y5' }]) {
    assert.throws(() => resolveCrossAppLabConfig({ ...env, ...patch }));
  }
});

test('PKCE state is 43 base64url characters and the exact direct-control payload is preserved', () => {
  const pkce = createPkce();
  assert.match(pkce.state, /^[A-Za-z0-9_-]{43}$/);
  assert.match(pkce.verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.match(pkce.challenge, /^[A-Za-z0-9_-]{43}$/);
  const reference = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const payload = JSON.parse(buildCrossAppOrderPayload(reference));
  assert.equal(payload.type, 'online');
  assert.equal(payload.processing_mode, 'manual');
  assert.equal(payload.capture_mode, 'automatic');
  assert.equal(payload.total_amount, '7500.00');
  assert.equal(payload.external_reference, reference);
  assert.equal(payload.items[0].title, 'Control técnico PET sin datos personales');
  assert.deepEqual(payload.config.online.retries, { allowed: false });
  assert.deepEqual(payload.config.payment_method, { max_installments: 1, not_allowed_types: ['ticket'] });
  assert.equal(payload.config.online.success_url,
    `https://localhost:5173/pet-test-token-control?operation=${reference}`);
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'payer'), false);
});

test('last-order GET requires its own authorization and blocks Order creation without it', async () => {
  const f = await ready();
  await assert.rejects(f.lab.verifyLastOrder('wrong'), /LAB_LAST_ORDER_AUTHORIZATION_REQUIRED/);
  assert.equal(f.http('GET').length, 0);
  await assert.rejects(f.lab.createOrder(PHRASES.order), /LAB_ORDER_NOT_AVAILABLE/);
  assert.equal(f.http('POST').length, 0);
  assert.equal(f.lab.state().stage, 'ready');
});

test('last-order GET validates full identity and only canceled/expired before allowing an Order', async () => {
  const expired = await lastOrderVerified(fixture({ lastOrderPatch: { status: 'expired' } }));
  assert.equal(expired.lab.state().stage, 'last_order_verified');
  assert.equal(expired.calls.filter(call => call.url.endsWith(CROSS_APP_LAST_ORDER_ID)).length, 1);
  assert.equal(expired.http('POST').length, 0);
  assert.ok(expired.events.some(event => event.event === 'last_order_verified'
    && event.orderStatus === 'expired' && event.terminal === true));

  for (const status of ['created', 'processed']) {
    const f = await ready(fixture({ lastOrderPatch: { status } }));
    await assert.rejects(f.lab.verifyLastOrder(PHRASES.lastOrder), /LAB_STOPPED_NO_RETRY/);
    assert.equal(f.http('POST').length, 0);
    assert.ok(f.events.some(event => event.event === 'stopped'
      && event.failureCode === 'LAB_LAST_ORDER_NOT_TERMINAL'));
  }

  for (const patch of [{ external_reference: 'wrong' }, { user_id: '999' },
    { integration_data: { application_id: '999' } }, { total_amount: '1.00' }, { currency: 'USD' },
    { type: 'offline' }, { processing_mode: 'automatic' }]) {
    const f = await ready(fixture({ lastOrderPatch: patch }));
    await assert.rejects(f.lab.verifyLastOrder(PHRASES.lastOrder), /LAB_STOPPED_NO_RETRY/);
    assert.equal(f.http('POST').length, 0);
    assert.equal(f.calls.filter(call => call.url.endsWith(CROSS_APP_LAST_ORDER_ID)).length, 1);
    assert.ok(f.events.some(event => event.event === 'stopped'
      && event.failureCode === 'LAB_LAST_ORDER_IDENTITY_REJECTED'));
  }
});

test('last-order GET failure stops without retry and never creates an Order', async () => {
  const notFound = await ready(fixture({ lastOrderHttpStatus: 404 }));
  await assert.rejects(notFound.lab.verifyLastOrder(PHRASES.lastOrder), /LAB_STOPPED_NO_RETRY/);
  assert.equal(notFound.http('POST').length, 0);
  assert.equal(notFound.calls.filter(call => call.url.endsWith(CROSS_APP_LAST_ORDER_ID)).length, 1);
  assert.ok(notFound.events.some(event => event.event === 'stopped'
    && event.failureCode === 'LAB_LAST_ORDER_GET_FAILED'));

  const failed = await ready(fixture({ transportFailure: `/v1/orders/${CROSS_APP_LAST_ORDER_ID}` }));
  await assert.rejects(failed.lab.verifyLastOrder(PHRASES.lastOrder), /LAB_STOPPED_NO_RETRY/);
  assert.equal(failed.http('POST').length, 0);
  assert.equal(failed.calls.filter(call => call.url.endsWith(CROSS_APP_LAST_ORDER_ID)).length, 1);
});

test('OAuth needs its own phrase, exact state, one exchange and the pinned seller; secrets are never persisted', async () => {
  const f = fixture();
  await assert.rejects(f.lab.completeOAuth({ code: 'CODE', state: 'STATE', expectedState: 'STATE',
    codeVerifier: 'A'.repeat(43), redirectUri: REDIRECT }), /LAB_OAUTH_NOT_AVAILABLE/);
  await assert.rejects(f.lab.authorizeOAuth('wrong'), /LAB_OAUTH_AUTHORIZATION_REQUIRED/);
  assert.equal(f.exchanges.length, 0);
  await f.lab.authorizeOAuth(PHRASES.oauth);
  await assert.rejects(f.lab.completeOAuth({ code: 'CODE', state: 'OTHER', expectedState: 'STATE',
    codeVerifier: 'A'.repeat(43), redirectUri: REDIRECT }), /LAB_OAUTH_STATE_MISMATCH/);
  assert.equal(f.exchanges.length, 0);
  await f.lab.completeOAuth({ code: 'CODE', state: 'STATE', expectedState: 'STATE',
    codeVerifier: 'A'.repeat(43), redirectUri: REDIRECT });
  assert.equal(f.lab.state().stage, 'ready');
  assert.equal(f.exchanges.length, 1);
  assert.equal(f.exchanges[0].environment, 'production');
  const printed = JSON.stringify(f.events);
  for (const secret of [TOKEN, REFRESH, SECRET, 'CODE', 'STATE']) assert.ok(!printed.includes(secret));
  assert.ok(f.events.some(event => event.event === 'oauth_verified' && event.sellerId === CROSS_APP_SELLER));
});

test('a foreign seller stops OAuth before any token is kept', async () => {
  const f = fixture({ seller: '999' });
  await f.lab.authorizeOAuth(PHRASES.oauth);
  await assert.rejects(f.lab.completeOAuth({ code: 'CODE', state: 'STATE', expectedState: 'STATE',
    codeVerifier: 'A'.repeat(43), redirectUri: REDIRECT }), /LAB_STOPPED_NO_RETRY/);
  assert.equal(f.lab.state().stage, 'stopped');
  assert.equal(f.lab.state().hasAccessToken, false);
  const stopped = f.events.find(event => event.event === 'stopped');
  assert.equal(stopped?.failureCode, 'LAB_SELLER_MISMATCH');
  assert.ok(!JSON.stringify(f.events).includes(TOKEN));
});

test('Order stays blocked after a failed last-order verification', async () => {
  const f = await ready(fixture({ lastOrderPatch: { status: 'created' } }));
  await assert.rejects(f.lab.verifyLastOrder(PHRASES.lastOrder), /LAB_STOPPED_NO_RETRY/);
  await assert.rejects(f.lab.createOrder(PHRASES.order), /LAB_ORDER_NOT_AVAILABLE/);
  assert.equal(f.http('POST').length, 0);
  assert.equal(f.lab.state().stage, 'stopped');
});

test('one Order POST uses the direct-control payload, one idempotency key and a single checkout exposure', async () => {
  const f = await lastOrderVerified();
  assert.equal(f.calls.filter(call => call.url.endsWith(CROSS_APP_LAST_ORDER_ID)).length, 1);
  await assert.rejects(f.lab.verifyLastOrder(PHRASES.lastOrder), /LAB_LAST_ORDER_NOT_AVAILABLE/);
  const created = await f.lab.createOrder(PHRASES.order);
  assert.deepEqual(created, { orderId: ORDER, orderStatus: 'created' });
  const posts = f.http('POST');
  assert.equal(posts.length, 1);
  assert.match(posts[0].headers.get('x-idempotency-key') ?? '', /^[0-9a-f-]{36}$/);
  const sent = JSON.parse(posts[0].body!);
  assert.equal(sent.external_reference, f.lab.state().reference);
  assert.equal(sent.items[0].title, 'Control técnico PET sin datos personales');
  assert.equal(Object.prototype.hasOwnProperty.call(sent, 'payer'), false);
  await assert.rejects(f.lab.createOrder(PHRASES.order), /LAB_ORDER_NOT_AVAILABLE/);
  assert.equal(f.http('POST').length, 1);
  await assert.rejects(f.lab.exposeCheckout('wrong'), /LAB_CHECKOUT_AUTHORIZATION_REQUIRED/);
  const checkout = await f.lab.exposeCheckout(PHRASES.checkout);
  assert.match(checkout, /^https:\/\/www\.mercadopago\.com\.ar\//);
  await assert.rejects(f.lab.exposeCheckout(PHRASES.checkout), /LAB_CHECKOUT_NOT_AVAILABLE/);
  const printed = JSON.stringify(f.events);
  for (const secret of [TOKEN, REFRESH, SECRET, 'private-buyer@example.invalid', checkout]) assert.ok(!printed.includes(secret));
});

test('wrong Order identity stops without retry and never exposes Checkout', async () => {
  const f = await lastOrderVerified(fixture({ orderPatch: { user_id: '999' } }));
  await assert.rejects(f.lab.createOrder(PHRASES.order), /LAB_STOPPED_NO_RETRY/);
  await assert.rejects(f.lab.createOrder(PHRASES.order), /LAB_ORDER_NOT_AVAILABLE/);
  assert.equal(f.http('POST').length, 1);
  assert.equal(f.lab.state().stage, 'stopped');
  assert.ok(f.events.some(event => event.event === 'stopped' && event.failureCode === 'LAB_ORDER_IDENTITY_REJECTED'));
});

test('ambiguous Order POST is never retried', async () => {
  const f = await lastOrderVerified(fixture({ transportFailure: '/v1/orders' }));
  await assert.rejects(f.lab.createOrder(PHRASES.order), /LAB_STOPPED_NO_RETRY/);
  await assert.rejects(f.lab.createOrder(PHRASES.order), /LAB_ORDER_NOT_AVAILABLE/);
  assert.equal(f.http('POST').length, 1);
});

test('approved test payment is verified by exactly one GET and records only sanitized evidence', async () => {
  const f = await checkoutExposed(fixture({ reconcilePatch: { status: 'processed', status_detail: 'accredited',
    total_paid_amount: '7500.00', transactions: { payments: [{ status: 'processed', status_detail: 'accredited',
      amount: '7500.00', payer: { email: 'private-buyer@example.invalid' }, card: { number: '4111111111111111' } }],
    refunds: [], chargebacks: [] } } }));
  const outcome = await f.lab.reconcile(PHRASES.reconcile);
  assert.equal(outcome, 'approved_test_payment_verified');
  const newOrderGets = () => f.calls.filter(call => call.url.endsWith(`/v1/orders/${ORDER}`)).length;
  assert.equal(newOrderGets(), 1);
  await assert.rejects(f.lab.reconcile(PHRASES.reconcile), /LAB_RECONCILE_NOT_AVAILABLE/);
  assert.equal(newOrderGets(), 1);
  assert.equal(f.lab.state().stage, 'done');
  const evidence = JSON.stringify(f.events);
  for (const secret of [TOKEN, REFRESH, SECRET, 'private-buyer@example.invalid', '4111111111111111', 'private-secret']) {
    assert.ok(!evidence.includes(secret));
  }
  assert.ok(f.events.some(event => event.event === 'reconciliation'
    && event.outcome === 'approved_test_payment_verified' && event.paymentCount === 1));
});

test('failed and incomplete payments are classified conservatively without retry or refund', async () => {
  const failed = await checkoutExposed(fixture({ reconcilePatch: { status: 'expired', status_detail: 'expired',
    total_paid_amount: '0.00', transactions: { payments: [], refunds: [], chargebacks: [] } } }));
  assert.equal(await failed.lab.reconcile(PHRASES.reconcile), 'failed_test_payment_verified');
  const incomplete = await checkoutExposed(fixture({ reconcilePatch: { status: 'processed',
    total_paid_amount: undefined, transactions: undefined } }));
  assert.equal(await incomplete.lab.reconcile(PHRASES.reconcile), 'review_required_payment_not_verified');
  assert.ok(incomplete.events.some(event => event.event === 'reconciliation'
    && event.paymentEvidenceComplete === false));
  assert.ok(incomplete.calls.every(call => !/refund|cancel|payments\/search/i.test(call.url)));
});

test('callback parser accepts only the exact route, state and code/error pair', () => {
  assert.deepEqual(parseLabCallbackQuery(`/api/mercadopago/oauth/callback?state=${'S'.repeat(43)}&code=CODE`,
    'S'.repeat(43)), { code: 'CODE' });
  assert.deepEqual(parseLabCallbackQuery(`/api/mercadopago/oauth/callback?state=${'S'.repeat(43)}&error=access_denied`,
    'S'.repeat(43)), { error: 'access_denied' });
  assert.throws(() => parseLabCallbackQuery(`/api/mercadopago/oauth/callback?state=${'S'.repeat(43)}&code=CODE`,
    'X'.repeat(43)), /LAB_OAUTH_STATE_MISMATCH/);
  assert.throws(() => parseLabCallbackQuery(`/api/other?state=${'S'.repeat(43)}&code=CODE`,
    'S'.repeat(43)), /LAB_OAUTH_CODE_INVALID/);
  assert.throws(() => parseLabCallbackQuery(`/api/mercadopago/oauth/callback?state=${'S'.repeat(43)}`,
    'S'.repeat(43)), /LAB_OAUTH_CODE_INVALID/);
});
