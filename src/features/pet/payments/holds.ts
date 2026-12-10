import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { pool } from "../../../config/db";
import { isPetRolloutLocal, readPetRolloutLocal, resolvePetRolloutLocalId } from '../shared/rolloutScope';
import { preserveJournalRetryAfter, prioritizeReconcile } from './orders.schedule';

type Reader = Pick<Pool, "query"> | Pick<PoolConnection, "query">;
type Database = Pick<Pool, "query" | "getConnection">;
export type PetHoldClock = (reader: Reader) => Promise<string>;
const CLOCK = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/;
export const PET_HOLD_BATCH = 100;
type Environment = Readonly<Record<string, string | undefined>>;

export class PetHoldIntegrityError extends Error {
  constructor() { super("PET_HOLD_INTEGRITY_INVALID"); }
}

// Aliases are fixed, never supplied by an HTTP caller. Expiry is checked separately.
const COHERENT_HOLD = `t.estilista_id IS NULL AND t.pet_deposit_expires_at IS NOT NULL
  AND o.id IS NOT NULL AND o.deposit_required=1 AND o.expires_at IS NOT NULL
  AND t.pet_deposit_expires_at=o.expires_at`;

export async function readPetHoldClock(reader: Reader): Promise<string> {
  const [rows] = await reader.query<(RowDataPacket & { clock: string })[]>(
    "SELECT DATE_FORMAT(UTC_TIMESTAMP(3),'%Y-%m-%d %H:%i:%s.%f') AS clock");
  const value = rows[0]?.clock;
  if (typeof value !== "string" || !CLOCK.test(value)) throw new PetHoldIntegrityError();
  return value;
}

/** Read-only and tenant scoped, including neighbors outside the candidate date. */
export async function assertPetHoldIntegrity(reader: Reader, localId: number): Promise<void> {
  if (!isPetRolloutLocal(await readPetRolloutLocal(reader, localId))) return;
  const [invalid] = await reader.query<RowDataPacket[]>(
    `SELECT t.id FROM turnos t LEFT JOIN pet_booking_operations o ON o.turno_id=t.id AND o.local_id=t.local_id
     WHERE t.local_id=? AND t.mascota_id IS NOT NULL AND t.estado='pendiente_pago'
       AND NOT (${COHERENT_HOLD}) LIMIT 1`, [localId]);
  if (invalid.length) throw new PetHoldIntegrityError();
}

interface HoldRow extends RowDataPacket {
  id: string; expires: string; checkout_state: string; exposed: number; money: number;
  review_reason: string | null;
}

async function lockHold(connection: PoolConnection, localId: number, turnoId: number): Promise<HoldRow> {
  // Caller already holds local X then this turno X. Never resolve credentials here.
  const [rows] = await connection.query<(HoldRow & { coherent: number })[]>(
    `SELECT o.id,DATE_FORMAT(o.expires_at,'%Y-%m-%d %H:%i:%s.%f') AS expires,o.checkout_state,
       (o.create_admitted_at IS NOT NULL OR o.order_id IS NOT NULL) AS exposed,
       (o.accredited_amount>o.refunded_amount) AS money,o.review_reason,
       (${COHERENT_HOLD}) AS coherent
     FROM pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
     WHERE o.local_id=? AND o.turno_id=? AND t.estado='pendiente_pago' FOR UPDATE`, [localId, turnoId]);
  if (rows.length !== 1 || rows[0].coherent !== 1 || !CLOCK.test(rows[0].expires)) throw new PetHoldIntegrityError();
  return rows[0];
}

async function closeHold(
  connection: PoolConnection, localId: number, turnoId: number, hold: HoldRow,
  reason: "expired" | "admin", now: string,
): Promise<void> {
  const [updated] = await connection.query<ResultSetHeader>(
    `UPDATE turnos SET estado='cancelado' WHERE id=? AND local_id=? AND mascota_id IS NOT NULL
       AND estilista_id IS NULL AND estado='pendiente_pago'`, [turnoId, localId]);
  if (updated.affectedRows !== 1) throw new PetHoldIntegrityError();
  const noDispatch = hold.exposed === 0 && hold.checkout_state === "prepared";
  if (hold.exposed === 1) await preserveJournalRetryAfter(connection,localId,hold.id);
  const moneyReason = reason === "expired" ? "PAYMENT_LATE" : "PAYMENT_WITHOUT_ACTIVE_RESERVATION";
  const reviewReason = hold.money === 1
    ? (["DISPUTED", "FINANCIAL_MISMATCH"].includes(hold.review_reason ?? "") ? hold.review_reason : moneyReason)
    : hold.review_reason;
  const newMoneyReview = hold.money === 1 && reviewReason !== hold.review_reason;
  await connection.query(
    `UPDATE pet_booking_operations SET cancellation_reason=?,
       checkout_state=IF(?,'rejected',checkout_state),
       next_reconcile_at=IF(?,NULL,${prioritizeReconcile}),reconcile_generation=reconcile_generation+1,
       requires_review=IF(?,1,requires_review),review_reason=?,
       review_opened_at=IF(?,IF(?,CAST(? AS DATETIME(3)),COALESCE(review_opened_at,CAST(? AS DATETIME(3)))),review_opened_at),
       review_acknowledged_at=IF(?,NULL,review_acknowledged_at),review_actor_user_id=IF(?,NULL,review_actor_user_id),
       review_resolved_at=IF(?,NULL,review_resolved_at),
       updated_at=CAST(? AS DATETIME(3)),version=version+1 WHERE id=? AND local_id=? AND turno_id=?`,
     [reason, noDispatch, noDispatch, hold.money, reviewReason, hold.money, newMoneyReview, now, now,
      newMoneyReview, newMoneyReview, newMoneyReview, now, hold.id, localId, turnoId]);
  // Financial state, evidence, original receiver, key, deadline and existing I/O claim stay unchanged.
}

