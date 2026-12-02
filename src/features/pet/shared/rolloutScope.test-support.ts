import type { TestContext } from 'node:test';
import * as scope from './rolloutScope';

const projected = new WeakSet<TestContext>();
const matches = scope.isPetRolloutLocal;

/** Private SQL fixtures retain their random slugs: never rename or update a real pelu2. */
export function selectPrivateRolloutFixture(t: TestContext, localId: number): void {
  process.env.PET_FINANCIAL_PILOT_LOCAL_ID = String(localId);
  if (projected.has(t)) return;
  projected.add(t);
  t.mock.method(scope, 'isPetRolloutLocal', (local: Parameters<typeof matches>[0], env = process.env) => matches(
    local && local.id === scope.resolvePetRolloutLocalId(env) ? { ...local, slug: 'pelu2' } : local, env));
}
