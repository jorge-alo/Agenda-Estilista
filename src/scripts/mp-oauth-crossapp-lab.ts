/**
 * Isolated cross-application OAuth lab. No dotenv, DB, store, Express or product state.
 * Importing this module performs no I/O. The CLI is opt-in through require.main.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { createLocalOAuthCallbackRelay } from '../features/mercadopago/oauth/oauth.local-relay';
import { createMpOAuthProvider, type MpOAuthProvider } from '../features/mercadopago/oauth/oauth.provider';
import { isLocalSandboxCallback, isLoopbackHostname, MP_OAUTH_CALLBACK_PATH } from '../features/mercadopago/oauth/oauth.redirect';
import { validMpId } from '../features/mercadopago/oauth/oauth.types';
import { sanitizeProbeJson } from './mp-oauth-order-probe.evidence';

const API = 'https://api.mercadopago.com';
const AUTH_URL = 'https://auth.mercadopago.com.ar/authorization';
const MAX_BODY = 65536;
const SESSION_MS = 20 * 60_000;
const LAST_ORDER_CLOSED_STATUSES = new Set(['canceled', 'expired']);
const FAILURE_CODES = new Set([
  'LAB_OAUTH_AUTHORIZATION_REQUIRED', 'LAB_OAUTH_NOT_AVAILABLE', 'LAB_OAUTH_STATE_MISMATCH',
  'LAB_OAUTH_CODE_INVALID', 'LAB_SELLER_MISMATCH', 'LAB_OAUTH_EXCHANGE_REJECTED',
  'LAB_LAST_ORDER_NOT_AVAILABLE', 'LAB_LAST_ORDER_AUTHORIZATION_REQUIRED', 'LAB_LAST_ORDER_NOT_TERMINAL',
  'LAB_LAST_ORDER_GET_FAILED', 'LAB_LAST_ORDER_IDENTITY_REJECTED',
  'LAB_ORDER_AUTHORIZATION_REQUIRED', 'LAB_ORDER_NOT_AVAILABLE',
  'LAB_ORDER_CREATE_REJECTED', 'LAB_ORDER_NOT_CREATED', 'LAB_ORDER_IDENTITY_REJECTED',
  'LAB_CHECKOUT_URL_REJECTED', 'LAB_CHECKOUT_AUTHORIZATION_REQUIRED', 'LAB_CHECKOUT_NOT_AVAILABLE',
  'LAB_RECONCILE_AUTHORIZATION_REQUIRED', 'LAB_RECONCILE_NOT_AVAILABLE', 'LAB_ORDER_GET_FAILED',
  'LAB_BODY_UNAVAILABLE', 'LAB_BODY_LIMIT', 'LAB_RESPONSE_NOT_JSON', 'LAB_SESSION_UNAVAILABLE',
  'LAB_EVIDENCE_PERSISTENCE_FAILED', 'LAB_BUDGET_EXHAUSTED', 'LAB_RELAY_UNAVAILABLE',
]);

export const CROSS_APP_ID = '5432318588354895';
export const CROSS_APP_SELLER = '2985295435';
export const CROSS_APP_LAST_ORDER_ID = 'ORDTST01M8Z4K8FXTW88FZF5XF8TK22X';
export const CROSS_APP_LAST_ORDER_REFERENCE = 'ec4a85a3-0961-40c6-a234-e6a62eda997f';
export const LAB_AUTHORIZATION_OAUTH = 'AUTORIZO OAUTH CROSS-APP 5432318588354895 VENDEDOR 2985295435';
export const LAB_AUTHORIZATION_LAST_ORDER = 'AUTORIZO GET DE TERMINALIDAD DE LA ORDER ANTERIOR';
export const LAB_AUTHORIZATION_ORDER = 'AUTORIZO CREAR UNA ORDER CROSS-APP CON DATOS DE PRUEBA';
export const LAB_AUTHORIZATION_CHECKOUT = 'AUTORIZO UNA EXPOSICION DE CHECKOUT CROSS-APP';
export const LAB_AUTHORIZATION_RECONCILE = 'AUTORIZO UN GET DE CONCILIACION CROSS-APP';

type JsonObject = Record<string, unknown>;
type LabStage = 'setup' | 'oauth_authorized' | 'exchanging' | 'ready' | 'verifying_last_order'
  | 'last_order_verified' | 'creating' | 'order_created' | 'checkout_exposed' | 'reconciling' | 'done' | 'stopped';
export type LabOutcome = 'approved_test_payment_verified' | 'failed_test_payment_verified'
  | 'review_required_payment_not_verified';

export interface CrossAppLabConfig {
  applicationId: string;
  clientSecret: string;
  redirectUri: string;
  sellerId: string;
  frontendOrigin: string;
  relayPort: number;
  callbackPort: number;
  lastOrderId: string;
  lastOrderReference: string;
  evidenceDirectory?: string;
}
export interface LabPhrases { oauth: string; lastOrder: string; order: string; checkout: string; reconcile: string }
export interface LastOrderTerminalEvidence { orderId: string; terminal: boolean; orderStatus: string }
export interface LabEvidenceSink { (event: JsonObject): Promise<void> }

function secretValid(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 4096 && !/[\s\x00-\x1f\x7f]/.test(value);
}
function validPort(value: number): boolean { return Number.isInteger(value) && value >= 1 && value <= 65535; }
function loopbackOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && isLoopbackHostname(url.hostname)
      && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/' && url.origin === value;
  } catch { return false; }
}
function isOrderId(value: unknown): value is string { return typeof value === 'string' && /^ORD(?:TST)?[0-9A-Z]{26}$/.test(value); }
function isReference(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}
function object(value: unknown, code = 'LAB_ORDER_IDENTITY_REJECTED'): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(code);
  return value as JsonObject;
}
function safeFailureCode(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  return FAILURE_CODES.has(code) ? code : 'LAB_UNCLASSIFIED_FAILURE';
}

/** Pure environment contract. No file reads, no secrets printed and no production process. */
export function resolveCrossAppLabConfig(env: Readonly<Record<string, string | undefined>>): CrossAppLabConfig {
  const applicationId = env.MP_CROSSAPP_CLIENT_ID ?? env.MP_DEPOSITS_CLIENT_ID;
  const clientSecret = env.MP_CROSSAPP_CLIENT_SECRET ?? env.MP_DEPOSITS_CLIENT_SECRET;
  const redirectUri = env.MP_CROSSAPP_REDIRECT_URI ?? env.MP_DEPOSITS_REDIRECT_URI;
  const sellerId = env.MP_CROSSAPP_SELLER_ID ?? CROSS_APP_SELLER;
  const frontendOrigin = env.MP_CROSSAPP_FRONTEND_ORIGIN ?? 'http://localhost:5173';
  const relayPort = Number(env.MP_CROSSAPP_RELAY_PORT ?? '3001');
  const callbackPort = Number(env.MP_CROSSAPP_CALLBACK_PORT ?? '3002');
  const lastOrderId = env.MP_CROSSAPP_LAST_ORDER_ID;
  if (env.NODE_ENV === 'production' || applicationId !== CROSS_APP_ID || !validMpId(applicationId)
    || !secretValid(clientSecret) || sellerId !== CROSS_APP_SELLER || !validMpId(sellerId)
    || !isLocalSandboxCallback(redirectUri) || !loopbackOrigin(frontendOrigin)
    || !validPort(relayPort) || !validPort(callbackPort) || relayPort === callbackPort
    || lastOrderId !== CROSS_APP_LAST_ORDER_ID || !isOrderId(lastOrderId)) throw new Error('LAB_CONFIGURATION_UNAVAILABLE');
  return { applicationId, clientSecret, redirectUri, sellerId, frontendOrigin, relayPort, callbackPort, lastOrderId,
    lastOrderReference: CROSS_APP_LAST_ORDER_REFERENCE, evidenceDirectory: env.MP_CROSSAPP_EVIDENCE_DIR };
}

