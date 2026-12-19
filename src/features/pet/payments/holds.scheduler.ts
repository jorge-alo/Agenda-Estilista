import cron from "node-cron";
import { runPetHoldExpirationCycle } from "./holds";
import { resolvePetRolloutLocalId } from '../shared/rolloutScope';
import { isHistoricalRecoveryScope, type HistoricalRecoveryScope } from './financial.policy';

export const PET_HOLD_EXPIRATION_CRON = "*/30 * * * * *";
type Register = (expression: string, callback: () => Promise<void>, options: { timezone: string }) => { stop(): unknown };
/** Registration only. Never creates holds/payments or executes a cycle during startup. */
export function createPetHoldExpirationScheduler() {
  let registered: { stop(): void } | null = null;
  return function start(
    schedule: Register = cron.schedule,
    cycle: typeof runPetHoldExpirationCycle = runPetHoldExpirationCycle,
    env: Readonly<Record<string, string | undefined>> = process.env,
    history?:HistoricalRecoveryScope,
  ): { stop(): void } | null {
    const scopeEnv = { ...env };
    if (history?!isHistoricalRecoveryScope(history):resolvePetRolloutLocalId(scopeEnv)===null) return null;
    if (registered) return registered;
    let running = false, cursor = 0;
    const task = schedule(PET_HOLD_EXPIRATION_CRON, async () => {
      if (running) return;
      running = true;
      try { cursor = (await (history?cycle(cursor,undefined,scopeEnv,history):cycle(cursor,undefined,scopeEnv))).nextLocalId; }
      catch { console.error("PET hold expiration cycle failed", { class: "EXPIRATION_FAILURE" }); }
      finally { running = false; }
    }, { timezone: "UTC" });
    registered = { stop() { void task.stop(); registered = null; } };
    return registered;
  };
}
export const startPetHoldExpirationScheduler = createPetHoldExpirationScheduler();
