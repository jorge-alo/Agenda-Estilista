import assert from 'node:assert/strict';
import test from 'node:test';
import { AUTHORIZATION_BALANCE_PAYMENT_RECOVERY, AUTHORIZATION_DECLINED_PAYMENT_RECOVERY,
  AUTHORIZATION_NO_RETURN_URLS_RECOVERY, AUTHORIZATION_PREVIOUS_ORDER_RECOVERY, AUTHORIZATION_RECOVERY,
  BALANCE_PAYMENT_ORDER, NO_RETURN_URLS_ORDER,
  createOAuthOrderRecovery, DECLINED_PAYMENT_ORDER, PREVIOUS_ORDER, RECOVERY_ORDER } from './mp-oauth-order-probe.core';
import type { ProbeAccess } from './mp-oauth-order-probe.store';
import { PROBE_SCOPE } from './mp-oauth-order-probe.store';

const token = 'SECRET-FIXTURE-ONLY';
const app = '5432318588354895';
const expiresAt = '2026-12-02T16:00:00.000Z';
const NOW = Date.parse('2026-12-02T15:30:00.000Z');
function access(revision = 1): ProbeAccess {
  return { applicationId: app, revision, expiresAt, sourcePayload: '{"fixture":"source"}',
    authorization: () => `Bearer ${token}` };
}
type RecoveryOrder = typeof RECOVERY_ORDER | typeof PREVIOUS_ORDER | typeof DECLINED_PAYMENT_ORDER
  | typeof BALANCE_PAYMENT_ORDER | typeof NO_RETURN_URLS_ORDER;
function order(patch: Record<string, unknown> = {}, target: RecoveryOrder = RECOVERY_ORDER) {
  return { id: target.id, user_id: PROBE_SCOPE.sellerId, integration_data: { application_id: app },
    external_reference: target.reference, total_amount: target.amount, currency: target.currency,
    type: 'online', processing_mode: 'manual', status: 'created', total_paid_amount: '0.00',
    transactions: { payments: [], refunds: [], chargebacks: [] }, checkout_url: 'https://www.mercadopago.com.ar/private',
    payer: { email: 'buyer@example.invalid', identification: { number: 'secret-id' } }, ...patch };
}
function fixture(options: { identity?: Record<string, unknown>; order?: Record<string, unknown>; status?: number;
  identityStatus?: number; failOrder?: boolean; target?: RecoveryOrder;
  authorization?: string } = {}) {
  const calls: { url: string; method: string; authorization: string | null }[] = [];
  const events: Record<string, unknown>[] = [];
  let current = access();
  const target = options.target ?? RECOVERY_ORDER;
  const authorization = options.authorization ?? AUTHORIZATION_RECOVERY;
  const recovery = createOAuthOrderRecovery({ now: () => NOW, loadAccess: async () => current, order: target, authorization,
    persist: async event => { events.push(structuredClone(event)); }, transport: async (url, init) => {
      calls.push({ url: String(url), method: init?.method ?? '', authorization: new Headers(init?.headers).get('authorization') });
      assert.equal(init?.method, 'GET'); assert.equal(init?.redirect, 'error');
      assert.equal(new URL(String(url)).origin, 'https://api.mercadopago.com');
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${token}`);
      if (String(url).endsWith('/users/me')) return Response.json(options.identity ?? {
        id: PROBE_SCOPE.sellerId, site_id: 'MLA', tags: ['test_user'], email: 'buyer@example.invalid' },
      { status: options.identityStatus ?? 200 });
       assert.equal(String(url), `https://api.mercadopago.com/v1/orders/${target.id}`);
      if (options.failOrder) throw new Error('PRIVATE TOKEN');
       return Response.json(options.order ?? order({}, target), { status: options.status ?? 200 });
    } });
  return { recovery, calls, events, changeAccess: (next: ProbeAccess) => { current = next; } };
}

