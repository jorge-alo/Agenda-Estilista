import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { CredentialCipher } from '../features/mercadopago/oauth/credentialCipher';
import { buildLocalTestOrderPayload, orderPayloadHash } from '../features/pet/payments/orders.gateway';
import { AUTHORIZATION_A, AUTHORIZATION_TEST_PAYMENT, AUTHORIZATION_VISUAL, createOAuthOrderProbe,
  prepareConditionA } from './mp-oauth-order-probe.core';
import { sanitizeProbeJson } from './mp-oauth-order-probe.evidence';
import { readProbeAccess, selectOnlyDatabase, PROBE_SCOPE, type ProbeAccess } from './mp-oauth-order-probe.store';
import { probeEnvironmentAllowed } from './mp-oauth-order-probe';

const APP = '123456789', TOKEN = 'APP_USR-FIXTURE-SECRET-NOT-A-REAL-TOKEN';
const ID = 'ORDTST01M8S4ZKFKP2TJGC2R9H482YD8';
const sourcePayload = buildLocalTestOrderPayload({ operationId: PROBE_SCOPE.sourceOperation, amount: '7500.00',
  frontendOrigin: 'https://localhost:5173', slug: 'pelu2' });
const NOW = Date.parse('2026-12-02T12:00:00Z');
function access(): ProbeAccess {
  return { applicationId: APP, sourcePayload, revision: 1, expiresAt: new Date(NOW + 3600_000).toISOString(),
    authorization: () => `Bearer ${TOKEN}` };
}
function fixture(options: { identity?: Record<string, unknown>; createPatch?: Record<string, unknown>;
  reconcilePatch?: Record<string, unknown>; transportFailure?: string; rejectedStatus?: number;
  persistFailureEvent?: string; scenario?: 'A'|'A_NO_RETURN_URLS' } = {}) {
  const events: Record<string, unknown>[] = [], calls: { url: string; method: string; body?: string }[] = [];
  let sent: Record<string, unknown>, reads = 0;
  let current = access();
  const transport: typeof fetch = async (url, init) => {
    const path = String(url).replace('https://api.mercadopago.com', ''), method = init?.method ?? 'GET';
    calls.push({ url: String(url), method, body: init?.body as string | undefined });
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${TOKEN}`);
    assert.equal(init?.redirect, 'error'); assert.ok(init?.signal);
    if (options.transportFailure === path) throw new Error(`PRIVATE_EXCEPTION ${TOKEN}`);
    if (path === '/users/me') return Response.json(options.identity ?? { id: PROBE_SCOPE.sellerId, site_id: 'MLA', tags: ['test_user'],
      email: 'private-buyer@example.invalid', nickname: TOKEN });
    if (method === 'POST' && path === '/v1/orders') sent = JSON.parse(init?.body as string);
    const closed = path.endsWith('/cancel') || (method === 'GET' && calls.some(c => c.url.endsWith('/cancel')));
    const row = { id: ID, user_id: PROBE_SCOPE.sellerId, integration_data: { application_id: APP },
      external_reference: sent!.external_reference, type: 'online', processing_mode: 'manual', currency: 'ARS', total_amount: '7500.00',
      status: closed ? 'canceled' : 'created', status_detail: closed ? 'expired' : 'created', total_paid_amount: '0.00',
      transactions: { payments: [], refunds: [], chargebacks: [] }, checkout_url: 'https://www.mercadopago.com.ar/checkout/private-secret',
      payer: { email: 'private-buyer@example.invalid', identification: { number: '12345678' } },
      ...(method === 'POST' && path === '/v1/orders' ? options.createPatch : !closed ? options.reconcilePatch : {}) };
    return Response.json(row, { status: method === 'POST' && path === '/v1/orders' ? options.rejectedStatus ?? 201 : 200,
      headers: { 'x-request-id': '12345678-1234-1234-1234-123456789abc' } });
  };
  const probe = createOAuthOrderProbe({ transport, now: () => NOW, scenario: options.scenario,
    loadAccess: async () => { reads++; return current; }, persist: async event => {
      if (event.event === options.persistFailureEvent) throw new Error('FIXTURE_PERSISTENCE_FAILURE');
      events.push(structuredClone(event));
    } });
  return { probe, events, calls, transport, reads: () => reads, changeAccess: (next: ProbeAccess) => { current = next; } };
}

test('A_NO_RETURN_URLS removes only the three callbacks and preserves retries plus every other canonical field', async () => {
  const f = fixture({ scenario: 'A_NO_RETURN_URLS' });
  await f.probe.authorize(AUTHORIZATION_A);
  await f.probe.create();
  const create = f.calls.find(c => c.method === 'POST' && c.url.endsWith('/v1/orders'))!;
  type Payload = Record<string, unknown> & { external_reference: string; config: Record<string, unknown> & {
    online: Record<string, unknown>; payment_method: unknown } };
  const sent = JSON.parse(create.body!) as Payload;
  const expected = JSON.parse(prepareConditionA(sourcePayload, sent.external_reference)) as Payload;
  delete expected.config.online.success_url;
  delete expected.config.online.failure_url;
  delete expected.config.online.pending_url;
  assert.deepEqual(sent, expected);
  assert.deepEqual(sent.config.online, { retries: { allowed: false } });
  assert.deepEqual(sent.config.payment_method, { max_installments: 1, not_allowed_types: ['ticket'] });
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
  assert.ok(f.events.every(event => event.condition === 'A_NO_RETURN_URLS'));
});

test('OAuth A: explicit execution consent, remote test-seller verification precedes exactly one create; complete sanitized bodies and unpaid closure', async () => {
  const f = fixture();
  await assert.rejects(f.probe.create());
  await assert.rejects(f.probe.authorize('')); assert.equal(f.reads(), 0); assert.equal(f.calls.length, 0);
  await f.probe.authorize(AUTHORIZATION_A);
  assert.deepEqual(f.calls.map(c => c.url), ['https://api.mercadopago.com/users/me']);
  assert.deepEqual(await f.probe.create(), { visualAllowed: true, financialEvidence: 'complete_unpaid' });
  assert.match(await f.probe.authorizeVisualInspection(AUTHORIZATION_VISUAL), /^https:\/\/www\.mercadopago\.com\.ar\//);
  await assert.rejects(f.probe.authorizeVisualInspection(AUTHORIZATION_VISUAL));
  await assert.rejects(f.probe.authorizeVisualInspection(AUTHORIZATION_VISUAL));
  await assert.rejects(f.probe.create()); await assert.rejects(f.probe.authorize(AUTHORIZATION_A));
  const sent = JSON.parse(f.calls[1].body!);
  assert.equal(Object.prototype.hasOwnProperty.call(sent, 'payer'), false);
  assert.notEqual(sent.external_reference, PROBE_SCOPE.sourceOperation);
  assert.equal(sent.config.online.success_url, `https://localhost:5173/pelu2?pet_operation=${sent.external_reference}`);
  assert.equal(sent.items[0].title, 'Seña de reserva PET');
  await f.probe.reconcileAndClose(); await assert.rejects(f.probe.reconcileAndClose());
  assert.deepEqual(f.probe.state().counts, { identity: 1, create: 1, reconcile: 1, paymentReconcile: 0, cancel: 1, closure: 1 });
  assert.equal(f.probe.state().stage, 'done'); assert.equal(f.reads(), 6);
  assert.ok(f.events.some(e => e.event === 'closed_unpaid_verified'));
  assert.ok(f.events.some(e => e.event === 'visual_inspection_authorized' && e.visualOnly === true));
  const request = f.events.find(e => e.event === 'request' && e.kind === 'create')!;
  assert.deepEqual(Object.keys(request.body as object), Object.keys(sent));
  const response = f.events.find(e => e.event === 'response' && e.kind === 'create')!;
  assert.equal(response.httpStatus, 201);
  assert.deepEqual((response.body as Record<string, unknown>).payer, { email: '[REDACTED]', identification: { number: '[REDACTED]' } });
  const printed = JSON.stringify(f.events);
  for (const secret of [TOKEN, 'private-buyer@example.invalid', '12345678"', 'private-secret']) assert.ok(!printed.includes(secret));
  assert.ok(f.calls.every(c => !/oauth\/token|payments|search|refresh/.test(c.url)));
});

