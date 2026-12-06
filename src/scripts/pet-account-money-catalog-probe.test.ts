import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProbeError, resolveProbeEnvironment, summarizeAccountMoney, validatePersistedScope,
  type AccountMoneyMethod, type PersistedScopeRow } from './pet-account-money-catalog-probe';

const baseEnv: Record<string, string | undefined> = {
  NODE_ENV: 'production',
  MP_DEPOSITS_ENVIRONMENT: 'production',
  MP_DEPOSITS_CLIENT_ID: '8675677566655000',
  PET_FINANCIAL_PILOT_LOCAL_ID: '8',
  PET_FINANCIAL_PILOT_BINDING_ID: '920',
  PET_FINANCIAL_PILOT_SELLER_ID: '3879746772',
  PET_FINANCIAL_PILOT_AMOUNT: '100.00',
  PET_FINANCIAL_PILOT_PAYMENT_METHOD_ID: 'account_money',
  PET_FINANCIAL_PILOT_PAYMENT_TYPE_ID: 'account_money',
  DB_HOST: 'db.internal',
  DB_PORT: '3306',
  DB_USER: 'user',
  DB_PASSWORD: 'secret',
  DB_NAME: 'agenda',
};
const method: AccountMoneyMethod = { id: 'account_money', type: 'account_money' };
const GATES = ['PET_FINANCIAL_LOCAL_EXECUTION_ENABLED', 'PET_FINANCIAL_LOCAL_QUERY_ENABLED',
  'PET_FINANCIAL_RECONCILIATION_ENABLED', 'PET_FINANCIAL_PILOT_CREATION_ENABLED'];

function probeCode(fn: () => unknown): string {
  try { fn(); } catch (error) { return error instanceof ProbeError ? error.code : 'UNEXPECTED'; }
  return 'NO_ERROR';
}

function row(overrides: Record<string, unknown> = {}): PersistedScopeRow {
  return { binding_id: 920, local_id: 8, account_id: 5, application_id: '8675677566655000',
    environment: 'production', seller_id: '3879746772', credential_revision: 1,
    scopes: 'read write offline_access', credential_state: 'ready',
    expires_at: '2027-05-28T04:11:46.000000Z', connected_by: 3, slug: 'pelu2',
    business_type: 'PET_GROOMING', ...overrides } as PersistedScopeRow;
}

function catalogue(overrides: Record<string, unknown> = {}): Record<string, unknown>[] {
  return [{ id: 'account_money', payment_type_id: 'account_money', status: 'active',
    min_allowed_amount: '0.00', max_allowed_amount: '1000.00', ...overrides }];
}

test('probe env: exact scope resolves from inherited variables', () => {
  const cfg = resolveProbeEnvironment(baseEnv);
  assert.equal(cfg.localId, 8);
  assert.equal(cfg.bindingId, 920);
  assert.equal(cfg.sellerId, '3879746772');
  assert.equal(cfg.applicationId, '8675677566655000');
  assert.equal(cfg.amount, '100.00');
  assert.deepEqual(cfg.method, { id: 'account_money', type: 'account_money' });
  assert.equal(cfg.db.port, 3306);
});

test('probe env: every relevant financial gate must be OFF', () => {
  for (const gate of GATES) {
    assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, [gate]: 'true' })), 'PROBE_GATE_ENABLED');
    assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, [gate]: 'false' })), 'NO_ERROR');
  }
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, PET_FINANCIAL_PROFILE: 'local_test' })), 'PROBE_GATE_ENABLED');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, PET_FINANCIAL_PROFILE: 'unknown' })), 'PROBE_CONFIG_INVALID');
});

test('probe env: production app/environment and pilot ids fail closed', () => {
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, NODE_ENV: 'development' })), 'PROBE_CONFIG_INVALID');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, MP_DEPOSITS_ENVIRONMENT: 'test' })), 'PROBE_APP_ENV_MISMATCH');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, MP_DEPOSITS_CLIENT_ID: '0' })), 'PROBE_APP_ENV_MISMATCH');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, MP_DEPOSITS_LOCAL_SANDBOX: 'true' })), 'PROBE_CONFIG_INVALID');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, PET_FINANCIAL_PILOT_LOCAL_ID: '0' })), 'PROBE_CONFIG_INVALID');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, PET_FINANCIAL_PILOT_LOCAL_ID: '8.0' })), 'PROBE_CONFIG_INVALID');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, PET_FINANCIAL_PILOT_BINDING_ID: undefined })), 'PROBE_CONFIG_INVALID');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, PET_FINANCIAL_PILOT_SELLER_ID: '0' })), 'PROBE_SELLER_MISMATCH');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, PET_FINANCIAL_PILOT_AMOUNT: '0.00' })), 'PROBE_CONFIG_INVALID');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, PET_FINANCIAL_PILOT_AMOUNT: '100' })), 'PROBE_CONFIG_INVALID');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, PET_FINANCIAL_PILOT_PAYMENT_METHOD_ID: 'visa' })), 'PROBE_CONFIG_INVALID');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, DB_PASSWORD: undefined })), 'PROBE_CONFIG_INVALID');
});

