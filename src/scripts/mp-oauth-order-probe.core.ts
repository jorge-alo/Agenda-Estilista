import { randomUUID } from 'node:crypto';
import { buildLocalTestOrderPayload } from '../features/pet/payments/orders.gateway';
import { PROBE_SCOPE, type ProbeAccess } from './mp-oauth-order-probe.store';
import { sanitizeProbeJson } from './mp-oauth-order-probe.evidence';

const API = 'https://api.mercadopago.com';
export const AUTHORIZATION_A = 'AUTORIZO OAUTH A 3879746772 UNA ORDER';
export const AUTHORIZATION_VISUAL = 'AUTORIZO INSPECCION VISUAL CHECKOUT A';
export const AUTHORIZATION_TEST_PAYMENT = 'AUTORIZO UN PAGO CHECKOUT OAUTH SOLO DATOS DE PRUEBA';
export const AUTHORIZATION_RECOVERY = 'AUTORIZO RECUPERACION GET-ONLY ORDTST01M8VNC2XWXKH5WXX6ZJHE6GMF';
export const AUTHORIZATION_PREVIOUS_ORDER_RECOVERY = 'AUTORIZO RECUPERACION GET-ONLY ORDTST01M8YEVR7YQ156ZAV6JXSK5A49';
export const PREVIOUS_ORDER = Object.freeze({ id: 'ORDTST01M8YEVR7YQ156ZAV6JXSK5A49',
  reference: '3afa517c-c951-4f83-a037-94da4a378902', amount: '7500.00', currency: 'ARS' });
export const AUTHORIZATION_DECLINED_PAYMENT_RECOVERY = 'AUTORIZO RECUPERACION GET-ONLY ORDTST01M8YM3A13Q3E4RWK8D3KJCD1C';
export const DECLINED_PAYMENT_ORDER = Object.freeze({ id: 'ORDTST01M8YM3A13Q3E4RWK8D3KJCD1C',
  reference: 'd03d2414-6c51-4b63-a255-9427e090db13', amount: '7500.00', currency: 'ARS' });
export const AUTHORIZATION_BALANCE_PAYMENT_RECOVERY = 'AUTORIZO RECUPERACION GET-ONLY ORDTST01M8YY0E7CGN7WJR0WF4Q74PB8';
export const BALANCE_PAYMENT_ORDER = Object.freeze({ id: 'ORDTST01M8YY0E7CGN7WJR0WF4Q74PB8',
  reference: '98ee9b3b-2a4e-4c3e-8f4b-4021cb32e642', amount: '7500.00', currency: 'ARS' });
export const AUTHORIZATION_NO_RETURN_URLS_RECOVERY = 'AUTORIZO RECUPERACION GET-ONLY ORDTST01M8Z0RGQTBGZJQMSFYX66N7Y5';
export const NO_RETURN_URLS_ORDER = Object.freeze({ id: 'ORDTST01M8Z0RGQTBGZJQMSFYX66N7Y5',
  reference: '827c4b80-9819-4b0a-bae4-8bdcf425e59b', amount: '7500.00', currency: 'ARS' });
export const RECOVERY_ORDER = Object.freeze({ id: 'ORDTST01M8VNC2XWXKH5WXX6ZJHE6GMF',
  reference: 'e92398df-25f3-4560-9ab4-122ab9523336', amount: '7500.00', currency: 'ARS' });
type JsonObject = Record<string, unknown>;
const failureCodes = new Set(['PROBE_SESSION_EXPIRED', 'PROBE_AUTHORIZATION_CHANGED', 'PROBE_BUDGET_EXHAUSTED',
  'PROBE_ORDER_IDENTITY_REJECTED', 'PROBE_BODY_UNAVAILABLE', 'PROBE_BODY_LIMIT', 'PROBE_RESPONSE_NOT_JSON',
  'PROBE_EVIDENCE_PERSISTENCE_FAILED', 'PROBE_TEST_SELLER_NOT_PROVEN', 'PROBE_ORDER_GET_FAILED',
  'PROBE_PAYMENT_GET_FAILED', 'PROBE_SOURCE_PAYLOAD_REJECTED', 'PROBE_SOURCE_RETURN_REJECTED',
  'PROBE_SOURCE_NOT_CANONICAL', 'PROBE_INVALID_JSON_OBJECT', 'PROBE_RECOVERY_SESSION_EXPIRED',
  'PROBE_RECOVERY_BUDGET_OR_PATH', 'PROBE_RECOVERY_AUTHORIZATION_REQUIRED']);
