import cron from "node-cron";
import { runPetHoldExpirationCycle } from "./holds";

export const PET_HOLD_EXPIRATION_CRON = "*/30 * * * * *";
type Register = (expression: string, callback: () => Promise<void>, options: { timezone: string }) => { stop(): unknown };
let registered: { stop(): void } | null = null;

/** Registration only. Never creates holds/payments or executes a cycle during startup. */
export function startPetHoldExpirationScheduler(
  schedule: Register = cron.schedule,
  cycle: typeof runPetHoldExpirationCycle = runPetHoldExpirationCycle,
): { stop(): void } {
  if (registered) return registered;
  let running = false, cursor = 0;
  const task = schedule(PET_HOLD_EXPIRATION_CRON, async () => {
    if (running) return;
    running = true;
    try { cursor = (await cycle(cursor)).nextLocalId; }
    catch { console.error("PET hold expiration cycle failed", { class: "EXPIRATION_FAILURE" }); }
    finally { running = false; }
  }, { timezone: "UTC" });
  registered = { stop() { void task.stop(); registered = null; } };
  return registered;
}