/** State is the relay's 43-character base64url contract; PKCE is S256. */
export function createPkce(): { verifier: string; challenge: string; state: string } {
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  return { verifier, state, challenge: createHash('sha256').update(verifier, 'ascii').digest('base64url') };
}

export function buildAuthorizationUrl(config: Pick<CrossAppLabConfig, 'applicationId' | 'redirectUri'>,
  state: string, challenge: string): string {
  const url = new URL(AUTH_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.applicationId);
  url.searchParams.set('platform_id', 'mp');
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

/** Exact payload from the successful direct control, with only the operation reference substituted. */
export function buildCrossAppOrderPayload(reference: string): string {
  if (!isReference(reference)) throw new Error('LAB_ORDER_IDENTITY_REJECTED');
  const back = `https://localhost:5173/pet-test-token-control?operation=${encodeURIComponent(reference)}`;
  return JSON.stringify({
    type: 'online', processing_mode: 'manual', capture_mode: 'automatic', currency: 'ARS', total_amount: '7500.00',
    external_reference: reference, expiration_time: 'PT15M',
    items: [{ title: 'Control técnico PET sin datos personales', quantity: 1, unit_price: '7500.00' }],
    config: {
      online: { success_url: back, failure_url: back, pending_url: back, retries: { allowed: false } },
      payment_method: { max_installments: 1, not_allowed_types: ['ticket'] },
    },
  });
}

export function parseLabCallbackQuery(raw: string | undefined, expectedState: string): { code?: string; error?: string } {
  if (!raw || raw.length > 8192 || !raw.startsWith('/') || raw.startsWith('//')) throw new Error('LAB_OAUTH_CODE_INVALID');
  const url = new URL(raw, 'http://127.0.0.1');
  if (url.pathname !== MP_OAUTH_CALLBACK_PATH || url.hash) throw new Error('LAB_OAUTH_CODE_INVALID');
  for (const key of url.searchParams.keys()) {
    if (!['code', 'state', 'error', 'error_description'].includes(key) || url.searchParams.getAll(key).length !== 1) {
      throw new Error('LAB_OAUTH_CODE_INVALID');
    }
  }
  if (url.searchParams.get('state') !== expectedState) throw new Error('LAB_OAUTH_STATE_MISMATCH');
  const code = url.searchParams.get('code'), error = url.searchParams.get('error');
  if ((code === null) === (error === null)) throw new Error('LAB_OAUTH_CODE_INVALID');
  if (code !== null && (!code.length || code.length > 4096 || /[\s\x00-\x1f\x7f]/.test(code))) {
    throw new Error('LAB_OAUTH_CODE_INVALID');
  }
  if (error !== null && !/^[a-z_]{1,64}$/.test(error)) throw new Error('LAB_OAUTH_CODE_INVALID');
  return code !== null ? { code } : { error: error! };
}

interface LabInput {
  provider: Pick<MpOAuthProvider, 'exchangeAuthorizationCode'>;
  transport: typeof fetch;
  persist: LabEvidenceSink;
  now?: () => number;
  config: Pick<CrossAppLabConfig, 'applicationId' | 'clientSecret' | 'redirectUri' | 'sellerId'
    | 'lastOrderId' | 'lastOrderReference'>;
  phrases: LabPhrases;
}

/** In-memory state machine. Every remote POST/GET has a single-use permit and never retries. */
export function createCrossAppLab(input: LabInput) {
  const now = input.now ?? Date.now;
  const counts = { exchange: 0, lastOrderGet: 0, orderCreate: 0, orderGet: 0 };
  const deadline = now() + SESSION_MS;
  let stage: LabStage = 'setup';
  let accessToken: string | undefined, orderId: string | undefined, checkoutUrl: string | undefined,
    orderStatus: string | undefined, reference: string | undefined, accessExpiresAt = 0;
  let lastOrderEvidence: LastOrderTerminalEvidence | undefined;
  let revoked = false;

  async function record(event: JsonObject) {
    try { await input.persist({ timestamp: new Date(now()).toISOString(), lab: 'cross-app', ...event }); }
    catch { throw new Error('LAB_EVIDENCE_PERSISTENCE_FAILED'); }
  }
  function live() {
    if (revoked || !accessToken || now() >= deadline || now() >= accessExpiresAt - 60_000) {
      throw new Error('LAB_SESSION_UNAVAILABLE');
    }
  }
  async function guarded<T>(phase: string, work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      const failureCode = safeFailureCode(error);
      stage = 'stopped'; revoked = true; accessToken = undefined; checkoutUrl = undefined;
      await record({ event: 'stopped', reason: 'unavailable_or_uncertain_no_retry', phase, failureCode, counts: { ...counts } })
        .catch(() => undefined);
      throw new Error('LAB_STOPPED_NO_RETRY');
    }
  }
  function validateOrder(row: JsonObject) {
    const integration = object(row.integration_data);
    if (!isOrderId(row.id) || (orderId && row.id !== orderId) || String(row.user_id) !== input.config.sellerId
      || String(integration.application_id) !== input.config.applicationId || row.external_reference !== reference
      || row.total_amount !== '7500.00' || row.currency !== 'ARS' || row.type !== 'online'
      || row.processing_mode !== 'manual' || (row.live_mode !== undefined && typeof row.live_mode !== 'boolean')) {
      throw new Error('LAB_ORDER_IDENTITY_REJECTED');
    }
  }
  function validateLastOrder(row: JsonObject) {
    const integration = object(row.integration_data, 'LAB_LAST_ORDER_IDENTITY_REJECTED');
    if (!isOrderId(row.id) || row.id !== input.config.lastOrderId
      || String(row.user_id) !== input.config.sellerId
      || String(integration.application_id) !== input.config.applicationId
      || row.external_reference !== input.config.lastOrderReference
      || row.total_amount !== '7500.00' || row.currency !== 'ARS' || row.type !== 'online'
      || row.processing_mode !== 'manual' || (row.live_mode !== undefined && typeof row.live_mode !== 'boolean')) {
      throw new Error('LAB_LAST_ORDER_IDENTITY_REJECTED');
    }
  }
  async function request(path: string, method: 'GET' | 'POST', kind: 'create' | 'reconcile' | 'last_order',
    body?: string): Promise<{ status: number; data: JsonObject }> {
    const headers: Record<string, string> = { Accept: 'application/json', Authorization: `Bearer ${accessToken}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (method === 'POST') headers['X-Idempotency-Key'] = randomUUID();
    const response = await input.transport(`${API}${path}`, { method, body, headers, redirect: 'error',
      credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(5000) });
    const trace = (name: string) => {
      const value = response.headers.get(name);
      return value && /^[a-f0-9-]{8,128}$/i.test(value) ? value : null;
    };
    await record({ event: 'headers', kind, httpStatus: response.status,
      requestId: trace('x-request-id'), correlationId: trace('x-correlation-id') });
    if (!response.body) throw new Error('LAB_BODY_UNAVAILABLE');
    const reader = response.body.getReader(), chunks: Buffer[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const part = await reader.read(); if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > MAX_BODY) throw new Error('LAB_BODY_LIMIT');
        chunks.push(Buffer.from(part.value));
      }
    } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
    let parsed: unknown;
    try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new Error('LAB_RESPONSE_NOT_JSON'); }
    const data = object(parsed);
    await record({ event: 'response', kind, httpStatus: response.status,
      bodyBytes: bytes, body: sanitizeProbeJson(data) });
    return { status: response.status, data };
  }

  return {
    state: () => ({ stage, counts: { ...counts }, reference, orderId, orderStatus, hasAccessToken: !!accessToken }),
    authorizeOAuth(confirmation: string) {
      if (stage !== 'setup' || confirmation !== input.phrases.oauth) {
        return Promise.reject(new Error('LAB_OAUTH_AUTHORIZATION_REQUIRED'));
      }
      stage = 'oauth_authorized';
      return record({ event: 'oauth_authorized', sellerId: input.config.sellerId, applicationId: input.config.applicationId,
        testToken: false }).catch(() => { stage = 'stopped'; revoked = true; throw new Error('LAB_STOPPED_NO_RETRY'); });
    },
    completeOAuth(values: { code: string; state: string; expectedState: string; codeVerifier: string; redirectUri: string }) {
      if (stage !== 'oauth_authorized') return Promise.reject(new Error('LAB_OAUTH_NOT_AVAILABLE'));
      if (values.state !== values.expectedState) return Promise.reject(new Error('LAB_OAUTH_STATE_MISMATCH'));
      if (!values.code || values.code.length > 4096 || /[\s\x00-\x1f\x7f]/.test(values.code)
        || !/^[A-Za-z0-9_-]{43}$/.test(values.codeVerifier) || values.redirectUri !== input.config.redirectUri) {
        return Promise.reject(new Error('LAB_OAUTH_CODE_INVALID'));
      }
      stage = 'exchanging';
      return guarded('oauth_exchange', async () => {
        if (counts.exchange !== 0) throw new Error('LAB_BUDGET_EXHAUSTED');
        counts.exchange++;
        await record({ event: 'request', kind: 'exchange', method: 'POST', target: 'oauth_token' });
        const grant = await input.provider.exchangeAuthorizationCode({
          clientId: input.config.applicationId, clientSecret: input.config.clientSecret,
          code: values.code, state: values.state, codeVerifier: values.codeVerifier,
          redirectUri: values.redirectUri, environment: 'production',
        }, undefined, undefined, async diagnostic => {
          await record({ event: 'oauth_diagnostic', diagnostic });
        });
        if (grant.sellerId !== input.config.sellerId) throw new Error('LAB_SELLER_MISMATCH');
        accessToken = grant.accessToken;
        accessExpiresAt = now() + grant.expiresInSeconds * 1000;
        stage = 'ready';
        await record({ event: 'oauth_verified', sellerId: grant.sellerId, applicationId: input.config.applicationId,
          scopes: grant.scopes, expiresInSeconds: grant.expiresInSeconds, environment: 'production' });
      });
    },
    verifyLastOrder(confirmation: string) {
      if (stage !== 'ready') return Promise.reject(new Error('LAB_LAST_ORDER_NOT_AVAILABLE'));
      if (confirmation !== input.phrases.lastOrder) {
        return Promise.reject(new Error('LAB_LAST_ORDER_AUTHORIZATION_REQUIRED'));
      }
      stage = 'verifying_last_order';
      return guarded('last_order_verify', async () => {
        if (counts.lastOrderGet !== 0) throw new Error('LAB_BUDGET_EXHAUSTED');
        counts.lastOrderGet++;
        live();
        await record({ event: 'request', kind: 'last_order', method: 'GET', target: input.config.lastOrderId });
        const result = await request(`/v1/orders/${encodeURIComponent(input.config.lastOrderId)}`, 'GET', 'last_order');
        if (result.status !== 200) throw new Error('LAB_LAST_ORDER_GET_FAILED');
        validateLastOrder(result.data);
        const status = String(result.data.status);
        if (!LAST_ORDER_CLOSED_STATUSES.has(status)) throw new Error('LAB_LAST_ORDER_NOT_TERMINAL');
        lastOrderEvidence = { orderId: input.config.lastOrderId, terminal: true, orderStatus: status };
        stage = 'last_order_verified';
        await record({ event: 'last_order_verified', orderId: lastOrderEvidence.orderId,
          orderStatus: status, terminal: true });
        return lastOrderEvidence;
      });
    },
    createOrder(confirmation: string) {
      if (stage !== 'last_order_verified' || !lastOrderEvidence) {
        return Promise.reject(new Error('LAB_ORDER_NOT_AVAILABLE'));
      }
      if (confirmation !== input.phrases.order) return Promise.reject(new Error('LAB_ORDER_AUTHORIZATION_REQUIRED'));
      if (!lastOrderEvidence.terminal || !LAST_ORDER_CLOSED_STATUSES.has(lastOrderEvidence.orderStatus)) {
        return Promise.reject(new Error('LAB_LAST_ORDER_NOT_TERMINAL'));
      }
      live();
      stage = 'creating';
      reference = randomUUID();
      return guarded('order_create', async () => {
        if (counts.orderCreate !== 0) throw new Error('LAB_BUDGET_EXHAUSTED');
        counts.orderCreate++;
        const payload = buildCrossAppOrderPayload(reference!);
        await record({ event: 'request', kind: 'create', method: 'POST', target: 'order',
          body: sanitizeProbeJson(JSON.parse(payload)) });
        live();
        const result = await request('/v1/orders', 'POST', 'create', payload);
        if (result.status !== 201) throw new Error('LAB_ORDER_CREATE_REJECTED');
        validateOrder(result.data);
        if (result.data.status !== 'created') throw new Error('LAB_ORDER_NOT_CREATED');
        const checkout = safeCheckoutUrl(result.data.checkout_url);
        if (!checkout) throw new Error('LAB_CHECKOUT_URL_REJECTED');
        orderId = result.data.id as string;
        orderStatus = result.data.status as string;
        checkoutUrl = checkout;
        stage = 'order_created';
        await record({ event: 'order_created', orderId, orderStatus, reference,
          checkoutOrigin: new URL(checkout).origin });
        return { orderId, orderStatus };
      });
    },
    exposeCheckout(confirmation: string) {
      if (stage !== 'order_created' || !checkoutUrl) return Promise.reject(new Error('LAB_CHECKOUT_NOT_AVAILABLE'));
      if (confirmation !== input.phrases.checkout) return Promise.reject(new Error('LAB_CHECKOUT_AUTHORIZATION_REQUIRED'));
      return guarded('checkout_exposure', async () => {
        live();
        await record({ event: 'checkout_exposed', orderId, orderStatus, singleExposure: true });
        const url = checkoutUrl!;
        checkoutUrl = undefined;
        stage = 'checkout_exposed';
        return url;
      });
    },
    reconcile(confirmation: string) {
      if (stage !== 'checkout_exposed' || !orderId) return Promise.reject(new Error('LAB_RECONCILE_NOT_AVAILABLE'));
      if (confirmation !== input.phrases.reconcile) return Promise.reject(new Error('LAB_RECONCILE_AUTHORIZATION_REQUIRED'));
      stage = 'reconciling';
      return guarded('order_reconcile', async () => {
        if (counts.orderGet !== 0) throw new Error('LAB_BUDGET_EXHAUSTED');
        counts.orderGet++;
        live();
        await record({ event: 'request', kind: 'reconcile', method: 'GET', target: orderId });
        const result = await request(`/v1/orders/${encodeURIComponent(orderId!)}`, 'GET', 'reconcile');
        if (result.status !== 200) throw new Error('LAB_ORDER_GET_FAILED');
        validateOrder(result.data);
        const outcome = classifyOrder(result.data);
        const safe = sanitizeProbeJson({ status: result.data.status, status_detail: result.data.status_detail }) as JsonObject;
        const tx = isObject(result.data.transactions) ? result.data.transactions : null;
        const payments = tx && Array.isArray(tx.payments) ? tx.payments : null;
        const refunds = tx && Array.isArray(tx.refunds) ? tx.refunds : null;
        const chargebacks = tx && Array.isArray(tx.chargebacks) ? tx.chargebacks : null;
        await record({ event: 'reconciliation', outcome, orderId, orderStatus: safe.status,
          orderStatusDetail: safe.status_detail, paymentCount: payments?.length ?? null,
          refundsCount: refunds?.length ?? null, chargebacksCount: chargebacks?.length ?? null,
          paymentEvidenceComplete: payments !== null && refunds !== null && chargebacks !== null
            && typeof result.data.total_paid_amount === 'string' });
        stage = 'done'; accessToken = undefined; orderId = undefined; checkoutUrl = undefined;
        return outcome;
      });
    },
    stop() { stage = 'stopped'; revoked = true; accessToken = undefined; checkoutUrl = undefined; accessExpiresAt = 0; },
  };
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function safeCheckoutUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    return ['https://www.mercadopago.com.ar', 'https://sandbox.mercadopago.com.ar'].includes(url.origin)
      && !url.username && !url.password && !url.hash ? url.toString() : undefined;
  } catch { return undefined; }
}
function validAmount(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,7})(\.[0-9]{1,2})?$/.test(value);
}
function classifyOrder(row: JsonObject): LabOutcome {
  const tx = isObject(row.transactions) ? row.transactions : null;
  const payments = tx && Array.isArray(tx.payments) ? tx.payments : null;
  const refunds = tx && Array.isArray(tx.refunds) ? tx.refunds : null;
  const chargebacks = tx && Array.isArray(tx.chargebacks) ? tx.chargebacks : null;
  if (payments === null || refunds === null || chargebacks === null || !validAmount(row.total_paid_amount)) {
    return 'review_required_payment_not_verified';
  }
  const payment = payments.length === 1 && isObject(payments[0]) ? payments[0] : null;
  const hasPaidAmount = payment !== null && Object.prototype.hasOwnProperty.call(payment, 'paid_amount');
  const hasAmount = payment !== null && Object.prototype.hasOwnProperty.call(payment, 'amount');
  const paymentAmountMatches = payment !== null
    && (hasPaidAmount ? payment.paid_amount === '7500.00' : payment.amount === '7500.00')
    && (!hasAmount || payment.amount === '7500.00');
  const approved = payment !== null && row.status === 'processed' && row.total_paid_amount === '7500.00'
    && refunds.length === 0 && chargebacks.length === 0 && paymentAmountMatches
    && ['processed', 'approved'].includes(String(payment.status)) && payment.status_detail === 'accredited';
  if (approved) return 'approved_test_payment_verified';
  const zero = /^(0|0\.0|0\.00)$/.test(row.total_paid_amount);
  const failed = zero && refunds.length === 0 && chargebacks.length === 0
    && ['canceled', 'cancelled', 'expired', 'rejected'].includes(String(row.status));
  return failed ? 'failed_test_payment_verified' : 'review_required_payment_not_verified';
}

async function listen(server: Server, port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = () => reject(new Error('LAB_RELAY_UNAVAILABLE'));
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => { server.off('error', onError); resolve(); });
  });
}
async function close(server: Server | undefined): Promise<void> {
  if (!server?.listening) return;
  await new Promise<void>(resolve => server.close(() => resolve()));
}

interface CallbackResult { code: string }
function startCallbackServer(config: CrossAppLabConfig, state: string): { server: Server; wait: Promise<CallbackResult> } {
  let resolveCode!: (value: CallbackResult) => void, rejectCode!: (error: Error) => void;
  const wait = new Promise<CallbackResult>((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
  const timer = setTimeout(() => rejectCode(new Error('LAB_OAUTH_NOT_AVAILABLE')), SESSION_MS);
  timer.unref();
  wait.finally(() => clearTimeout(timer)).catch(() => undefined);
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Content-Security-Policy', "default-src 'none'");
    const reply = (status: number) => { res.statusCode = status; res.setHeader('Content-Type', 'text/plain; charset=utf-8'); res.end('Callback OAuth aislado no disponible.'); };
    const redirect = (result: 'confirmation' | 'denied' | 'error') => {
      res.statusCode = 303;
      res.setHeader('Location', `${config.frontendOrigin}/admin?tab=configuracion&mp_oauth=${result}`);
      res.end();
    };
    if (!req.url || req.url.split('?')[0] !== MP_OAUTH_CALLBACK_PATH) { reply(404); return; }
    if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); reply(405); return; }
    if (req.headers['transfer-encoding'] !== undefined
      || (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')) { reply(400); return; }
    let parsed: { code?: string; error?: string };
    try { parsed = parseLabCallbackQuery(req.url, state); }
    catch { reply(400); return; }
    if (parsed.error !== undefined) {
      redirect(parsed.error === 'access_denied' ? 'denied' : 'error');
      rejectCode(new Error('LAB_OAUTH_EXCHANGE_REJECTED'));
      return;
    }
    redirect('confirmation');
    resolveCode({ code: parsed.code! });
  });
  server.requestTimeout = 20000; server.headersTimeout = 5000; server.maxRequestsPerSocket = 20;
  return { server, wait };
}

async function createEvidenceSink(directory: string): Promise<LabEvidenceSink> {
  await mkdir(directory, { mode: 0o700 });
  let sequence = 0;
  return async event => {
    const file = await open(join(directory, `${String(++sequence).padStart(3, '0')}.json`), 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(event, null, 2), 'utf8'); await file.sync(); }
    finally { await file.close(); }
  };
}

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('LAB_TTY_REQUIRED');
  const config = resolveCrossAppLabConfig(process.env);
  const runId = randomUUID();
  const phrases: LabPhrases = {
    oauth: `${LAB_AUTHORIZATION_OAUTH} ${runId}`,
    lastOrder: `${LAB_AUTHORIZATION_LAST_ORDER} ${runId}`,
    order: `${LAB_AUTHORIZATION_ORDER} ${runId}`,
    checkout: `${LAB_AUTHORIZATION_CHECKOUT} ${runId}`,
    reconcile: `${LAB_AUTHORIZATION_RECONCILE} ${runId}`,
  };
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const signal = AbortSignal.timeout(SESSION_MS);
  const question = (text: string) => terminal.question(text, { signal });
  let callbackServer: Server | undefined, relay: Server | undefined, lab: ReturnType<typeof createCrossAppLab> | undefined;
  const abort = () => lab?.stop();
  signal.addEventListener('abort', abort, { once: true });
  try {
    process.stdout.write(`Laboratorio OAuth aislado, sin DB ni store. App ${config.applicationId}, seller ${config.sellerId}, test_token=false.\n`
      + `La Order queda bloqueada hasta confirmar por GET-only que ${config.lastOrderId} está canceled/expired.\n`
      + `Para autorizar el canje OAuth escribí: ${phrases.oauth}\n`);
    if (await question('Autorización OAuth: ') !== phrases.oauth) return;
    const pkce = createPkce();
    const callback = startCallbackServer(config, pkce.state);
    callbackServer = callback.server;
    const relayConfig = { backendOrigin: `http://127.0.0.1:${config.callbackPort}`,
      frontendOrigin: config.frontendOrigin, port: config.relayPort };
    relay = createLocalOAuthCallbackRelay(relayConfig);
    await listen(callbackServer, config.callbackPort);
    await listen(relay, config.relayPort);
    const directory = config.evidenceDirectory ?? join(tmpdir(), `mp-oauth-crossapp-lab-${runId}`);
    const persist = await createEvidenceSink(directory);
    process.stdout.write(`Evidencia sanitizada: ${directory}\n`
      + `Relay loopback ${config.relayPort} -> callback ${config.callbackPort}; publicá solo el relay y no cambies la app/callback productivo.\n`
      + `Abrir esta URL y autorizar con el vendedor de prueba ${config.sellerId}:\n${buildAuthorizationUrl(config, pkce.state, pkce.challenge)}\n`
      + 'No se registran code, state, token, refresh token ni secretos.\n');
    const { code } = await callback.wait;
    await close(relay); relay = undefined;
    await close(callbackServer); callbackServer = undefined;
    const provider = createMpOAuthProvider(fetch, 5000, { redirectUri: config.redirectUri, sandboxOnly: true });
    lab = createCrossAppLab({ provider, transport: fetch, persist, config, phrases });
    await lab.authorizeOAuth(phrases.oauth);
    await lab.completeOAuth({ code, state: pkce.state, expectedState: pkce.state,
      codeVerifier: pkce.verifier, redirectUri: config.redirectUri });
    process.stdout.write(`OAuth verificado: seller ${config.sellerId}, app ${config.applicationId}. Token solo en memoria.\n`);

    process.stdout.write(`Para verificar por GET-only que la Order anterior ${config.lastOrderId} está canceled/expired escribí: ${phrases.lastOrder}\n`);
    if (await question('Autorización GET Order anterior: ') !== phrases.lastOrder) return;
    const lastOrder = await lab.verifyLastOrder(phrases.lastOrder);
    process.stdout.write(`Order anterior ${lastOrder.orderId}: ${lastOrder.orderStatus}, terminal. Sin esta verificación no se envía ningún POST.\n`);
    process.stdout.write(`Para crear la única Order escribí: ${phrases.order}\n`);
    if (await question('Autorización Order: ') !== phrases.order) return;
    const created = await lab.createOrder(phrases.order);
    process.stdout.write(`Order creada: ${created.orderId}, estado ${created.orderStatus}. No se reintenta la creación.\n`
      + `Para exponer el Checkout una sola vez escribí: ${phrases.checkout}\n`);
    if (await question('Autorización Checkout: ') !== phrases.checkout) return;
    const checkout = await lab.exposeCheckout(phrases.checkout);
    process.stdout.write(`Abrir Checkout para un único pago exclusivamente con datos de prueba:\n${checkout}\n`
      + 'No capturar ni registrar tarjeta, correo, credenciales ni la URL completa. No usar datos reales.\n');
    await question('Después de finalizar el pago de prueba, Enter para conciliar: ');
    process.stdout.write(`Para hacer el único GET de conciliación escribí: ${phrases.reconcile}\n`);
    if (await question('Autorización conciliación: ') !== phrases.reconcile) return;
    const outcome = await lab.reconcile(phrases.reconcile);
    process.stdout.write(`Conciliación GET-only: ${outcome}. No hay retry, refund ni cancelación automática.\n`);
  } finally {
    signal.removeEventListener('abort', abort);
    lab?.stop(); terminal.close();
    await close(relay); await close(callbackServer);
  }
}

if (require.main === module) void main().catch(() => {
  process.stderr.write('CROSS_APP_LAB_STOPPED: no reintentar creación. Si hubo POST, revisar la Order por procedimiento GET-only autorizado.\n');
  process.exitCode = 1;
});