for (const [name, identity] of Object.entries({ foreign: { id: '999', site_id: 'MLA', tags: ['test_user'] },
  real: { id: PROBE_SCOPE.sellerId, site_id: 'MLA', tags: [] },
  foreignSite: { id: PROBE_SCOPE.sellerId, site_id: 'MLB', tags: ['test_user'] },
  malformed: { id: PROBE_SCOPE.sellerId, site_id: 'MLA', tags: 'test_user' } })) {
  test(`OAuth A refuses identity ${name} before any creation`, async () => {
    const f = fixture({ identity }); await assert.rejects(f.probe.authorize(AUTHORIZATION_A), /PROBE_STOPPED_NO_RETRY/);
    await assert.rejects(f.probe.create()); assert.equal(f.calls.length, 1); assert.equal(f.probe.state().counts.create, 0);
  });
}

for (const [field, createPatch] of Object.entries({ seller: { user_id: '999' }, application: { integration_data: { application_id: '999' } },
  reference: { external_reference: 'foreign' }, amount: { total_amount: '1.00' }, liveMode: { live_mode: 'false' } })) {
  test(`OAuth A rejects wrong creation ${field} without exposing checkout or permitting another POST`, async () => {
    const f = fixture({ createPatch }); await f.probe.authorize(AUTHORIZATION_A);
    await assert.rejects(f.probe.create()); await assert.rejects(f.probe.create()); assert.equal(f.calls.length, 2);
    assert.ok(f.events.some(e => e.kind === 'create' && e.event === 'response'));
  });
}