test('recovery requires explicit authorization, verifies OAuth seller then performs one exact-ID GET only', async () => {
  const f = fixture();
  await assert.rejects(f.recovery.reconcile());
  await assert.rejects(f.recovery.authorize('')); assert.equal(f.calls.length, 0);
  await f.recovery.authorize(AUTHORIZATION_RECOVERY);
  assert.deepEqual(f.calls.map(c => c.url), ['https://api.mercadopago.com/users/me']);
  assert.equal(await f.recovery.reconcile(), 'open_unpaid_not_closed');
  await assert.rejects(f.recovery.reconcile());
  assert.deepEqual(f.calls.map(c => c.url), ['https://api.mercadopago.com/users/me',
    `https://api.mercadopago.com/v1/orders/${RECOVERY_ORDER.id}`]);
  assert.ok(f.calls.every(c => c.method === 'GET'));
  assert.deepEqual(f.recovery.state(), { stage: 'done', counts: { identity: 1, orderGet: 1 } });
  const evidence = JSON.stringify(f.events);
  for (const privateValue of [token, 'buyer@example.invalid', 'secret-id', 'www.mercadopago.com.ar/private']) {
    assert.ok(!evidence.includes(privateValue));
  }
  assert.ok(f.events.some(e => e.event === 'response' && e.kind === 'orderGet'));
  assert.ok(f.events.some(e => e.event === 'reconciliation' && e.outcome === 'open_unpaid_not_closed'));
});

for (const [name, identity] of Object.entries({ wrongSeller: { id: '1', site_id: 'MLA', tags: ['test_user'] },
  realSeller: { id: PROBE_SCOPE.sellerId, site_id: 'MLA', tags: [] },
  wrongSite: { id: PROBE_SCOPE.sellerId, site_id: 'MLB', tags: ['test_user'] } })) {
  test(`recovery refuses ${name} and makes no Order GET`, async () => {
    const f = fixture({ identity });
    await assert.rejects(f.recovery.authorize(AUTHORIZATION_RECOVERY));
    await assert.rejects(f.recovery.reconcile());
    assert.deepEqual(f.calls.map(c => c.url), ['https://api.mercadopago.com/users/me']);
  });
}

for (const [name, patch] of Object.entries({ wrongId: { id: 'ORDTST01AAAAAAAAAAAAAAAAAAAAAAAAAA' },
  wrongSeller: { user_id: '1' }, wrongApp: { integration_data: { application_id: '1' } },
  wrongReference: { external_reference: 'wrong' }, wrongAmount: { total_amount: '1.00' },
  wrongCurrency: { currency: 'USD' }, wrongType: { type: 'offline' }, wrongMode: { processing_mode: 'automatic' } })) {
  test(`recovery rejects fetched Order ${name} and does not classify it`, async () => {
    const f = fixture({ order: order(patch) }); await f.recovery.authorize(AUTHORIZATION_RECOVERY);
    await assert.rejects(f.recovery.reconcile());
    assert.equal(f.calls.filter(c => c.url.includes('/v1/orders/')).length, 1);
    assert.ok(!f.events.some(e => e.event === 'reconciliation'));
    assert.ok(!f.calls.some(c => c.method === 'POST'));
  });
}

test('missing or malformed transaction evidence is review_required, never closed/unpaid', async () => {
  for (const patch of [{ transactions: undefined }, { transactions: { payments: [], refunds: [] } },
    { total_paid_amount: undefined }, { total_paid_amount: '7500.00' },
    { transactions: { payments: [{}], refunds: [], chargebacks: [] }, total_paid_amount: '0.00' }]) {
    const f = fixture({ order: order(patch) }); await f.recovery.authorize(AUTHORIZATION_RECOVERY);
    const outcome = await f.recovery.reconcile();
    assert.match(outcome, /^review_required/);
    assert.ok(!f.events.some(e => e.outcome === 'closed_unpaid_verified'));
    assert.ok(f.calls.every(c => c.method === 'GET'));
  }
});