test('persisted scope: exact local, binding, seller, application and environment match', () => {
  const cfg = resolveProbeEnvironment(baseEnv);
  assert.doesNotThrow(() => validatePersistedScope(row(), cfg));
  assert.equal(probeCode(() => validatePersistedScope(row({ binding_id: 1 }), cfg)), 'PROBE_BINDING_MISMATCH');
  assert.equal(probeCode(() => validatePersistedScope(row({ local_id: 9 }), cfg)), 'PROBE_LOCAL_MISMATCH');
  assert.equal(probeCode(() => validatePersistedScope(row({ slug: 'otro' }), cfg)), 'PROBE_LOCAL_MISMATCH');
  assert.equal(probeCode(() => validatePersistedScope(row({ business_type: 'BEAUTY' }), cfg)), 'PROBE_LOCAL_MISMATCH');
  assert.equal(probeCode(() => validatePersistedScope(row({ application_id: '1' }), cfg)), 'PROBE_APP_ENV_MISMATCH');
  assert.equal(probeCode(() => validatePersistedScope(row({ environment: 'test' }), cfg)), 'PROBE_APP_ENV_MISMATCH');
  assert.equal(probeCode(() => validatePersistedScope(row({ seller_id: '1' }), cfg)), 'PROBE_SELLER_MISMATCH');
  assert.equal(probeCode(() => validatePersistedScope(row({ credential_state: 'refreshing' }), cfg)), 'PROBE_CREDENTIAL_UNAVAILABLE');
  assert.equal(probeCode(() => validatePersistedScope(row({ scopes: 'read' }), cfg)), 'PROBE_CREDENTIAL_UNAVAILABLE');
  assert.equal(probeCode(() => validatePersistedScope(row({ connected_by: 0 }), cfg)), 'PROBE_SCOPE_MISMATCH');
});

test('catalogue: active account_money with amount within limits is the only success', () => {
  const summary = summarizeAccountMoney(catalogue({ processing_modes: ['aggregator'], additional_info_needed: ['x'] }), method, '100.00');
  assert.equal(summary.conclusion, 'catalogue_signal_ok');
  assert.equal(summary.accountMoneyPresent, true);
  assert.equal(summary.accountMoneyCount, 1);
  assert.equal(summary.amountWithinLimits, true);
  assert.equal(summary.status, 'active');
  assert.equal(summary.paymentTypeId, 'account_money');
  assert.deepEqual(summary.processingModes, ['aggregator']);
});

test('catalogue: absent, ambiguous, inactive, wrong type and limits are not success', () => {
  assert.equal(summarizeAccountMoney([], method, '100.00').conclusion, 'not_verified_absent');
  assert.equal(summarizeAccountMoney([...catalogue(), ...catalogue()], method, '100.00').conclusion, 'not_verified_ambiguous');
  assert.equal(summarizeAccountMoney(catalogue({ status: 'inactive' }), method, '100.00').conclusion, 'not_verified_inactive');
  assert.equal(summarizeAccountMoney(catalogue({ payment_type_id: 'credit_card' }), method, '100.00').conclusion, 'not_verified_type');
  assert.equal(summarizeAccountMoney(catalogue({ max_allowed_amount: '50.00' }), method, '100.00').conclusion, 'not_verified_limits');
  assert.equal(summarizeAccountMoney(catalogue({ min_allowed_amount: '200.00' }), method, '100.00').conclusion, 'not_verified_limits');
  assert.equal(summarizeAccountMoney(catalogue({ min_allowed_amount: '500.00', max_allowed_amount: '100.00' }), method, '100.00').conclusion, 'not_verified_limits');
  assert.equal(summarizeAccountMoney(catalogue({ min_allowed_amount: 'abc' }), method, '100.00').conclusion, 'not_verified_limits');
  assert.equal(summarizeAccountMoney(catalogue({ min_allowed_amount: undefined }), method, '100.00').conclusion, 'not_verified_limits');
});

test('catalogue: numeric limits and sanitized arrays are handled without inventing unlimited', () => {
  const summary = summarizeAccountMoney(catalogue({ min_allowed_amount: 0, max_allowed_amount: 1000,
    processing_modes: Array.from({ length: 12 }, (_, index) => `m${index}`), additional_info_needed: [1, 'x'] }), method, '100.00');
  assert.equal(summary.amountWithinLimits, true);
  assert.equal(summary.minAllowedAmount, '0');
  assert.equal(summary.maxAllowedAmount, '1000');
  assert.equal(summary.processingModes?.length, 10);
  assert.equal(summary.additionalInfoNeeded, null);
});

test('catalogue: malformed catalogue is rejected', () => {
  assert.equal(probeCode(() => summarizeAccountMoney({}, method, '100.00')), 'PROBE_CATALOGUE_INVALID');
  assert.equal(probeCode(() => summarizeAccountMoney(new Array(1001).fill({}), method, '100.00')), 'PROBE_CATALOGUE_INVALID');
});