test('incomplete reconciliation evidence becomes manual review, not an opaque stop or cancellation', async () => {
  const f = fixture({ createPatch: { total_paid_amount: undefined, transactions: undefined },
    reconcilePatch: { total_paid_amount: undefined, transactions: undefined } });
  await f.probe.authorize(AUTHORIZATION_A);
  const created = await f.probe.create();
  assert.deepEqual(created, { visualAllowed: true, financialEvidence: 'incomplete' });
  assert.ok(!Object.prototype.hasOwnProperty.call(created, 'checkoutUrl'));
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
  assert.ok(f.events.some(e => e.event === 'checkout_visual_candidate' && e.financialEvidence === 'incomplete'
    && e.financialEvidenceComplete === false));
  assert.ok(!f.events.some(e => e.event === 'closed_unpaid_verified'));
  const checkout = await f.probe.authorizeVisualInspection(AUTHORIZATION_VISUAL);
  assert.match(checkout, /^https:\/\/www\.mercadopago\.com\.ar\//);
  assert.ok(!JSON.stringify(f.events).includes(checkout));
  await f.probe.reconcileAndClose();
  assert.equal(f.probe.state().stage, 'done');
  assert.equal(f.probe.state().counts.cancel, 0);
  assert.ok(!f.events.some(e => e.event === 'closed_unpaid_verified'));
  assert.ok(f.events.some(e => e.event === 'review_required' && e.reason === 'incomplete_payment_evidence'
    && e.paymentEvidenceComplete === false));
  assert.ok(!f.events.some(e => e.event === 'stopped'));
});

test('one explicitly authorized test payment is reconciled by one GET and captures sanitized approval only', async () => {
  const f = fixture({ createPatch: { total_paid_amount: undefined, transactions: undefined }, reconcilePatch: {
    status: 'processed', status_detail: 'accredited', total_paid_amount: '7500.00',
    transactions: { payments: [{ status: 'processed', status_detail: 'accredited', paid_amount: '7500.00',
      payer: { email: 'private-buyer@example.invalid' }, card: { number: '4111111111111111' } }], refunds: [], chargebacks: [] },
  } });
  await f.probe.authorize(AUTHORIZATION_A);
  assert.deepEqual(await f.probe.create(), { visualAllowed: true, financialEvidence: 'incomplete' });
  await assert.rejects(f.probe.authorizeTestPayment('wrong authorization'));
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
  assert.match(await f.probe.authorizeTestPayment(AUTHORIZATION_TEST_PAYMENT), /^https:\/\/www\.mercadopago\.com\.ar\//);
  await assert.rejects(f.probe.authorizeTestPayment(AUTHORIZATION_TEST_PAYMENT));
  assert.equal(await f.probe.reconcileApprovedTestPayment(), 'approved_test_payment_verified');
  await assert.rejects(f.probe.reconcileApprovedTestPayment());
  assert.equal(f.probe.state().stage, 'done');
  assert.deepEqual(f.probe.state().counts, { identity: 1, create: 1, reconcile: 0, paymentReconcile: 1, cancel: 0, closure: 0 });
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
  assert.equal(f.calls.filter(c => c.method === 'GET' && c.url.includes('/v1/orders/')).length, 1);
  assert.ok(f.calls.every(c => !/cancel|refund|payments\/search/i.test(c.url)));
  assert.ok(f.events.some(e => e.event === 'approved_test_payment_verified' && e.orderStatus === 'processed'
    && e.orderStatusDetail === 'accredited' && e.paymentCount === 1 && e.totalPaidAmount === '7500.00'));
  const evidence = JSON.stringify(f.events);
  for (const secret of [TOKEN, 'private-buyer@example.invalid', '4111111111111111', 'private-secret']) assert.ok(!evidence.includes(secret));
});

test('test-payment reconciliation does not claim approval or cancel when GET remains incomplete/non-approved', async () => {
  const f = fixture({ createPatch: { total_paid_amount: undefined, transactions: undefined },
    reconcilePatch: { total_paid_amount: undefined, transactions: undefined } });
  await f.probe.authorize(AUTHORIZATION_A); await f.probe.create();
  await f.probe.authorizeTestPayment(AUTHORIZATION_TEST_PAYMENT);
  assert.equal(await f.probe.reconcileApprovedTestPayment(), 'review_required_payment_not_verified');
  assert.ok(f.events.some(e => e.event === 'review_required_payment_not_verified' && e.paymentEvidenceComplete === false));
  assert.ok(!f.events.some(e => e.event === 'approved_test_payment_verified' || e.event === 'closed_unpaid_verified'));
  assert.equal(f.probe.state().counts.cancel, 0);
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
});

test('paymentEvidenceComplete requires a present, valid total_paid_amount even when all transaction arrays exist', async () => {
  const transactions = { payments: [{ status: 'processed', status_detail: 'accredited', paid_amount: '7500.00' }],
    refunds: [], chargebacks: [] };
  for (const total_paid_amount of [undefined, 'not-an-amount', 7500]) {
    const f = fixture({ createPatch: { total_paid_amount: undefined, transactions: undefined },
      reconcilePatch: { status: 'processed', total_paid_amount, transactions } });
    await f.probe.authorize(AUTHORIZATION_A); await f.probe.create();
    await f.probe.authorizeTestPayment(AUTHORIZATION_TEST_PAYMENT);
    assert.equal(await f.probe.reconcileApprovedTestPayment(), 'review_required_payment_not_verified');
    const result = f.events.find(e => e.event === 'review_required_payment_not_verified');
    assert.equal(result?.paymentEvidenceComplete, false);
    assert.equal(result?.totalPaidAmount, '[REDACTED]');
    assert.ok(!f.events.some(e => e.event === 'approved_test_payment_verified'));
  }
});

test('test-payment approval requires exactly one accredited payment for the full amount and no refunds/chargebacks', async () => {
  const valid = { status: 'processed', total_paid_amount: '7500.00',
    transactions: { payments: [{ status: 'processed', status_detail: 'accredited', amount: '7500.00' }], refunds: [], chargebacks: [] } };
  const invalidResponses = [
    { ...valid, transactions: { ...valid.transactions, payments: [valid.transactions.payments[0], valid.transactions.payments[0]] } },
    { ...valid, transactions: { ...valid.transactions, payments: [{ ...valid.transactions.payments[0], amount: '7000.00' }] } },
    { ...valid, transactions: { ...valid.transactions, refunds: [{ status: 'processed', amount: '100.00' }] } },
    { ...valid, transactions: { ...valid.transactions, chargebacks: [{ status: 'processed', amount: '7500.00' }] } },
    { ...valid, transactions: { ...valid.transactions, payments: [{ ...valid.transactions.payments[0], status_detail: 'pending' }] } },
  ];
  for (const reconcilePatch of invalidResponses) {
    const f = fixture({ createPatch: { total_paid_amount: undefined, transactions: undefined }, reconcilePatch });
    await f.probe.authorize(AUTHORIZATION_A); await f.probe.create();
    await f.probe.authorizeTestPayment(AUTHORIZATION_TEST_PAYMENT);
    assert.equal(await f.probe.reconcileApprovedTestPayment(), 'review_required_payment_not_verified');
    assert.ok(!f.events.some(e => e.event === 'approved_test_payment_verified'));
    assert.equal(f.probe.state().counts.cancel, 0);
    assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
  }
});

test('sanitized stop diagnostic identifies reconciliation phase and allowlisted identity failure', async () => {
  const f = fixture({ createPatch: { total_paid_amount: undefined, transactions: undefined },
    reconcilePatch: { user_id: '999' } });
  await f.probe.authorize(AUTHORIZATION_A); await f.probe.create();
  await f.probe.authorizeTestPayment(AUTHORIZATION_TEST_PAYMENT);
  await assert.rejects(f.probe.reconcileApprovedTestPayment(), /PROBE_STOPPED_NO_RETRY/);
  const stopped = f.events.find(e => e.event === 'stopped');
  assert.equal(stopped?.phase, 'approved_payment_identity_validation');
  assert.equal(stopped?.failureCode, 'PROBE_ORDER_IDENTITY_REJECTED');
  assert.ok(!JSON.stringify(f.events).includes(TOKEN));
});

test('visual inspection requires its separate explicit authorization and discloses the checkout URL once', async () => {
  const f = fixture(); await f.probe.authorize(AUTHORIZATION_A); await f.probe.create();
  await assert.rejects(f.probe.authorizeVisualInspection('AUTORIZO INSPECCION VISUAL CHECKOUT A WRONG NO PAGAR'));
  assert.equal(f.probe.state().stage, 'created');
  assert.equal(f.probe.state().visualAuthorizationAttempted, true);
  assert.equal(f.events.filter(e => e.event === 'visual_inspection_authorized').length, 0);
  assert.equal(f.events.filter(e => e.event === 'request' && e.kind === 'create').length, 1);
  await f.probe.reconcileAndClose();
  assert.equal(f.probe.state().stage, 'done');
});

test('checkout URL is withheld if visual authorization evidence cannot be persisted', async () => {
  const f = fixture({ persistFailureEvent: 'visual_inspection_authorized' });
  await f.probe.authorize(AUTHORIZATION_A); await f.probe.create();
  await assert.rejects(f.probe.authorizeVisualInspection(AUTHORIZATION_VISUAL), /PROBE_STOPPED_NO_RETRY/);
  assert.equal(f.probe.state().stage, 'stopped');
  assert.equal(f.calls.length, 2);
  assert.ok(!f.events.some(e => e.event === 'visual_inspection_authorized'));
  assert.ok(!JSON.stringify(f.events).includes('https://www.mercadopago.com.ar/checkout/private-secret'));
});

for (const [name, createPatch, reason] of [
  ['payment activity', { total_paid_amount: '7500.00', transactions: { payments: [{}], refunds: [], chargebacks: [] } }, 'positive_payment_evidence'],
  ['transaction activity without paid total', { total_paid_amount: '0.00', transactions: { payments: [], refunds: [{}], chargebacks: [] } }, 'financial_activity_present'],
  ['malformed financial fields', { total_paid_amount: 'not-an-amount', transactions: { payments: [], refunds: [], chargebacks: [] } }, 'inconsistent_financial_evidence'],
  ['unclassified transaction data', { total_paid_amount: '0.00', transactions: { payments: [], refunds: [], chargebacks: [], pending: [] } }, 'inconsistent_financial_evidence'],
  ['wrong transaction shape', { total_paid_amount: undefined, transactions: 'unknown' }, 'inconsistent_financial_evidence'],
  ['non-created state', { status: 'processed' }, 'order_not_created'],
  ['untrusted checkout origin', { checkout_url: 'https://evil.invalid/private' }, 'checkout_origin_not_allowed'],
] as const) {
  test(`visual inspection is denied for ${name} without relaxing financial evidence`, async () => {
    const f = fixture({ createPatch }); await f.probe.authorize(AUTHORIZATION_A);
    const result = await f.probe.create();
    const financialEvidence = name === 'payment activity' ? 'positive_payment_evidence'
      : name === 'transaction activity without paid total' ? 'financial_activity'
        : name === 'wrong transaction shape' || name === 'malformed financial fields' || name === 'unclassified transaction data'
          ? 'inconsistent' : 'complete_unpaid';
    assert.deepEqual(result, { visualAllowed: false, financialEvidence, reason });
    await assert.rejects(f.probe.authorizeVisualInspection(AUTHORIZATION_VISUAL));
    assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
    assert.equal(f.events.filter(e => e.event === 'visual_inspection_authorized').length, 0);
    assert.ok(!f.events.some(e => e.event === 'closed_unpaid_verified'));
  });
}

test('ambiguous or rejected POST never retried; concurrent clicks consume one permit', async () => {
  for (const options of [{ transportFailure: '/v1/orders' }, { rejectedStatus: 400 }, {}]) {
    const f = fixture(options); await f.probe.authorize(AUTHORIZATION_A);
    const outcomes = await Promise.allSettled([f.probe.create(), f.probe.create()]);
    assert.ok(outcomes.some(r => r.status === 'rejected'));
    assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
  }
});

test('credential changes fail closed before POST; unavailable/expired local authorization does not contact MP', async () => {
  const f = fixture(); await f.probe.authorize(AUTHORIZATION_A); f.changeAccess({ ...access(), revision: 2 });
  await assert.rejects(f.probe.create()); assert.equal(f.calls.length, 1);
  const expired = fixture(); expired.changeAccess({ ...access(), expiresAt: new Date(NOW - 1).toISOString() });
  await assert.rejects(expired.probe.authorize(AUTHORIZATION_A)); assert.equal(expired.calls.length, 0);
});

test('payment/processing evidence is not canceled/refunded or mistaken for closed unpaid', async () => {
  const f = fixture({ reconcilePatch: { status: 'processed', total_paid_amount: '7500.00',
    transactions: { payments: [{ status: 'processed', status_detail: 'accredited', amount: '7500.00' }], refunds: [], chargebacks: [] } } });
  await f.probe.authorize(AUTHORIZATION_A); await f.probe.create(); await f.probe.reconcileAndClose();
  assert.equal(f.calls.length, 3); assert.ok(f.events.some(e => e.event === 'review_required'));
  assert.ok(!f.events.some(e => e.event === 'closed_unpaid_verified'));
});

test('sanitization preserves arrays/structure, redacts arbitrary strings, numeric PII, sensitive URLs and malicious field names', () => {
  const input = { ...JSON.parse(sourcePayload), payer: { email: 'a@example.invalid', phone: 123456789 },
    [TOKEN]: TOKEN, errors: [{ message: `Bearer ${TOKEN}`, path: '/payer/email' }],
    transactions: { payments: [{ amount: '7500.00', status: 'processed', card: { number: 4111111111111111 } }], refunds: [], chargebacks: [] } };
  const result = sanitizeProbeJson(input) as Record<string, unknown>, printed = JSON.stringify(result);
  for (const secret of [TOKEN, 'a@example.invalid', '123456789', '4111111111111111', 'https://localhost']) assert.ok(!printed.includes(secret));
  assert.deepEqual(result.transactions, { payments: [{ amount: '7500.00', status: 'processed', card: { number: '[REDACTED]' } }], refunds: [], chargebacks: [] });
  assert.equal(input.payer.email, 'a@example.invalid');
});

test('historical payload is immutable input; only canonical A is admitted, never payer or a new financial shape', () => {
  const ref = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  assert.equal(JSON.parse(prepareConditionA(sourcePayload, ref)).external_reference, ref);
  for (const patch of [{ payer: { email: 'test@example.invalid' } }, { total_amount: '1.00' }, { type: 'offline' }]) {
    assert.throws(() => prepareConditionA(JSON.stringify({ ...JSON.parse(sourcePayload), ...patch }), ref));
  }
});

test('evidence persistence failure denies network rather than sending without a durable request record', async () => {
  let calls = 0;
  const probe = createOAuthOrderProbe({ now: () => NOW, loadAccess: async () => access(),
    persist: async () => { throw new Error(TOKEN); }, transport: async () => { calls++; throw new Error(); } });
  await assert.rejects(probe.authorize(AUTHORIZATION_A), /PROBE_STOPPED_NO_RETRY/); assert.equal(calls, 0);
});

test('identity HTTP error, invalid JSON and response body limit stop before creation, retaining only safe headers', async () => {
  for (const response of [Response.json({ id: PROBE_SCOPE.sellerId, site_id: 'MLA', tags: ['test_user'] }, { status: 401 }),
    new Response(`not-json ${TOKEN}`), new Response('x'.repeat(65537))]) {
    let calls = 0; const events: Record<string, unknown>[] = [];
    const probe = createOAuthOrderProbe({ now: () => NOW, loadAccess: async () => access(),
      transport: async () => { calls++; return response; }, persist: async e => { events.push(e); } });
    await assert.rejects(probe.authorize(AUTHORIZATION_A)); await assert.rejects(probe.create());
    assert.equal(calls, 1); assert.ok(!JSON.stringify(events).includes(TOKEN));
    assert.ok(events.some(e => e.event === 'headers'));
  }
});

test('failure during final closure verification never declares the Order closed and never repeats cancellation', async () => {
  const f = fixture(), events: Record<string, unknown>[] = []; let gets = 0;
  const probe = createOAuthOrderProbe({ now: () => NOW, loadAccess: async () => access(), persist: async e => { events.push(e); },
    transport: async (url, init) => {
      if (String(url).includes('/v1/orders/') && init?.method === 'GET' && ++gets === 2) return Response.json({}, { status: 503 });
      return f.transport(url, init);
    } });
  await probe.authorize(AUTHORIZATION_A); await probe.create(); await assert.rejects(probe.reconcileAndClose());
  await assert.rejects(probe.reconcileAndClose()); assert.equal(probe.state().counts.cancel, 1);
  assert.ok(!events.some(e => e.event === 'closed_unpaid_verified'));
});

test('missing durable create request evidence blocks POST; local stop cannot be undone by an in-flight credential read', async () => {
  const f = fixture();
  const probe = createOAuthOrderProbe({ now: () => NOW, loadAccess: async () => access(), transport: f.transport,
    persist: async e => { if (e.event === 'request' && e.kind === 'create') throw new Error('disk full'); } });
  await probe.authorize(AUTHORIZATION_A); await assert.rejects(probe.create()); assert.equal(f.calls.length, 1);
  let release!: (value: ProbeAccess) => void, calls = 0;
  const pending = new Promise<ProbeAccess>(resolve => { release = resolve; });
  const stopped = createOAuthOrderProbe({ now: () => NOW, loadAccess: () => pending, persist: async () => {},
    transport: async () => { calls++; throw new Error(); } });
  const authorized = stopped.authorize(AUTHORIZATION_A); stopped.stop(); release(access());
  await assert.rejects(authorized); assert.equal(calls, 0);
});

test('local scope rejects remote DB, production process or any gate ON before pool/network setup', () => {
  const env = { NODE_ENV: 'development', DB_HOST: '127.0.0.1', DB_PORT: '3307', DB_NAME: 'agenda_db', DB_USER: 'fixture', DB_PASSWORD: 'fixture',
    MP_DEPOSITS_LOCAL_SANDBOX: 'true', MP_DEPOSITS_CLIENT_ID: APP, MP_DEPOSITS_ENVIRONMENT: 'production' };
  assert.equal(probeEnvironmentAllowed(env), true);
  for (const patch of [{ DB_HOST: 'remote.invalid' }, { NODE_ENV: 'production' }, { DB_PORT: '3306' },
    { PET_FINANCIAL_LOCAL_EXECUTION_ENABLED: 'true' }, { PET_FINANCIAL_LOCAL_QUERY_ENABLED: 'true' },
    { PET_FINANCIAL_RECONCILIATION_ENABLED: 'true' }, { PET_FINANCIAL_PILOT_CREATION_ENABLED: 'true' }]) {
    assert.equal(probeEnvironmentAllowed({ ...env, ...patch }), false);
  }
});

test('existing OAuth store + real cipher over fixture DB: SELECT-only scoped read, no refresh or credential mutations, admin and impact rejection', async () => {
  for (const unavailable of ['none','admin','impact','source','key','hash'] as const) {
    const cipher = new CredentialCipher('v1', new Map([['v1', randomBytes(32)]]));
    const ciphertext = cipher.encrypt(JSON.stringify({ accessToken: TOKEN, refreshToken: 'PRIVATE_REFRESH' }), `grant:${APP}:production:${PROBE_SCOPE.sellerId}`);
    const queries: string[] = [];
    const connection = { beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {},
      query: async (sql: string, values?: unknown[]) => {
        queries.push(sql);
        assert.match(sql, /^\s*SELECT\b/); assert.doesNotMatch(sql, /FOR UPDATE|INSERT|UPDATE mp_|DELETE/i);
        if (sql.includes('source_payload')) {
          assert.deepEqual(values, [920,14576,APP,'3879746772',PROBE_SCOPE.sourceOperation,PROBE_SCOPE.sourceOrder]);
          return [unavailable === 'source' ? [] : [{ connected_by: 42, credential_revision: 1, scopes: 'read write offline_access',
            order_payload_hash: unavailable === 'hash' ? Buffer.alloc(32) : orderPayloadHash(sourcePayload), source_payload: sourcePayload }], []];
        }
        if (sql.includes('FROM locales')) return [[{ id: 14576, legacy_configured: 0 }], []];
        if (sql.includes('FROM usuarios')) { assert.deepEqual(values, [42, 14576]); return [unavailable === 'admin' ? [] : [{ id: 42 }], []]; }
        if (sql.includes('credentials_ciphertext')) {
          assert.match(sql, /credential_state='ready'/); assert.match(sql, /NOT EXISTS/); assert.match(sql, /expires_at>/);
          assert.deepEqual(values, [14576, APP, 'production', 300]);
          return [unavailable === 'impact' ? [] : [{ credentials_ciphertext: unavailable === 'key' ? 'invalid-envelope' : ciphertext,
            seller_id: PROBE_SCOPE.sellerId, credential_revision: 1, expires_at: new Date(NOW+3600_000).toISOString() }], []];
        }
        throw new Error('UNEXPECTED_FIXTURE_QUERY');
      } } as unknown as PoolConnection;
    const db = { getConnection: async () => connection } as Pick<Pool, 'getConnection'>;
    if (unavailable === 'none') {
      const resolved = await readProbeAccess(db, cipher, APP);
      assert.equal(resolved.authorization(), `Bearer ${TOKEN}`);
      assert.ok(!JSON.stringify(resolved).includes(TOKEN)); assert.ok(!JSON.stringify(resolved).includes('PRIVATE_REFRESH'));
      assert.ok(queries.every(q => /^\s*SELECT\b/.test(q)));
    } else await assert.rejects(readProbeAccess(db, cipher, APP));
    const readonly = await selectOnlyDatabase(db).getConnection();
    assert.throws(() => readonly.query('UPDATE mp_oauth_accounts SET credential_revision=2'));
    assert.throws(() => readonly.query('SELECT 1; DELETE FROM mp_oauth_accounts'));
  }
});