function safeFailureCode(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  return failureCodes.has(code) ? code : 'UNCLASSIFIED_FAILURE';
}
function object(value: unknown): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('PROBE_INVALID_JSON_OBJECT');
  return value as JsonObject;
}
export type ProbeSink = (event: JsonObject) => Promise<void>;

/** Fixed-identity, GET-only recovery. It has no create/cancel API or access to the A state machine. */
export function createOAuthOrderRecovery(input: { loadAccess: () => Promise<ProbeAccess>; transport: typeof fetch;
  persist: ProbeSink; now?: () => number; order?: typeof RECOVERY_ORDER | typeof PREVIOUS_ORDER
    | typeof DECLINED_PAYMENT_ORDER | typeof BALANCE_PAYMENT_ORDER | typeof NO_RETURN_URLS_ORDER;
  authorization?: string }) {
  const recoveryOrder = input.order ?? RECOVERY_ORDER;
  const authorization = input.authorization ?? AUTHORIZATION_RECOVERY;
  const now = input.now ?? Date.now;
  let stage: 'setup'|'identity'|'ready'|'fetching'|'done'|'stopped' = 'setup';
  let revoked = false, access: ProbeAccess | undefined;
  const counts = { identity: 0, orderGet: 0 };
  const deadline = now() + 20 * 60_000;
  async function record(event: JsonObject) {
    try { await input.persist({ timestamp: new Date(now()).toISOString(), recoveryOrderId: recoveryOrder.id, ...event }); }
    catch { throw new Error('PROBE_EVIDENCE_PERSISTENCE_FAILED'); }
  }
  function live() {
    if (revoked || !access || now() >= deadline || Date.parse(access.expiresAt) - now() < 60_000) {
      throw new Error('PROBE_RECOVERY_SESSION_EXPIRED');
    }
  }
  async function get(kind: keyof typeof counts, path: '/users/me' | `/v1/orders/${string}`) {
    live();
    if (counts[kind] !== 0 || (kind === 'identity' ? path !== '/users/me'
      : path !== `/v1/orders/${recoveryOrder.id}`)) throw new Error('PROBE_RECOVERY_BUDGET_OR_PATH');
    if (kind === 'orderGet') {
      const current = await input.loadAccess();
      if (current.applicationId !== access!.applicationId || current.revision !== access!.revision
        || current.expiresAt !== access!.expiresAt || current.authorization() !== access!.authorization()) {
        throw new Error('PROBE_AUTHORIZATION_CHANGED');
      }
    }
    counts[kind]++;
    await record({ event: 'request', kind, method: 'GET', target: kind === 'identity' ? 'seller_identity' : recoveryOrder.id });
    live();
    const response = await input.transport(`${API}${path}`, { method: 'GET', redirect: 'error', credentials: 'omit',
      cache: 'no-store', signal: AbortSignal.timeout(5000), headers: { Accept: 'application/json',
        Authorization: access!.authorization() } });
    const headerId = response.headers.get('x-request-id');
    const requestId = headerId && /^[a-f0-9-]{8,128}$/i.test(headerId) ? headerId : null;
    await record({ event: 'headers', kind, method: 'GET', httpStatus: response.status, requestId });
    if (!response.body) throw new Error('PROBE_BODY_UNAVAILABLE');
    const reader = response.body.getReader(), chunks: Buffer[] = []; let bytes = 0;
    try {
      for (;;) {
        const part = await reader.read(); if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > 65536) throw new Error('PROBE_BODY_LIMIT');
        chunks.push(Buffer.from(part.value));
      }
    } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
    let body: JsonObject;
    try { body = object(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
    catch { throw new Error('PROBE_RESPONSE_NOT_JSON'); }
    await record({ event: 'response', kind, method: 'GET', httpStatus: response.status, requestId, bodyBytes: bytes,
      ...(kind === 'orderGet' ? { body: sanitizeProbeJson(body) } : {}) });
    return { status: response.status, body };
  }
  async function guarded<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      const failedPhase = stage;
      stage = 'stopped'; revoked = true; access = undefined;
      await record({ event: 'stopped', reason: 'recovery_unavailable_no_retry', phase: failedPhase,
        failureCode: safeFailureCode(error), counts: { ...counts } }).catch(() => undefined);
      throw new Error('PROBE_RECOVERY_STOPPED_NO_RETRY');
    }
  }
  return {
    state: () => ({ stage, counts: { ...counts } }),
    authorize(confirmation: string) {
      if (stage !== 'setup' || confirmation !== authorization) {
        return Promise.reject(new Error('PROBE_RECOVERY_AUTHORIZATION_REQUIRED'));
      }
      stage = 'identity';
      return guarded(async () => {
        await record({ event: 'recovery_authorized', sellerId: PROBE_SCOPE.sellerId, bindingId: PROBE_SCOPE.bindingId,
          oauth: true, refresh: false, methods: ['GET'], orderBudget: 1 });
        access = await input.loadAccess();
        if (!/^[1-9][0-9]{0,31}$/.test(access.applicationId) || !Number.isFinite(Date.parse(access.expiresAt))) throw new Error();
        const identity = await get('identity', '/users/me');
        const valid = identity.status === 200 && String(identity.body.id) === PROBE_SCOPE.sellerId
          && identity.body.site_id === 'MLA' && Array.isArray(identity.body.tags) && identity.body.tags.includes('test_user');
        await record({ event: 'seller_identity', verified: valid, applicationId: access.applicationId, revision: access.revision });
        if (!valid) throw new Error('PROBE_TEST_SELLER_NOT_PROVEN');
        stage = 'ready';
      });
    },
    reconcile() {
      if (stage !== 'ready') return Promise.reject(new Error('PROBE_RECOVERY_NOT_AVAILABLE'));
      stage = 'fetching';
      return guarded(async () => {
        const result = await get('orderGet', `/v1/orders/${recoveryOrder.id}`);
        if (result.status !== 200) throw new Error('PROBE_ORDER_GET_FAILED');
        const row = result.body;
        const identityMatches = row.id === recoveryOrder.id && String(row.user_id) === PROBE_SCOPE.sellerId
          && String(object(row.integration_data).application_id) === access!.applicationId
          && row.external_reference === recoveryOrder.reference && row.total_amount === recoveryOrder.amount
          && row.currency === recoveryOrder.currency && row.type === 'online' && row.processing_mode === 'manual';
        if (!identityMatches) throw new Error('PROBE_ORDER_IDENTITY_REJECTED');
        const transactionValue = row.transactions;
        const transactionData = transactionValue !== null && typeof transactionValue === 'object' && !Array.isArray(transactionValue)
          ? transactionValue as JsonObject : null;
        const payments = transactionData && Array.isArray(transactionData.payments) ? transactionData.payments : null;
        const refunds = transactionData && Array.isArray(transactionData.refunds) ? transactionData.refunds : null;
        const chargebacks = transactionData && Array.isArray(transactionData.chargebacks) ? transactionData.chargebacks : null;
        const paidEvidenceComplete = payments !== null && refunds !== null && chargebacks !== null
          && typeof row.total_paid_amount === 'string';
        const unpaidEvidence = paidEvidenceComplete && payments.length === 0
          && refunds.length === 0 && chargebacks.length === 0
          && /^(0|0\.0|0\.00)$/.test(row.total_paid_amount as string);
        const terminal = ['canceled','cancelled','expired'].includes(String(row.status));
        const outcome = !paidEvidenceComplete ? 'review_required_incomplete_payment_evidence'
          : !unpaidEvidence ? 'review_required_payment_or_inconsistent_evidence'
            : terminal ? 'closed_unpaid_verified'
              : row.status === 'created' ? 'open_unpaid_not_closed' : 'review_required_nonterminal_state';
        const safeStatus = (sanitizeProbeJson({ status: row.status }) as JsonObject).status;
        await record({ event: 'reconciliation', outcome, identityVerified: true, paymentEvidenceComplete: paidEvidenceComplete,
          unpaidVerified: unpaidEvidence, terminalStatus: terminal, orderStatus: safeStatus });
        stage = 'done'; access = undefined;
        return outcome;
      });
    },
    stop() { stage = 'stopped'; revoked = true; access = undefined; },
  };
}

