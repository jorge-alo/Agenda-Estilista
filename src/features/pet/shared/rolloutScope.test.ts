import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PoolConnection } from 'mysql2/promise';
import { isPetRolloutLocal, readPetRolloutLocal, resolvePetRolloutLocalId } from './rolloutScope';

const local = { id: 7, slug: 'pelu2', business_type: 'PET_GROOMING' };
test('rollout: missing/noncanonical/out-of-range IDs cannot enroll any local', () => {
  for (const value of [undefined, '', '0', '-1', '07', ' 7', '7 ', '7.0', '7e0', '2147483648', 'NaN']) {
    const env = { PET_FINANCIAL_PILOT_LOCAL_ID: value };
    assert.equal(resolvePetRolloutLocalId(env), null);
    assert.equal(isPetRolloutLocal(local, env), false);
  }
});
test('rollout: persisted ID, exact slug and PET vertical must all match; no financial manifest is required', () => {
  const env = { PET_FINANCIAL_PILOT_LOCAL_ID: '7', PET_FINANCIAL_PROFILE: 'disabled' };
  assert.equal(isPetRolloutLocal(local, env), true);
  for (const row of [null, { ...local, id: 8 }, { ...local, slug: 'other' }, { ...local, slug: 'Pelu2' },
    { ...local, business_type: 'BEAUTY' }]) assert.equal(isPetRolloutLocal(row, env), false);
});
test('rollout: lookup skips all other IDs and returns only persisted identity for the selected ID', async () => {
  const calls: unknown[] = [];
  const reader = { query: async (sql: string, values: unknown[]) => {
    calls.push({ sql, values }); return [[local], []];
  } } as unknown as Pick<PoolConnection, 'query'>;
  assert.equal(await readPetRolloutLocal(reader, 7, {}), null);
  assert.equal(await readPetRolloutLocal(reader, 8, { PET_FINANCIAL_PILOT_LOCAL_ID: '7' }), null);
  assert.equal(calls.length, 0);
  assert.deepEqual(await readPetRolloutLocal(reader, 7, { PET_FINANCIAL_PILOT_LOCAL_ID: '7' }), local);
  assert.deepEqual(calls, [{ sql: 'SELECT id, slug, business_type FROM locales WHERE id = ?', values: [7] }]);
});