/** Caller owns local X and a transaction. Materializes a bounded page, no HTTP. */
export async function expirePetHoldsLocked(
  connection: PoolConnection, localId: number, clock: PetHoldClock = readPetHoldClock,
  env: Environment = process.env,
): Promise<number> {
  // A locking read does not pin a catalog snapshot; callers already own local X.
  if (!isPetRolloutLocal(await readPetRolloutLocal(connection, localId, env, true), env)) return 0;
  const snapshot = await clock(connection);
  if (!CLOCK.test(snapshot)) throw new PetHoldIntegrityError();
  const [turnos] = await connection.query<(RowDataPacket & { id: number })[]>(
    `SELECT id FROM turnos WHERE local_id=? AND mascota_id IS NOT NULL AND estilista_id IS NULL
       AND estado='pendiente_pago' AND (pet_deposit_expires_at IS NULL OR pet_deposit_expires_at<=CAST(? AS DATETIME(3)))
     ORDER BY pet_deposit_expires_at,id LIMIT ${PET_HOLD_BATCH} FOR UPDATE`, [localId, snapshot]);
  let expired = 0;
  for (const turno of turnos) {
    const hold = await lockHold(connection, localId, turno.id);
    // Re-read DB time AFTER both row locks. Fixed-width UTC strings have chronological ordering.
    const now = await clock(connection);
    if (!CLOCK.test(now)) throw new PetHoldIntegrityError();
    if (now < hold.expires) continue;
    await closeHold(connection, localId, turno.id, hold, "expired", now);
    expired++;
  }
  return expired;
}

/** Caller owns local X then pending turno X; an already-expired hold records expiry, not admin. */
export async function cancelPendingPetHoldLocked(
  connection: PoolConnection, localId: number, turnoId: number, clock: PetHoldClock = readPetHoldClock,
): Promise<void> {
  if (!isPetRolloutLocal(await readPetRolloutLocal(connection, localId, process.env, true))) throw new PetHoldIntegrityError();
  const hold = await lockHold(connection, localId, turnoId);
  const now = await clock(connection);
  if (!CLOCK.test(now)) throw new PetHoldIntegrityError();
  await closeHold(connection, localId, turnoId, hold, now >= hold.expires ? "expired" : "admin", now);
}

export async function expirePetHoldsForLocal(
  localId: number, db: Database = pool, clock: PetHoldClock = readPetHoldClock,
  env: Environment = process.env,
): Promise<number> {
  if (!Number.isSafeInteger(localId) || localId < 1) throw new PetHoldIntegrityError();
  if (localId !== resolvePetRolloutLocalId(env)) return 0;
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const local = await readPetRolloutLocal(connection, localId, env, true);
    const expired = isPetRolloutLocal(local, env) ? await expirePetHoldsLocked(connection, localId, clock, env) : 0;
    await connection.commit();
    return expired;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
}

/** One configured local only, including when inactive. Cursor/result kept for scheduler compatibility. */
export async function runPetHoldExpirationCycle(afterLocalId = 0, db: Database = pool, env: Environment = process.env) {
  if (!Number.isSafeInteger(afterLocalId) || afterLocalId < 0) throw new PetHoldIntegrityError();
  const localId = resolvePetRolloutLocalId(env);
  if (localId === null || !isPetRolloutLocal(await readPetRolloutLocal(db, localId, env), env)) {
    return { expired: 0, errors: 0, nextLocalId: 0 };
  }
  const [locals] = await db.query<(RowDataPacket & { local_id: number })[]>(
    `SELECT DISTINCT t.local_id FROM turnos t
     WHERE t.local_id=? AND t.mascota_id IS NOT NULL AND t.estado='pendiente_pago'
        AND (t.pet_deposit_expires_at IS NULL OR t.pet_deposit_expires_at<=UTC_TIMESTAMP(3))
     LIMIT 1`, [localId]);
  let expired = 0, errors = 0, nextLocalId = 0;
  for (const local of locals) {
    nextLocalId = local.local_id;
    try { expired += await expirePetHoldsForLocal(local.local_id, db, readPetHoldClock, env); }
    catch { errors++; console.warn("PET hold expiration local failed", { localId: local.local_id, class: "LOCAL_EXPIRATION_FAILURE" }); }
  }
  return { expired, errors, nextLocalId };
}