/** Shape must match the historical local-test builder byte-for-byte before substituting only reference/return references. */
export function prepareConditionA(source: string, reference: string): string {
  const row = object(JSON.parse(source)), online = object(object(row.config).online);
  if (row.external_reference !== PROBE_SCOPE.sourceOperation || row.total_amount !== '7500.00'
    || Object.prototype.hasOwnProperty.call(row, 'payer')) throw new Error('PROBE_SOURCE_PAYLOAD_REJECTED');
  const url = new URL(String(online.success_url));
  if (url.origin !== 'https://localhost:5173' || url.searchParams.get('pet_operation') !== PROBE_SCOPE.sourceOperation) {
    throw new Error('PROBE_SOURCE_RETURN_REJECTED');
  }
  const input = { operationId: PROBE_SCOPE.sourceOperation, amount: '7500.00', frontendOrigin: url.origin, slug: url.pathname.slice(1) };
  if (buildLocalTestOrderPayload(input) !== source) throw new Error('PROBE_SOURCE_NOT_CANONICAL');
  return buildLocalTestOrderPayload({ ...input, operationId: reference });
}

/** Validates the historical payload first, then omits only callback URLs for the independent OAuth experiment. */
export function prepareConditionAWithoutReturnUrls(source: string, reference: string): string {
  const row = object(JSON.parse(prepareConditionA(source, reference)));
  const online = object(object(row.config).online);
  delete online.success_url;
  delete online.failure_url;
  delete online.pending_url;
  return JSON.stringify(row);
}

