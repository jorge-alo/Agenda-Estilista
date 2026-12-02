import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'mysql2/promise';
import { createPetFinancialRuntime } from './financial.runtime';
import { PetFinancialConfigurationError, resolvePetFinancialPolicy } from './financial.policy';

function local() {
  return { NODE_ENV: 'development', MP_DEPOSITS_LOCAL_SANDBOX: 'true', DB_HOST: '127.0.0.1', DB_PORT: '3307',
    DB_NAME: 'agenda_db', MP_DEPOSITS_CLIENT_ID: '123', MP_DEPOSITS_ENVIRONMENT: 'production',
    PET_FINANCIAL_PROFILE: 'local_test', PET_FINANCIAL_LOCAL_ID: '10', PET_FINANCIAL_LOCAL_BINDING_ID: '20',
    PET_FINANCIAL_LOCAL_SELLER_ID: '321' };
}

test('financial policy: absent/disabled has no config, credential, DB or transport work', () => {
  assert.deepEqual(resolvePetFinancialPolicy({}), { profile: 'disabled', executionEnabled:false, creationEnabled: false });
  const db = { query() { throw new Error('DB_FORBIDDEN'); }, getConnection() { throw new Error('DB_FORBIDDEN'); } } as unknown as Pick<Pool, 'query' | 'getConnection'>;
  assert.equal(createPetFinancialRuntime({ db, env: {}, fetchImpl: async () => { throw new Error('NETWORK_FORBIDDEN'); } }), null);
});

test('financial policy: explicit local scope is immutable and never opens creation', () => {
  const env = local(), policy = resolvePetFinancialPolicy(env);
  env.PET_FINANCIAL_LOCAL_ID = '999';
  assert.equal(policy.profile, 'local_test');
  assert.deepEqual(policy.scope, { applicationId: '123', environment: 'production', local: { localId: 10, bindingId: 20, sellerId: '321' } });
  assert.equal(policy.creationEnabled, false);
  assert.ok(Object.isFrozen(policy) && Object.isFrozen(policy.scope) && Object.isFrozen(policy.scope.local));
});

test('financial policy: local rejects incomplete IDs, remote DB, non-sandbox credentials and scheduler activation', () => {
  const invalid: Record<string, string | undefined>[] = [
    { NODE_ENV: 'production' }, { MP_DEPOSITS_LOCAL_SANDBOX: 'false' }, { DB_HOST: 'remote.invalid' },
    { DB_PORT: '3306' }, { DB_NAME: 'other' }, { MP_DEPOSITS_ENVIRONMENT: 'test' }, { MP_DEPOSITS_CLIENT_ID: '' },
    { PET_FINANCIAL_LOCAL_ID: undefined }, { PET_FINANCIAL_LOCAL_BINDING_ID: undefined }, { PET_FINANCIAL_LOCAL_SELLER_ID: undefined },
    { PET_FINANCIAL_LOCAL_ID: '0' }, { PET_FINANCIAL_LOCAL_ID: '01' }, { PET_FINANCIAL_LOCAL_BINDING_ID: '1e2' },
    { PET_FINANCIAL_LOCAL_BINDING_ID: '9007199254740992' }, { PET_FINANCIAL_LOCAL_SELLER_ID: 'test_user' },
    { PET_FINANCIAL_RECONCILIATION_ENABLED: 'true' }, { PET_FINANCIAL_PROFILE: 'unknown' },
  ];
  for (const patch of invalid) assert.throws(() => resolvePetFinancialPolicy({ ...local(), ...patch }), PetFinancialConfigurationError);
});

test('financial policy: legacy production reconciliation opt-in is scoped and creation remains closed', () => {
  const env = { NODE_ENV: 'production', PET_FINANCIAL_RECONCILIATION_ENABLED: 'true',
    MP_DEPOSITS_CLIENT_ID: '123', MP_DEPOSITS_ENVIRONMENT: 'production' };
  assert.deepEqual(resolvePetFinancialPolicy(env), { profile: 'reconciliation', executionEnabled:true, creationEnabled: false,
    scope: { applicationId: '123', environment: 'production' } });
  for (const patch of [{ NODE_ENV: 'development' }, { MP_DEPOSITS_LOCAL_SANDBOX: 'true' }, { PET_FINANCIAL_PROFILE: 'disabled' }]) {
    assert.throws(() => resolvePetFinancialPolicy({ ...env, ...patch }), PetFinancialConfigurationError);
  }
  assert.throws(() => resolvePetFinancialPolicy({ ...env, PET_FINANCIAL_PROFILE: 'reconciliation',
    PET_FINANCIAL_RECONCILIATION_ENABLED: 'false' }), PetFinancialConfigurationError);
});