test('only terminal status with complete empty payment arrays and zero amount is reported closed unpaid', async () => {
  for (const status of ['canceled', 'cancelled', 'expired']) {
    const f = fixture({ order: order({ status }) }); await f.recovery.authorize(AUTHORIZATION_RECOVERY);
    assert.equal(await f.recovery.reconcile(), 'closed_unpaid_verified');
    assert.ok(f.calls.every(c => c.method === 'GET'));
  }
  const nonterminal = fixture({ order: order({ status: 'processed' }) });
  await nonterminal.recovery.authorize(AUTHORIZATION_RECOVERY);
  assert.equal(await nonterminal.recovery.reconcile(), 'review_required_nonterminal_state');
});

test('previous A Order can be recovered by its own exact-ID GET-only authorization', async () => {
  const f = fixture({ target: PREVIOUS_ORDER, authorization: AUTHORIZATION_PREVIOUS_ORDER_RECOVERY,
    order: order({ total_paid_amount: undefined, transactions: undefined }, PREVIOUS_ORDER) });
  await f.recovery.authorize(AUTHORIZATION_PREVIOUS_ORDER_RECOVERY);
  assert.equal(await f.recovery.reconcile(), 'review_required_incomplete_payment_evidence');
  assert.deepEqual(f.calls.map(c => [c.url, c.method]), [
    ['https://api.mercadopago.com/users/me', 'GET'],
    [`https://api.mercadopago.com/v1/orders/${PREVIOUS_ORDER.id}`, 'GET'],
  ]);
  assert.ok(f.events.every(e => !String(e.event).includes('closed_unpaid_verified')));
  assert.ok(f.calls.every(c => c.method === 'GET'));
});

test('declined test-payment Order recovery is exact-ID GET-only and preserves sanitized rejection/financial evidence', async () => {
  const response = order({ status: 'rejected', status_detail: 'cc_rejected_insufficient_amount',
    total_paid_amount: '0.00', transactions: { payments: [{ status: 'rejected',
      status_detail: 'cc_rejected_insufficient_amount', amount: '7500.00' }], refunds: [], chargebacks: [] } }, DECLINED_PAYMENT_ORDER);
  const f = fixture({ target: DECLINED_PAYMENT_ORDER, authorization: AUTHORIZATION_DECLINED_PAYMENT_RECOVERY, order: response });
  await f.recovery.authorize(AUTHORIZATION_DECLINED_PAYMENT_RECOVERY);
  assert.equal(await f.recovery.reconcile(), 'review_required_payment_or_inconsistent_evidence');
  assert.deepEqual(f.calls.map(c => [c.url, c.method]), [
    ['https://api.mercadopago.com/users/me', 'GET'],
    [`https://api.mercadopago.com/v1/orders/${DECLINED_PAYMENT_ORDER.id}`, 'GET'],
  ]);
  assert.ok(f.calls.every(c => c.method === 'GET'));
  assert.ok(!f.calls.some(c => /cancel|refund|search|payments/i.test(c.url)));
  const saved = f.events.find(e => e.event === 'response' && e.kind === 'orderGet')?.body as Record<string, unknown>;
  assert.equal(saved.status, 'rejected');
  assert.equal(saved.status_detail, 'cc_rejected_insufficient_amount');
  assert.equal(saved.total_paid_amount, '0.00');
  const tx = saved.transactions as Record<string, unknown>, payments = tx.payments as Record<string, unknown>[];
  assert.equal(payments[0].status_detail, 'cc_rejected_insufficient_amount');
  assert.equal(payments[0].amount, '7500.00');
  const evidence = JSON.stringify(f.events);
  for (const privateValue of [token, 'buyer@example.invalid', 'secret-id', 'www.mercadopago.com.ar/private']) {
    assert.ok(!evidence.includes(privateValue));
  }
});