/** No import-time network; no retries/search/refresh/B. One create permit consumed before transport. */
export function createOAuthOrderProbe(input: { loadAccess: () => Promise<ProbeAccess>; transport: typeof fetch;
  persist: ProbeSink; now?: () => number; scenario?: 'A'|'A_NO_RETURN_URLS' }) {
  const now = input.now ?? Date.now, reference = randomUUID(), nonce = randomUUID();
  const scenario = input.scenario ?? 'A';
  let access: ProbeAccess | undefined, payload: string | undefined, orderId: string | undefined,
    checkoutUrl: string | undefined, financialEvidence: VisualFinancialEvidence | undefined;
  let visualAuthorizationAttempted = false;
  let revoked = false;
  let stage: 'setup'|'identity'|'ready'|'creating'|'created'|'visualized'|'payment_checkout'|'review_required'|'reconciling'|'payment_reconciling'|'done'|'stopped' = 'setup';
  let diagnosticPhase = 'setup';
  const counts = { identity: 0, create: 0, reconcile: 0, paymentReconcile: 0, cancel: 0, closure: 0 };
  const deadline = now() + 20 * 60_000;
  async function record(event: JsonObject) {
    try { await input.persist({ timestamp: new Date(now()).toISOString(), condition: scenario, reference, ...event }); }
    catch { throw new Error('PROBE_EVIDENCE_PERSISTENCE_FAILED'); }
  }
  function live() {
    if (revoked || !access || now() >= deadline || Date.parse(access.expiresAt) - now() < 60_000) throw new Error('PROBE_SESSION_EXPIRED');
  }
  async function call(kind: keyof typeof counts, path: string, method = 'GET', body?: string) {
    live();
    if (counts[kind] !== 0) throw new Error('PROBE_BUDGET_EXHAUSTED');
    if (kind !== 'identity') {
      const current = await input.loadAccess();
      if (current.applicationId !== access!.applicationId || current.revision !== access!.revision
        || current.expiresAt !== access!.expiresAt || current.sourcePayload !== access!.sourcePayload
        || current.authorization() !== access!.authorization()) throw new Error('PROBE_AUTHORIZATION_CHANGED');
    }
    counts[kind]++;
    // Persist admission first. A failed/ambiguous POST is never retried, including after a lost response.
    await record({ event: 'request', kind, method, ...(body ? { body: sanitizeProbeJson(JSON.parse(body)) } : {}) });
    live();
    const response = await input.transport(`${API}${path}`, { method, body, redirect: 'error', credentials: 'omit', cache: 'no-store',
      signal: AbortSignal.timeout(5000), headers: { Accept: 'application/json', Authorization: access!.authorization(),
        ...(body ? { 'Content-Type': 'application/json' } : {}), ...(method === 'POST' ? { 'X-Idempotency-Key': kind === 'create' ? reference : nonce } : {}) } });
    const trace = (name: string) => { const v = response.headers.get(name); return v && /^[a-f0-9-]{8,128}$/i.test(v) ? v : null; };
    const metadata = { httpStatus: response.status, requestId: trace('x-request-id'), correlationId: trace('x-correlation-id') };
    await record({ event: 'headers', kind, ...metadata });
    if (!response.body) throw new Error('PROBE_BODY_UNAVAILABLE');
    const reader = response.body.getReader(), chunks: Buffer[] = []; let size = 0;
    try {
      for (;;) {
        const part = await reader.read(); if (part.done) break;
        size += part.value.byteLength;
        if (size > 65536) throw new Error('PROBE_BODY_LIMIT');
        chunks.push(Buffer.from(part.value));
      }
    } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
    let data: unknown;
    try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new Error('PROBE_RESPONSE_NOT_JSON'); }
    // /users/me is PII-bearing: keep only checks below, never its profile body.
    await record({ event: 'response', kind, ...metadata, bodyBytes: size,
      ...(kind !== 'identity' ? { body: sanitizeProbeJson(data) } : {}) });
    return { status: response.status, data: object(data) };
  }
  async function guarded<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) { const failedPhase = diagnosticPhase;
      stage = 'stopped'; revoked = true; access = undefined; payload = undefined; checkoutUrl = undefined;
      await record({ event: 'stopped', reason: 'unavailable_or_uncertain_no_retry', phase: failedPhase,
        failureCode: safeFailureCode(error), counts: { ...counts } }).catch(() => undefined);
      throw new Error('PROBE_STOPPED_NO_RETRY'); }
  }
  function validateOrder(row: JsonObject) {
    if (typeof row.id !== 'string' || !/^ORD(?:TST)?[0-9A-Z]{26}$/.test(row.id) || (orderId && row.id !== orderId)
      || String(row.user_id) !== PROBE_SCOPE.sellerId || String(object(row.integration_data).application_id) !== access!.applicationId
      || row.external_reference !== reference || row.total_amount !== '7500.00' || row.currency !== 'ARS'
      || row.type !== 'online' || row.processing_mode !== 'manual'
      || (row.live_mode !== undefined && typeof row.live_mode !== 'boolean')) throw new Error('PROBE_ORDER_IDENTITY_REJECTED');
  }
function unpaid(row: JsonObject) {
  if (!isObjectRecord(row.transactions)) return false;
  const tx = row.transactions;
  return Array.isArray(tx.payments) && tx.payments.length === 0
    && Array.isArray(tx.refunds) && tx.refunds.length === 0 && Array.isArray(tx.chargebacks) && tx.chargebacks.length === 0
    && typeof row.total_paid_amount === 'string' && /^(0|0\.0|0\.00)$/.test(row.total_paid_amount);
}
type VisualFinancialEvidence = 'complete_unpaid'|'incomplete'|'positive_payment_evidence'|'financial_activity'|'inconsistent';
const financialArrayKeys = ['payments','refunds','chargebacks'] as const;
function isObjectRecord(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isValidPaidAmount(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,7})(\.[0-9]{1,2})?$/.test(value);
}
/** Missing fields remain unknown; this classifier grants visual inspection only, never a financial close. */
function classifyVisualFinancialEvidence(row: JsonObject): VisualFinancialEvidence {
  let incomplete = false, positive = false, activity = false, inconsistent = false;
  if (!Object.prototype.hasOwnProperty.call(row,'total_paid_amount') || row.total_paid_amount === null) incomplete = true;
  else if (typeof row.total_paid_amount !== 'string') inconsistent = true;
  else if (/^(0|0\.0|0\.00)$/.test(row.total_paid_amount)) { /* explicit zero */ }
  else if (/^[1-9]\d{0,7}(?:\.\d{1,2})?$/.test(row.total_paid_amount)) positive = true;
  else inconsistent = true;

  if (!Object.prototype.hasOwnProperty.call(row,'transactions') || row.transactions === null) incomplete = true;
  else if (!isObjectRecord(row.transactions)) inconsistent = true;
  else {
    if (Object.keys(row.transactions).some(key => !financialArrayKeys.includes(key as typeof financialArrayKeys[number]))) {
      inconsistent = true;
    }
    for (const key of financialArrayKeys) {
      if (!Object.prototype.hasOwnProperty.call(row.transactions,key) || row.transactions[key] === null) incomplete = true;
      else if (!Array.isArray(row.transactions[key])) inconsistent = true;
      else if ((row.transactions[key] as unknown[]).length > 0) activity = true;
    }
  }

  if (positive) return 'positive_payment_evidence';
  if (activity) return 'financial_activity';
  if (inconsistent) return 'inconsistent';
  if (incomplete) return 'incomplete';
  return unpaid(row) ? 'complete_unpaid' : 'inconsistent';
}
function safeCheckoutUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    return ['https://www.mercadopago.com.ar','https://sandbox.mercadopago.com.ar'].includes(url.origin)
      && !url.username && !url.password && !url.hash ? url.toString() : undefined;
  } catch { return undefined; }
}
  function finish() { stage = 'done'; access = undefined; payload = undefined; checkoutUrl = undefined; }
  return {
    state: () => ({ stage, counts: { ...counts }, reference,
      visualFinancialEvidence: financialEvidence, visualAuthorizationAttempted }),
    authorize(confirmation: string) {
      if (stage !== 'setup' || confirmation !== AUTHORIZATION_A) return Promise.reject(new Error('PROBE_AUTHORIZATION_REQUIRED'));
      stage = 'identity';
      return guarded(async () => {
        diagnosticPhase = 'authorization';
        await record({ event: 'execution_authorized', sellerId: PROBE_SCOPE.sellerId, bindingId: PROBE_SCOPE.bindingId,
          ordersBudget: 1, oauth: true, refresh: false });
        access = await input.loadAccess();
        if (!/^[1-9][0-9]{0,31}$/.test(access.applicationId) || !Number.isFinite(Date.parse(access.expiresAt))) throw new Error();
        payload = scenario === 'A_NO_RETURN_URLS'
          ? prepareConditionAWithoutReturnUrls(access.sourcePayload, reference) : prepareConditionA(access.sourcePayload, reference);
        diagnosticPhase = 'seller_identity';
        const result = await call('identity', '/users/me');
        const verified = result.status === 200 && String(result.data.id) === PROBE_SCOPE.sellerId
          && result.data.site_id === 'MLA' && Array.isArray(result.data.tags) && result.data.tags.includes('test_user');
        await record({ event: 'seller_identity', verified, applicationId: access.applicationId, revision: access.revision });
        if (!verified) throw new Error('PROBE_TEST_SELLER_NOT_PROVEN');
        stage = 'ready';
      });
    },
    create() {
      if (stage !== 'ready') return Promise.reject(new Error('PROBE_CREATE_NOT_AVAILABLE'));
      stage = 'creating';
      return guarded(async () => {
        diagnosticPhase = 'create_order';
        const result = await call('create', '/v1/orders', 'POST', payload);
        if (result.status !== 201) throw new Error();
        diagnosticPhase = 'order_identity_validation';
        validateOrder(result.data);
        orderId = result.data.id as string;
        const checkout = safeCheckoutUrl(result.data.checkout_url);
        financialEvidence = classifyVisualFinancialEvidence(result.data);
        const safeOrderStatus = (sanitizeProbeJson({ status: result.data.status }) as JsonObject).status;
        const blockedReason = result.data.status !== 'created' ? 'order_not_created'
          : !checkout ? 'checkout_origin_not_allowed'
            : financialEvidence === 'positive_payment_evidence' ? 'positive_payment_evidence'
              : financialEvidence === 'financial_activity' ? 'financial_activity_present'
              : financialEvidence === 'inconsistent' ? 'inconsistent_financial_evidence' : null;
        if (blockedReason) {
          stage = 'review_required'; access = undefined; payload = undefined;
          await record({ event: 'review_required', reason: blockedReason, orderId, orderStatus: safeOrderStatus,
            visualInspectionAllowed: false, financialEvidence });
          return { visualAllowed: false as const, financialEvidence, reason: blockedReason };
        }
        checkoutUrl = checkout;
        stage = 'created';
        await record({ event: 'checkout_visual_candidate', orderId, orderStatus: 'created', visualInspectionAllowed: true,
          financialEvidence, financialEvidenceComplete: financialEvidence === 'complete_unpaid' });
        return { visualAllowed: true as const, financialEvidence };
      });
    },
    authorizeVisualInspection(confirmation: string) {
      if (stage !== 'created' || !checkoutUrl || visualAuthorizationAttempted) {
        return Promise.reject(new Error('PROBE_VISUAL_INSPECTION_NOT_AVAILABLE'));
      }
      visualAuthorizationAttempted = true;
      if (confirmation !== AUTHORIZATION_VISUAL) {
        return Promise.reject(new Error('PROBE_VISUAL_AUTHORIZATION_REQUIRED'));
      }
      return guarded(async () => {
        diagnosticPhase = 'visual_authorization';
        live();
        const current = await input.loadAccess();
        if (current.applicationId !== access!.applicationId || current.revision !== access!.revision
          || current.expiresAt !== access!.expiresAt || current.sourcePayload !== access!.sourcePayload
          || current.authorization() !== access!.authorization()) throw new Error('PROBE_AUTHORIZATION_CHANGED');
        await record({ event: 'visual_inspection_authorized', orderId, orderStatus: 'created', visualOnly: true,
          financialEvidence });
        const url = checkoutUrl!;
        checkoutUrl = undefined;
        stage = 'visualized';
        diagnosticPhase = 'visualized';
        return url;
      });
    },
    authorizeTestPayment(confirmation: string) {
      if (stage !== 'created' || !checkoutUrl || confirmation !== AUTHORIZATION_TEST_PAYMENT) {
        return Promise.reject(new Error('PROBE_TEST_PAYMENT_NOT_AUTHORIZED'));
      }
      stage = 'payment_checkout';
      return guarded(async () => {
        diagnosticPhase = 'test_payment_checkout_authorization';
        live();
        const current = await input.loadAccess();
        if (current.applicationId !== access!.applicationId || current.revision !== access!.revision
          || current.expiresAt !== access!.expiresAt || current.sourcePayload !== access!.sourcePayload
          || current.authorization() !== access!.authorization()) throw new Error('PROBE_AUTHORIZATION_CHANGED');
        await record({ event: 'test_payment_authorized', orderId, orderStatus: 'created', testDataOnly: true,
          financialEvidenceBeforePayment: financialEvidence });
        const url = checkoutUrl!;
        checkoutUrl = undefined;
        return url;
      });
    },
    reconcileApprovedTestPayment() {
      if (stage !== 'payment_checkout') return Promise.reject(new Error('PROBE_TEST_PAYMENT_RECONCILIATION_NOT_AVAILABLE'));
      stage = 'payment_reconciling';
      return guarded(async () => {
        diagnosticPhase = 'approved_payment_get';
        const path = `/v1/orders/${encodeURIComponent(orderId!)}`;
        const result = await call('paymentReconcile', path);
        if (result.status !== 200) throw new Error('PROBE_PAYMENT_GET_FAILED');
        diagnosticPhase = 'approved_payment_identity_validation';
        validateOrder(result.data);
        const row = result.data, tx = isObjectRecord(row.transactions) ? row.transactions : null;
        const payments = tx && Array.isArray(tx.payments) ? tx.payments : null;
        const refunds = tx && Array.isArray(tx.refunds) ? tx.refunds : null;
        const chargebacks = tx && Array.isArray(tx.chargebacks) ? tx.chargebacks : null;
        const payment = payments?.length === 1 && isObjectRecord(payments[0]) ? payments[0] : null;
        const hasPaidAmount = payment !== null && Object.prototype.hasOwnProperty.call(payment, 'paid_amount');
        const hasAmount = payment !== null && Object.prototype.hasOwnProperty.call(payment, 'amount');
        const paymentAmountMatches = payment !== null && (hasPaidAmount
          ? payment.paid_amount === '7500.00' : payment.amount === '7500.00')
          && (!hasAmount || payment.amount === '7500.00');
        const approved = row.status === 'processed' && row.total_paid_amount === '7500.00'
          && refunds?.length === 0 && chargebacks?.length === 0
          && paymentAmountMatches
          && ['processed', 'approved'].includes(String(payment.status)) && payment.status_detail === 'accredited';
        const outcome = approved ? 'approved_test_payment_verified' : 'review_required_payment_not_verified';
        const safeOrderStatus = sanitizeProbeJson({ status: row.status, status_detail: row.status_detail }) as JsonObject;
        const safeTransaction = sanitizeProbeJson({ transactions: { payments: payment ? [payment] : [] } }) as JsonObject;
        const safePayments = object(safeTransaction.transactions).payments;
        const safePayment = Array.isArray(safePayments) && isObjectRecord(safePayments[0]) ? safePayments[0] : undefined;
        const safePaidAmount = sanitizeProbeJson({ total_paid_amount: row.total_paid_amount }) as JsonObject;
        diagnosticPhase = 'approved_payment_evidence_persist';
        await record({ event: outcome, orderId, identityVerified: true, testPaymentOnly: true,
          paymentEvidenceComplete: payments !== null && refunds !== null && chargebacks !== null
            && isValidPaidAmount(row.total_paid_amount),
          orderStatus: safeOrderStatus.status, orderStatusDetail: safeOrderStatus.status_detail,
          paymentCount: payments?.length ?? null, refundsCount: refunds?.length ?? null,
          chargebacksCount: chargebacks?.length ?? null, totalPaidAmount: safePaidAmount.total_paid_amount ?? null,
          paymentStatus: safePayment?.status ?? null, paymentStatusDetail: safePayment?.status_detail ?? null });
        finish();
        return outcome;
      });
    },
    reconcileAndClose() {
      if (stage !== 'created' && stage !== 'visualized') return Promise.reject(new Error('PROBE_RECONCILE_NOT_AVAILABLE'));
      stage = 'reconciling';
      return guarded(async () => {
        diagnosticPhase = 'unpaid_reconciliation_get';
        const path = `/v1/orders/${encodeURIComponent(orderId!)}`;
        const result = await call('reconcile', path);
        if (result.status !== 200) throw new Error();
        diagnosticPhase = 'unpaid_reconciliation_order_validation';
        validateOrder(result.data);
        diagnosticPhase = 'unpaid_evidence_classification';
        if (['canceled','cancelled','expired'].includes(String(result.data.status)) && unpaid(result.data)) {
          await record({ event: 'closed_unpaid_verified' }); finish(); return;
        }
        if (result.data.status !== 'created' || !unpaid(result.data)) {
          const tx = isObjectRecord(result.data.transactions) ? result.data.transactions : null;
          const evidenceComplete = tx !== null && ['payments', 'refunds', 'chargebacks'].every(key => Array.isArray(tx[key]))
            && typeof result.data.total_paid_amount === 'string';
          const safeStatus = sanitizeProbeJson({ status: result.data.status }) as JsonObject;
          await record({ event: 'review_required', reason: evidenceComplete
            ? 'payment_or_non_cancelable_state_no_automatic_refund' : 'incomplete_payment_evidence',
          orderStatus: safeStatus.status, paymentEvidenceComplete: evidenceComplete });
          finish(); return;
        }
        const canceled = await call('cancel', `${path}/cancel`, 'POST');
        if (canceled.status !== 200) throw new Error();
        validateOrder(canceled.data);
        const closed = await call('closure', path);
        if (closed.status !== 200) throw new Error();
        validateOrder(closed.data);
        if (!['canceled','cancelled','expired'].includes(String(closed.data.status)) || !unpaid(closed.data)) throw new Error();
        await record({ event: 'closed_unpaid_verified' }); finish();
      });
    },
    stop() { stage = 'stopped'; revoked = true; access = undefined; payload = undefined; checkoutUrl = undefined; },
  };
}