test('balance-payment Order recovery is exact-ID GET-only with its creation reference', async () => {
  const f = fixture({ target: BALANCE_PAYMENT_ORDER, authorization: AUTHORIZATION_BALANCE_PAYMENT_RECOVERY,
    order: order({ total_paid_amount: undefined, transactions: undefined }, BALANCE_PAYMENT_ORDER) });
  await f.recovery.authorize(AUTHORIZATION_BALANCE_PAYMENT_RECOVERY);
  assert.equal(await f.recovery.reconcile(), 'review_required_incomplete_payment_evidence');
  assert.deepEqual(f.calls.map(c => [c.url, c.method]), [
    ['https://api.mercadopago.com/users/me', 'GET'],
    [`https://api.mercadopago.com/v1/orders/${BALANCE_PAYMENT_ORDER.id}`, 'GET'],
  ]);
  assert.ok(f.calls.every(c => c.method === 'GET'));
  const response = f.events.find(e => e.event === 'response' && e.kind === 'orderGet')?.body as Record<string, unknown>;
  assert.equal(response.id, BALANCE_PAYMENT_ORDER.id);
  assert.equal(response.external_reference, BALANCE_PAYMENT_ORDER.reference);
  assert.equal(response.user_id, PROBE_SCOPE.sellerId);
  assert.ok(!f.calls.some(c => /cancel|refund|search/i.test(c.url)));
});

test('A_NO_RETURN_URLS Order recovery is restricted to its exact identity and GET-only', async () => {
  const f = fixture({ target: NO_RETURN_URLS_ORDER, authorization: AUTHORIZATION_NO_RETURN_URLS_RECOVERY,
    order: order({ total_paid_amount: undefined, transactions: undefined }, NO_RETURN_URLS_ORDER) });
  await f.recovery.authorize(AUTHORIZATION_NO_RETURN_URLS_RECOVERY);
  assert.equal(await f.recovery.reconcile(), 'review_required_incomplete_payment_evidence');
  assert.deepEqual(f.calls.map(c => [c.url, c.method]), [
    ['https://api.mercadopago.com/users/me', 'GET'],
    [`https://api.mercadopago.com/v1/orders/${NO_RETURN_URLS_ORDER.id}`, 'GET'],
  ]);
  assert.ok(f.calls.every(c => c.method === 'GET'));
  const response = f.events.find(e => e.event === 'response' && e.kind === 'orderGet')?.body as Record<string, unknown>;
  assert.equal(response.id, NO_RETURN_URLS_ORDER.id);
  assert.equal(response.external_reference, NO_RETURN_URLS_ORDER.reference);
  assert.equal(response.user_id, PROBE_SCOPE.sellerId);
  assert.ok(!f.calls.some(c => /cancel|refund|search/i.test(c.url)));
});

test('paid/order error, credential change and transport failure never retry, cancel or write', async () => {
  const paid = fixture({ order: order({ status: 'processed', total_paid_amount: '7500.00',
    transactions: { payments: [{ status: 'processed' }], refunds: [], chargebacks: [] } }) });
  await paid.recovery.authorize(AUTHORIZATION_RECOVERY);
  assert.equal(await paid.recovery.reconcile(), 'review_required_payment_or_inconsistent_evidence');
  assert.ok(paid.calls.every(c => c.method === 'GET'));

  const changed = fixture(); await changed.recovery.authorize(AUTHORIZATION_RECOVERY);
  changed.changeAccess(access(2)); await assert.rejects(changed.recovery.reconcile());
  assert.equal(changed.calls.filter(c => c.url.includes('/v1/orders/')).length, 0);

  const failed = fixture({ failOrder: true }); await failed.recovery.authorize(AUTHORIZATION_RECOVERY);
  await assert.rejects(failed.recovery.reconcile()); await assert.rejects(failed.recovery.reconcile());
  assert.equal(failed.calls.filter(c => c.url.includes('/v1/orders/')).length, 1);
  assert.ok(failed.calls.every(c => c.method === 'GET'));
  assert.ok(!JSON.stringify(failed.events).includes(token));

  const notFound = fixture({ status: 404 }); await notFound.recovery.authorize(AUTHORIZATION_RECOVERY);
  await assert.rejects(notFound.recovery.reconcile()); await assert.rejects(notFound.recovery.reconcile());
  assert.equal(notFound.calls.filter(c => c.url.includes('/v1/orders/')).length, 1);
  assert.ok(!notFound.events.some(e => e.event === 'reconciliation'));
});
