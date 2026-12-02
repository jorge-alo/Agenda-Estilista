import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import * as holds from "./holds";
import { startPetHoldExpirationScheduler, PET_HOLD_EXPIRATION_CRON } from "./holds.scheduler";
import { cancelarTurnoPet, completarTurnoPet, obtenerDisponibilidadReprogramarTurnoPet } from "../turnos/turnos.service";
import { selectPrivateRolloutFixture } from '../shared/rolloutScope.test-support';
import {
  FECHA, admin, adminSlots, body, call, counts, deferred, existing, fixture as rawFixture, highDemand, instrument,
  logs, pool, post, publicSlots, q, record, rejected, reschedule, useBookingHarness, waitForLock,
  watchdog, type Fixture,
} from "../publicBooking/publicBooking.turnos.test-support";

useBookingHarness("pet-holds");
const accountIds: number[] = [];
let currentTest: TestContext;
async function fixture() {
  const f = await rawFixture();
  selectPrivateRolloutFixture(currentTest, f.localId);
  return f;
}
beforeEach(t => {
  if (!("mock" in t)) throw new Error("HOLD_MOCKS_UNAVAILABLE");
  currentTest = t;
  Object.assign(process.env, { NODE_ENV: 'test', PET_FINANCIAL_PROFILE: 'disabled', PET_BOOKING_MODE: 'pilot_compatible',
    PET_FINANCIAL_LOCAL_EXECUTION_ENABLED: 'false', PET_FINANCIAL_LOCAL_QUERY_ENABLED: 'false',
    PET_FINANCIAL_RECONCILIATION_ENABLED: 'false', PET_FINANCIAL_PILOT_CREATION_ENABLED: 'false' });
  delete process.env.PET_FINANCIAL_PILOT_LOCAL_ID;
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(new URL(input instanceof Request ? input.url : String(input)).hostname, "127.0.0.1");
    return realFetch(input, init);
  });
});
afterEach(async () => {
  for (const id of accountIds.splice(0)) {
    await q("DELETE FROM pet_booking_operations WHERE account_id=?", [id]);
    await q("DELETE FROM mp_oauth_bindings WHERE account_id=?", [id]);
    await q("DELETE FROM mp_oauth_accounts WHERE id=?", [id]);
  }
});

interface HoldFixture { turnoId: number; operationId: string; expires: string; created: string }
async function seedHold(f: Fixture, opts: {
  seconds?: number; fecha?: string; hora?: string; fin?: string; high?: 0 | 1;
  exposed?: boolean; paid?: boolean; claim?: boolean;
} = {}): Promise<HoldFixture> {
  const app = `${Date.now()}${Math.floor(Math.random() * 100000)}`;
  const account = await q<ResultSetHeader>(
    `INSERT INTO mp_oauth_accounts(application_id,environment,seller_id,credentials_ciphertext,scopes,credential_revision,credential_updated_at,expires_at,created_at)
     VALUES (?,'production','123','FIXTURE_NO_TOKEN','read write offline_access',1,UTC_TIMESTAMP(3),TIMESTAMPADD(DAY,1,UTC_TIMESTAMP(3)),UTC_TIMESTAMP(3))`, [app]);
  accountIds.push(account.insertId);
  const binding = await q<ResultSetHeader>(
    "INSERT INTO mp_oauth_bindings(local_id,account_id,application_id,environment,connected_by,connected_at) VALUES (?,?,?,'production',1,UTC_TIMESTAMP(3))",
    [f.localId, account.insertId, app]);
  const [time] = await q<(RowDataPacket & { created: string; expires: string })[]>(
    `SELECT DATE_FORMAT(TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)),'%Y-%m-%d %H:%i:%s.%f') AS created,
       DATE_FORMAT(TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)),'%Y-%m-%d %H:%i:%s.%f') AS expires`,
    [(opts.seconds ?? 300) - 900, opts.seconds ?? 300]);
  const turno = await q<ResultSetHeader>(
    `INSERT INTO turnos(local_id,fecha,hora,hora_fin,estilista_id,mascota_id,cliente_id,cliente_nombre,cliente_telefono,
       servicio_id,servicio_nombre_snapshot,duracion_servicio_snapshot,alta_exigencia_snapshot,estado,pet_deposit_expires_at)
     VALUES (?,?,?,?,NULL,?,?,'Hold fixture','1123452000',?,'Hold service',60,?,'pendiente_pago',CAST(? AS DATETIME(3)))`,
    [f.localId, opts.fecha ?? FECHA, opts.hora ?? "10:00", opts.fin ?? "11:00", f.mascotaId, f.clienteId, f.servicioId, opts.high ?? 0, time.expires]);
  const operationId = randomUUID(), exposed = opts.exposed === true || opts.paid === true;
  await q(
    `INSERT INTO pet_booking_operations(id,local_id,turno_id,cliente_original_id,request_key,request_payload_hash,
       deposit_required,amount,currency,created_at,updated_at,expires_at,application_id,environment,account_id,binding_id,
       seller_id,external_reference,mp_idempotency_key,order_payload,order_payload_hash,checkout_state,payment_state,
       create_admitted_at,order_id,accredited_amount,financial_evidence,claim_id,claim_action,claim_expires_at)
     VALUES (?,?,?,?,?,?,1,'1.00','ARS',CAST(? AS DATETIME(3)),CAST(? AS DATETIME(3)),CAST(? AS DATETIME(3)),?,'production',?,?,'123',?,?,?, ?,?,?,
       ?,?,?,?, ?,?,?)`,
    [operationId, f.localId, turno.insertId, f.clienteId, randomUUID(), Buffer.alloc(32), time.created, time.created, time.expires,
      app, account.insertId, binding.insertId, randomUUID(), randomUUID(), '{"fixture":true}', Buffer.alloc(32),
      exposed ? "ready" : "prepared", opts.paid ? "paid" : exposed ? "pending" : "none",
      exposed ? time.created : null, exposed ? `ORD_FIXTURE_${randomUUID()}` : null, opts.paid ? "1.00" : "0.00",
      opts.paid ? '{"fixture":true,"accredited":"1.00"}' : null,
      opts.claim ? randomUUID() : null, opts.claim ? "create" : null, opts.claim ? time.expires : null]);
  return { turnoId: turno.insertId, operationId, expires: time.expires, created: time.created };
}
async function state(f: Fixture, h: HoldFixture) {
  const [row] = await q<RowDataPacket[]>(
    `SELECT t.estado,o.cancellation_reason,o.checkout_state,o.payment_state,o.accredited_amount,o.refunded_amount,
       o.order_id,o.claim_id,o.claim_action,o.create_admitted_at,o.financial_evidence,o.requires_review,o.review_reason,
       o.next_reconcile_at,o.reconcile_generation,o.version,o.request_key,o.request_payload_hash,
       o.review_opened_at,o.review_acknowledged_at,o.review_actor_user_id,o.review_resolved_at,
       DATE_FORMAT(o.expires_at,'%Y-%m-%d %H:%i:%s.%f') AS expires
     FROM turnos t JOIN pet_booking_operations o ON o.turno_id=t.id AND o.local_id=t.local_id
     WHERE t.local_id=? AND t.id=? AND o.id=?`, [f.localId, h.turnoId, h.operationId]);
  return row;
}
function starts(result: Awaited<ReturnType<typeof publicSlots>>) {
  assert.equal(result.status, 200);
  return (record(result).slots as Array<{ horaInicio: string }>).map(slot => slot.horaInicio);
}
function rejectedAdmin(result: Awaited<ReturnType<typeof admin>>, code: string) {
  assert.equal(result.status, 409);
  assert.equal(record(result).code, code);
  assert.equal(typeof record(result).error, "string");
}
async function otherPet(f: Fixture, high = false) {
  const pet = await q<ResultSetHeader>(
    "INSERT INTO mascotas(local_id,nombre,activo,reserva_online_habilitada,alta_exigencia) VALUES (?,'Hold other',1,1,?)", [f.localId, high ? 1 : 0]);
  await q("INSERT INTO mascota_clientes(local_id,mascota_id,cliente_id) VALUES (?,?,?)", [f.localId, pet.insertId, f.clienteId]);
  await q("INSERT INTO mascota_servicios(local_id,mascota_id,servicio_id,duracion_minutos) VALUES (?,?,?,60)", [f.localId, pet.insertId, f.servicioId]);
  return { ...f, mascotaId: pet.insertId };
}
async function waitExpiry(f: Fixture, h: HoldFixture) {
  await watchdog((async () => {
    for (;;) {
      const [row] = await q<RowDataPacket[]>("SELECT pet_deposit_expires_at<=UTC_TIMESTAMP(3) AS expired FROM turnos WHERE id=? AND local_id=?", [h.turnoId, f.localId]);
      if (row.expired === 1) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  })());
}

test("retención vigente ocupa una plaza, impide misma mascota y permite normal/alta según motor existente", async () => {
  const f = await fixture();
  await q("UPDATE locales SET pet_concurrent_capacity=2 WHERE id=?", [f.localId]);
  const other = await otherPet(f), third = await otherPet(f);
  await seedHold(f);
  assert.equal(starts(await publicSlots(f)).includes("10:00"), false);
  assert.equal(starts(await publicSlots(other)).includes("10:00"), true);
  assert.equal((await admin(other)).status, 201);
  assert.equal(starts(await adminSlots(third)).includes("10:00"), false);
  rejected(await post(third), 409, "PET_SLOT_UNAVAILABLE");
});

test("retención alta/alta no convive; una mascota normal sí usa la plaza restante", async () => {
  const f = await fixture();
  await q("UPDATE locales SET pet_concurrent_capacity=3 WHERE id=?", [f.localId]);
  await highDemand(f, "MIN_GAP", 30);
  const high = await otherPet(f, true), normal = await otherPet(f);
  await seedHold(f, { high: 1 });
  assert.equal(starts(await publicSlots(high)).includes("10:00"), false);
  assert.equal(starts(await publicSlots(normal)).includes("10:00"), true);
  rejectedAdmin(await admin(high), "PET_SLOT_UNAVAILABLE");
});

for (const rule of ["MIN_GAP", "MAX_PER_DAY"] as const) {
  test(`${rule}: pendiente vigente cuenta y al deadline libera reglas/ocupación sin barrido ni escrituras`, async t => {
    const f = await fixture();
    await highDemand(f, rule, rule === "MIN_GAP" ? 30 : 1);
    const h = await seedHold(f, { hora: "08:00", fin: "09:00", high: 1 });
    const before = starts(await publicSlots(f));
    if (rule === "MAX_PER_DAY") assert.equal(before.length, 0);
    else assert.equal(before.includes("09:00"), false);
    t.mock.method(holds, "readPetHoldClock", async () => h.expires);
    assert.equal(starts(await publicSlots(f)).includes("09:00"), true);
    assert.equal((await state(f, h)).estado, "pendiente_pago");
    assert.equal(Number((await state(f, h)).version), 1);
  });
}

for (const side of ["anterior", "posterior"] as const) {
  test(`MIN_GAP ${side}: excluye vecino vencido ANTES del LIMIT y conserva el siguiente vecino válido`, async () => {
    const f = await fixture();
    await highDemand(f, "MIN_GAP", side === "anterior" ? 2100 : 2220);
    if (side === "anterior") {
      await seedHold(f, { fecha: "2099-10-18", hora: "22:00", fin: "23:00", high: 1 });
      await seedHold(f, { fecha: "2099-10-19", hora: "23:00", fin: "23:30", high: 1, seconds: -1 });
    } else {
      await seedHold(f, { fecha: "2099-10-22", hora: "00:00", fin: "01:00", high: 1 });
      await seedHold(f, { fecha: "2099-10-21", hora: "00:00", fin: "01:00", high: 1, seconds: -1 });
    }
    const available = starts(await publicSlots(f));
    assert.equal(available.includes("10:00"), true);
    assert.equal(available.includes(side === "anterior" ? "09:00" : "11:00"), false);
  });
}

test("antes del límite no expira; igualdad sí; conserva dinero, receptor, deadline y claim remoto en vuelo", async () => {
  const f = await fixture(), h = await seedHold(f, { exposed: true, claim: true });
  const before = await state(f, h);
  const [previous] = await q<RowDataPacket[]>(
    "SELECT DATE_FORMAT(TIMESTAMPADD(MICROSECOND,-1000,CAST(? AS DATETIME(3))),'%Y-%m-%d %H:%i:%s.%f') AS clock", [h.expires]);
  assert.equal(await holds.expirePetHoldsForLocal(f.localId, pool, async () => String(previous.clock)), 0);
  assert.equal(await holds.expirePetHoldsForLocal(f.localId, pool, async () => h.expires), 1);
  const after = await state(f, h);
  assert.equal(after.estado, "cancelado"); assert.equal(after.cancellation_reason, "expired");
  for (const key of ["payment_state", "order_id", "claim_id", "claim_action", "create_admitted_at", "request_key", "expires", "financial_evidence"]) {
    assert.deepEqual(after[key], before[key]);
  }
  assert.ok(after.next_reconcile_at); assert.equal(Number(after.reconcile_generation), 1);
  assert.equal(Number(after.version), 2);
});

test("expiración de prepared no admitido cierra checkout sin inventar rechazo de pago ni trabajo MP", async () => {
  const f = await fixture(), h = await seedHold(f, { seconds: -1 });
  assert.equal(await holds.expirePetHoldsForLocal(f.localId), 1);
  const after = await state(f, h);
  assert.equal(after.estado, "cancelado"); assert.equal(after.checkout_state, "rejected");
  assert.equal(after.payment_state, "none"); assert.equal(after.next_reconcile_at, null);
  assert.equal(after.order_id, null); assert.equal(after.create_admitted_at, null);
});

test("dinero acreditado sin confirmación al vencer queda visible para revisión sin modificar evidencia", async () => {
  const f = await fixture(), h = await seedHold(f, { seconds: -1, paid: true });
  await q(`UPDATE pet_booking_operations SET review_opened_at=created_at,review_acknowledged_at=created_at,
    review_actor_user_id=1,review_resolved_at=created_at WHERE id=? AND local_id=?`, [h.operationId, f.localId]);
  const before = await state(f, h);
  await holds.expirePetHoldsForLocal(f.localId);
  const after = await state(f, h);
  assert.equal(after.estado, "cancelado"); assert.equal(after.payment_state, "paid");
  assert.equal(after.requires_review, 1); assert.equal(after.review_reason, "PAYMENT_LATE");
  assert.equal(after.review_acknowledged_at, null); assert.equal(after.review_actor_user_id, null);
  assert.equal(after.review_resolved_at, null); assert.ok(after.review_opened_at);
  assert.equal(after.accredited_amount, "1.00"); assert.deepEqual(after.financial_evidence, before.financial_evidence);
});

test("cancelar pending respeta deadline y conserva situación financiera; no permite completar/reprogramar", async () => {
  const f = await fixture(), h = await seedHold(f, { exposed: true });
  await assert.rejects(completarTurnoPet(f.localId, h.turnoId), { code: "PET_TURNO_STATE_NOT_COMPLETABLE" });
  rejectedAdmin(await reschedule(f, h.turnoId, "12:00"), "PET_TURNO_STATE_NOT_REPROGRAMMABLE");
  await cancelarTurnoPet(f.localId, h.turnoId);
  assert.equal((await state(f, h)).cancellation_reason, "admin");
  assert.equal((await state(f, h)).payment_state, "pending");
  const expired = await seedHold(f, { seconds: -1 });
  await cancelarTurnoPet(f.localId, expired.turnoId);
  assert.equal((await state(f, expired)).cancellation_reason, "expired");
});

test("reprogramación respeta retención vigente y reutiliza capacidad tras materializar vencimiento", async () => {
  const f = await fixture(), h = await seedHold(f);
  const target = record(await admin(f, body(f, { hora: "12:00" })));
  rejectedAdmin(await reschedule(f, Number(target.id), "10:00"), "PET_SLOT_UNAVAILABLE");
  await holds.expirePetHoldsForLocal(f.localId, pool, async () => h.expires);
  assert.equal((await reschedule(f, Number(target.id), "10:00")).status, 200);
});

for (const corrupt of ["sin operación", "sin deadline", "deadline diferente"] as const) {
  test(`pendiente ${corrupt} falla cerrado en lectura y escritura, sin liberar/cancelar silenciosamente`, async () => {
    const f = await fixture();
    let h: HoldFixture | undefined;
    if (corrupt === "sin operación") await existing(f, "10:00", "11:00", FECHA, "pendiente_pago");
    else {
      h = await seedHold(f, { seconds: -1 });
      await q(`UPDATE turnos SET pet_deposit_expires_at=${corrupt === "sin deadline" ? "NULL" : "TIMESTAMPADD(SECOND,1,pet_deposit_expires_at)"} WHERE id=? AND local_id=?`, [h.turnoId, f.localId]);
    }
    rejected(await publicSlots(f), 500, "INTERNAL_SERVER_ERROR");
    rejected(await post(f), 500, "INTERNAL_SERVER_ERROR");
    await assert.rejects(holds.expirePetHoldsForLocal(f.localId), holds.PetHoldIntegrityError);
    const [row] = await q<RowDataPacket[]>("SELECT COUNT(*) AS n FROM turnos WHERE local_id=? AND estado='pendiente_pago'", [f.localId]);
    assert.equal(Number(row.n), 1);
  });
}

test("dos procesos de vencimiento convergen una sola vez sin doble versión ni pérdida de finanzas", async () => {
  const f = await fixture(), h = await seedHold(f, { seconds: -1, exposed: true });
  const result = await Promise.all([holds.expirePetHoldsForLocal(f.localId), holds.expirePetHoldsForLocal(f.localId)]);
  assert.deepEqual(result.sort(), [0, 1]);
  const after = await state(f, h);
  assert.equal(Number(after.version), 2); assert.equal(Number(after.reconcile_generation), 1);
  assert.equal(after.payment_state, "pending");
});

test("vencimiento procesa 100 por transacción, conserva el resto y recupera la página siguiente", async () => {
  const f = await fixture(), h = await seedHold(f, { seconds: -1 });
  for (let i = 0; i < holds.PET_HOLD_BATCH; i++) {
    const turno = await q<ResultSetHeader>(
      `INSERT INTO turnos(local_id,fecha,hora,hora_fin,estilista_id,mascota_id,cliente_id,cliente_nombre,cliente_telefono,
        servicio_id,servicio_nombre_snapshot,duracion_servicio_snapshot,alta_exigencia_snapshot,estado,pet_deposit_expires_at)
       SELECT local_id,fecha,hora,hora_fin,NULL,mascota_id,cliente_id,cliente_nombre,cliente_telefono,servicio_id,
         servicio_nombre_snapshot,duracion_servicio_snapshot,alta_exigencia_snapshot,estado,pet_deposit_expires_at
       FROM turnos WHERE id=? AND local_id=?`, [h.turnoId, f.localId]);
    await q(
      `INSERT INTO pet_booking_operations(id,local_id,turno_id,cliente_original_id,request_key,request_payload_hash,
        deposit_required,amount,currency,created_at,updated_at,expires_at,application_id,environment,account_id,binding_id,
        seller_id,external_reference,mp_idempotency_key,order_payload,order_payload_hash,checkout_state,payment_state)
       SELECT ?,local_id,?,cliente_original_id,?,request_payload_hash,deposit_required,amount,currency,created_at,updated_at,
         expires_at,application_id,environment,account_id,binding_id,seller_id,?,?,order_payload,order_payload_hash,checkout_state,payment_state
       FROM pet_booking_operations WHERE id=? AND local_id=?`,
      [randomUUID(), turno.insertId, randomUUID(), randomUUID(), randomUUID(), h.operationId, f.localId]);
  }
  assert.equal(await holds.expirePetHoldsForLocal(f.localId), holds.PET_HOLD_BATCH);
  const [remaining] = await q<RowDataPacket[]>("SELECT COUNT(*) AS n FROM turnos WHERE local_id=? AND estado='pendiente_pago'", [f.localId]);
  assert.equal(Number(remaining.n), 1);
  assert.equal(await holds.expirePetHoldsForLocal(f.localId), 1);
  assert.equal(await holds.expirePetHoldsForLocal(f.localId), 0);
  const [versions] = await q<RowDataPacket[]>("SELECT SUM(version) AS n FROM pet_booking_operations WHERE local_id=?", [f.localId]);
  assert.equal(Number(versions.n), 2 * (holds.PET_HOLD_BATCH + 1));
});

test("fallo al escribir operación revierte cancelación del turno; el próximo barrido recupera", async t => {
  const f = await fixture(), h = await seedHold(f, { seconds: -1, exposed: true });
  let fail = true;
  instrument(t, connection => {
    const query = connection.query.bind(connection);
    t.mock.method(connection, "query", (async (sql: string, values?: unknown[]) => {
      if (fail && sql.includes("UPDATE pet_booking_operations SET cancellation_reason")) {
        fail = false; throw new Error("FIXTURE_EXPIRATION_WRITE_FAILURE");
      }
      return query(sql, values);
    }) as PoolConnection["query"]);
  });
  await assert.rejects(holds.expirePetHoldsForLocal(f.localId), { message: "FIXTURE_EXPIRATION_WRITE_FAILURE" });
  assert.equal((await state(f, h)).estado, "pendiente_pago"); assert.equal(Number((await state(f, h)).version), 1);
  assert.equal(await holds.expirePetHoldsForLocal(f.localId), 1);
});

for (const actor of ["alta", "barrido"] as const) {
  test(`${actor} esperando local relee tiempo DB después del lock y libera solo tras vencimiento`, async () => {
    const f = await fixture(), h = await seedHold(f, { seconds: 2 });
    const blocker = await pool.getConnection();
    try {
      await blocker.beginTransaction();
      const [[owner]] = await blocker.query<(RowDataPacket & { id: number })[]>("SELECT CONNECTION_ID() AS id");
      await blocker.query("SELECT id FROM locales WHERE id=? FOR UPDATE", [f.localId]);
      const pending = actor === "alta" ? post(f) : holds.expirePetHoldsForLocal(f.localId);
      await waitForLock(owner.id, null, "locales");
      await waitExpiry(f, h);
      await blocker.commit();
      if (actor === "alta") assert.equal((await pending as Awaited<ReturnType<typeof post>>).status, 201);
      else assert.equal(await pending, 1);
      assert.equal((await state(f, h)).estado, "cancelado");
      assert.equal((await counts(f)).turnos, actor === "alta" ? 2 : 1);
    } finally { await blocker.rollback(); blocker.release(); }
  });
}

test("barrido vs nueva alta sobre retención vencida serializan local y no duplican efectos", async () => {
  const f = await fixture(), h = await seedHold(f, { seconds: -1 });
  const [, booking] = await Promise.all([holds.expirePetHoldsForLocal(f.localId), post(f)]);
  assert.equal(booking.status, 201); assert.equal((await state(f, h)).estado, "cancelado");
  assert.equal(Number((await state(f, h)).version), 2);
});

test("lookup idempotente no fija snapshot antes del catálogo ni bloquea inserts de otro local", async t => {
  const f = await fixture(), other = await fixture();
  selectPrivateRolloutFixture(t, f.localId);
  const blocker = await pool.getConnection();
  try {
    await blocker.beginTransaction();
    const [[owner]] = await blocker.query<(RowDataPacket & { id: number })[]>("SELECT CONNECTION_ID() AS id");
    await blocker.query("SELECT id FROM servicios WHERE id=? AND local_id=? FOR UPDATE", [f.servicioId, f.localId]);
    const pending = call(`/api/pet/public/${f.slug}/turnos`, { method: "POST", headers: {
      "Content-Type": "application/json", Authorization: `Bearer ${f.secret}`, "Idempotency-Key": randomUUID(),
    }, body: JSON.stringify(body(f)) });
    await waitForLock(owner.id, null, "servicios");
    const independent = await watchdog(call(`/api/pet/public/${other.slug}/turnos`, { method: "POST", headers: {
      "Content-Type": "application/json", Authorization: `Bearer ${other.secret}`, "Idempotency-Key": randomUUID(),
    }, body: JSON.stringify(body(other)) }));
    assert.equal(independent.status, 201);
    await blocker.query("UPDATE servicios SET activo=0 WHERE id=? AND local_id=?", [f.servicioId, f.localId]);
    await blocker.commit();
    rejected(await pending, 404, "PET_SERVICE_UNAVAILABLE");
    assert.equal((await counts(f)).turnos, 0);
    const [ops] = await q<RowDataPacket[]>("SELECT COUNT(*) AS n FROM pet_booking_operations WHERE local_id=?", [f.localId]);
    assert.equal(Number(ops.n), 0);
  } finally { await blocker.rollback(); blocker.release(); }
});

test("barrido incluye solo el PET seleccionado inactivo y nunca procesa otro PET corrupto ni BEAUTY", async t => {
  const a = await fixture(), b = await fixture(), beauty = await fixture();
  await existing(a, "10:00", "11:00", FECHA, "pendiente_pago"); // Explicit corrupt fixture, not real data.
  const h = await seedHold(b, { seconds: -1 });
  const untouched = await seedHold(beauty, { seconds: -1 });
  await q("UPDATE locales SET activo=0 WHERE id=?", [b.localId]);
  await q("UPDATE locales SET business_type='BEAUTY' WHERE id=?", [beauty.localId]);
  selectPrivateRolloutFixture(t, b.localId);
  assert.equal(await holds.expirePetHoldsForLocal(beauty.localId), 0);
  assert.equal((await state(beauty, untouched)).estado, "pendiente_pago");
  const result = await holds.runPetHoldExpirationCycle();
  assert.equal(result.errors, 0); assert.equal(result.expired, 1); assert.equal(result.nextLocalId, b.localId);
  assert.equal((await state(b, h)).estado, "cancelado");
  const [foreign] = await q<RowDataPacket[]>("SELECT estado FROM turnos WHERE local_id=?", [a.localId]);
  assert.equal(foreign.estado, 'pendiente_pago');
});

test("scheduler registra 30 s/UTC una vez, no ejecuta al arrancar, evita solape y no filtra errores", async () => {
  const env = { PET_FINANCIAL_PILOT_LOCAL_ID: '7' };
  let callback!: () => Promise<void>, registrations = 0, runs = 0;
  const started = deferred(), finish = deferred();
  const schedule = (expression: string, task: () => Promise<void>, options: { timezone: string }) => {
    assert.equal(expression, PET_HOLD_EXPIRATION_CRON); assert.equal(options.timezone, "UTC");
    registrations++; callback = task; return { stop() {} };
  };
  const cycle = async () => { runs++; started.resolve(); await finish.promise; return { expired: 0, errors: 0, nextLocalId: 0 }; };
  const job = startPetHoldExpirationScheduler(schedule, cycle, env);
  assert.ok(job);
  try {
    assert.equal(startPetHoldExpirationScheduler(schedule, cycle, env), job);
    assert.equal(registrations, 1); assert.equal(runs, 0);
    const first = callback(); await started.promise;
    await callback(); assert.equal(runs, 1);
    finish.resolve(); await first;
  } finally { finish.resolve(); job.stop(); }
  const failed = startPetHoldExpirationScheduler(schedule, async () => { throw new Error("PRIVATE_FIXTURE_SENTINEL"); }, env);
  assert.ok(failed);
  try { await callback(); assert.ok(!JSON.stringify(logs).includes("PRIVATE_FIXTURE_SENTINEL")); }
  finally { failed.stop(); }
});

test('scope: missing/invalid selector registers no scheduler and cycle does not touch the database', async () => {
  const forbidden = () => { throw new Error('DATABASE_OR_CRON_FORBIDDEN'); };
  const db = { query: forbidden, getConnection: forbidden } as unknown as Pool;
  for (const id of [undefined, '', '0', '07', '2147483648', 'unknown']) {
    const env = { PET_FINANCIAL_PILOT_LOCAL_ID: id };
    assert.equal(startPetHoldExpirationScheduler(forbidden, forbidden, env), null);
    assert.deepEqual(await holds.runPetHoldExpirationCycle(0, db, env), { expired: 0, errors: 0, nextLocalId: 0 });
  }
});

test('scope: scheduler captures its selector without turning money gates on', async () => {
  const env = { PET_FINANCIAL_PILOT_LOCAL_ID: '7', PET_FINANCIAL_PROFILE: 'disabled', PET_FINANCIAL_RECONCILIATION_ENABLED: 'false' };
  let callback!: () => Promise<void>;
  const seen: unknown[] = [];
  const job = startPetHoldExpirationScheduler((_expression, task) => { callback = task; return { stop() {} }; },
    async (_cursor, _db, scopeEnv) => { seen.push(scopeEnv); return { expired: 0, errors: 0, nextLocalId: 7 }; }, env);
  assert.ok(job);
  try { env.PET_FINANCIAL_PILOT_LOCAL_ID = '8'; await callback(); }
  finally { job.stop(); }
  assert.deepEqual(seen, [{ ...env, PET_FINANCIAL_PILOT_LOCAL_ID: '7' }]);
});

test('scope: direct foreign helpers do not read holds, open connections, invoke clock or write', async () => {
  process.env.PET_FINANCIAL_PILOT_LOCAL_ID = '7';
  const forbidden = () => { throw new Error('FOREIGN_HOLD_IO_FORBIDDEN'); };
  const connection = { query: forbidden } as unknown as PoolConnection;
  const db = { query: forbidden, getConnection: forbidden } as unknown as Pool;
  assert.equal(await holds.expirePetHoldsForLocal(8, db, forbidden), 0);
  assert.equal(await holds.expirePetHoldsLocked(connection, 8, forbidden), 0);
  await holds.assertPetHoldIntegrity(connection, 8);
  await assert.rejects(holds.cancelPendingPetHoldLocked(connection, 8, 1, forbidden), holds.PetHoldIntegrityError);
});

test('scope: persisted wrong slug or BEAUTY is a no-op even with a configured ID and expired financial rows', async () => {
  const f = await rawFixture(), h = await seedHold(f, { seconds: -1, exposed: true, claim: true });
  const before = await state(f, h);
  process.env.PET_FINANCIAL_PILOT_LOCAL_ID = String(f.localId);
  assert.deepEqual(await holds.runPetHoldExpirationCycle(), { expired: 0, errors: 0, nextLocalId: 0 });
  assert.equal(await holds.expirePetHoldsForLocal(f.localId), 0);
  await holds.assertPetHoldIntegrity(pool, f.localId);
  assert.deepEqual(await state(f, h), before);
  await q("UPDATE locales SET business_type='BEAUTY' WHERE id=?", [f.localId]);
  assert.equal(await holds.expirePetHoldsForLocal(f.localId), 0);
  assert.deepEqual(await state(f, h), before);
});

test('scope: one cycle expires only the selected local; exposed/paid foreign PET and BEAUTY rows stay byte-equivalent', async t => {
  const target = await fixture(), other = await rawFixture(), beauty = await rawFixture();
  const selected = await seedHold(target, { seconds: -1 });
  const foreign = await seedHold(other, { seconds: -1, paid: true, claim: true });
  const nonPet = await seedHold(beauty, { seconds: -1, exposed: true, claim: true });
  await q("UPDATE locales SET business_type='BEAUTY' WHERE id=?", [beauty.localId]);
  const foreignBefore = await state(other, foreign), beautyBefore = await state(beauty, nonPet);
  const realQuery = pool.query.bind(pool), discoveries: unknown[][] = [];
  const db = { getConnection: () => pool.getConnection(), query: (async (sql: string, values: unknown[] = []) => {
    if (sql.includes('SELECT DISTINCT t.local_id')) discoveries.push(values);
    return realQuery(sql, values);
  }) as Pool['query'] };
  const result = await holds.runPetHoldExpirationCycle(beauty.localId + 100, db);
  assert.deepEqual(result, { expired: 1, errors: 0, nextLocalId: target.localId });
  assert.deepEqual(discoveries, [[target.localId]]);
  assert.equal((await state(target, selected)).estado, 'cancelado');
  assert.deepEqual(await state(other, foreign), foreignBefore);
  assert.deepEqual(await state(beauty, nonPet), beautyBefore);
  selectPrivateRolloutFixture(t, beauty.localId);
  assert.deepEqual(await holds.runPetHoldExpirationCycle(), { expired: 0, errors: 0, nextLocalId: 0 });
});

test('scope legacy: public/admin/reschedule snapshots and writes ignore financial integrity/expiry/physical occupancy', async t => {
  await fixture(); // The only selected tenant; all subsequent raw fixtures remain outside rollout.
  const f = await rawFixture();
  const expired = await seedHold(f, { seconds: -1, exposed: true }), live = await seedHold(f);
  await existing(f, '10:00', '11:00', FECHA, 'pendiente_pago');
  const before = [await state(f, expired), await state(f, live)];
  t.mock.method(holds, 'assertPetHoldIntegrity', async () => { throw new Error('LEGACY_INTEGRITY_FORBIDDEN'); });
  t.mock.method(holds, 'readPetHoldClock', async () => { throw new Error('LEGACY_CLOCK_FORBIDDEN'); });
  assert.equal(starts(await publicSlots(f)).includes('10:00'), true);
  assert.equal(starts(await adminSlots(f)).includes('10:00'), true);
  const created = record(await admin(f, body(f, { hora: '12:00' })));
  const slots = await obtenerDisponibilidadReprogramarTurnoPet(f.localId, Number(created.id), FECHA);
  assert.ok(slots.slots.some(slot => slot.horaInicio === '10:00'));
  assert.equal((await reschedule(f, Number(created.id), '10:00')).status, 200);
  assert.equal((await post(f, body(f, { hora: '11:00' }))).status, 201);
  assert.deepEqual([await state(f, expired), await state(f, live)], before);
  const [orphan] = await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM turnos WHERE local_id=? AND estado=\'pendiente_pago\'', [f.localId]);
  assert.equal(Number(orphan.n), 3);
});

for (const rule of ['MIN_GAP', 'MAX_PER_DAY'] as const) {
  test(`scope legacy: expired high-demand pending still participates in ${rule} without hold metadata requirements`, async () => {
    await fixture();
    const f = await rawFixture();
    await highDemand(f, rule, rule === 'MIN_GAP' ? 30 : 1);
    const h = await seedHold(f, { seconds: -1, hora: '08:00', fin: '09:00', high: 1 });
    const before = await state(f, h), slots = starts(await publicSlots(f));
    assert.equal(slots.includes('09:00'), false);
    assert.equal(slots.includes('09:30'), rule === 'MIN_GAP');
    assert.deepEqual(await state(f, h), before);
  });
}

for (const side of ['anterior', 'posterior'] as const) {
  test(`scope legacy: MIN_GAP ${side} retains nearest expired pending before LIMIT`, async () => {
    await fixture();
    const f = await rawFixture();
    await highDemand(f, 'MIN_GAP', side === 'anterior' ? 2100 : 2220);
    if (side === 'anterior') {
      await seedHold(f, { fecha: '2099-10-18', hora: '22:00', fin: '23:00', high: 1 });
      await seedHold(f, { fecha: '2099-10-19', hora: '23:00', fin: '23:30', high: 1, seconds: -1 });
    } else {
      await seedHold(f, { fecha: '2099-10-22', hora: '00:00', fin: '01:00', high: 1 });
      await seedHold(f, { fecha: '2099-10-21', hora: '00:00', fin: '01:00', high: 1, seconds: -1 });
    }
    assert.deepEqual(starts(await publicSlots(f)), []);
  });
}

test('scope legacy: pending cancellation stays 409 for coherent live/expired and orphan rows without financial mutations', async () => {
  await fixture();
  const f = await rawFixture(), live = await seedHold(f), expired = await seedHold(f, { seconds: -1, paid: true });
  await existing(f, '12:00', '13:00', FECHA, 'pendiente_pago');
  const [orphan] = await q<RowDataPacket[]>('SELECT id FROM turnos WHERE local_id=? AND pet_deposit_expires_at IS NULL', [f.localId]);
  const before = [await state(f, live), await state(f, expired)];
  for (const id of [live.turnoId, expired.turnoId, Number(orphan.id)]) {
    await assert.rejects(cancelarTurnoPet(f.localId, id), { status: 409, code: 'PET_TURNO_STATE_NOT_CANCELLABLE' });
    await assert.rejects(completarTurnoPet(f.localId, id), { code: 'PET_TURNO_STATE_NOT_COMPLETABLE' });
    rejectedAdmin(await reschedule(f, id, '09:00'), 'PET_TURNO_STATE_NOT_REPROGRAMMABLE');
  }
  assert.deepEqual([await state(f, live), await state(f, expired)], before);
});

test('scope race: expiration and booking serialize selected local while another PET books without touching its expired hold', async () => {
  const f = await fixture(), other = await rawFixture();
  const selected = await seedHold(f, { seconds: -1 }), foreign = await seedHold(other, { seconds: -1, exposed: true });
  const before = await state(other, foreign), blocker = await pool.getConnection();
  let pending: Promise<unknown> | undefined;
  try {
    await blocker.beginTransaction();
    const [[owner]] = await blocker.query<(RowDataPacket & { id: number })[]>('SELECT CONNECTION_ID() AS id');
    await blocker.query('SELECT id FROM locales WHERE id=? FOR UPDATE', [f.localId]);
    pending = Promise.all([holds.expirePetHoldsForLocal(f.localId), post(f)]);
    await waitForLock(owner.id, null, 'locales');
    assert.equal((await watchdog(post(other))).status, 201);
    assert.deepEqual(await state(other, foreign), before);
    await blocker.commit();
    await pending;
    assert.equal((await state(f, selected)).estado, 'cancelado');
    assert.equal(Number((await state(f, selected)).version), 2);
    assert.equal((await counts(f)).turnos, 2);
  } finally { await blocker.rollback(); blocker.release(); if (pending) await pending; }
});

test('scope race: a candidate waiting on local X rechecks persisted vertical and never expires a newly excluded local', async () => {
  const f = await fixture(), h = await seedHold(f, { seconds: -1 });
  const before = await state(f, h), blocker = await pool.getConnection();
  let pending: Promise<number> | undefined;
  try {
    await blocker.beginTransaction();
    const [[owner]] = await blocker.query<(RowDataPacket & { id: number })[]>('SELECT CONNECTION_ID() AS id');
    await blocker.query('SELECT id FROM locales WHERE id=? FOR UPDATE', [f.localId]);
    pending = holds.expirePetHoldsForLocal(f.localId);
    await waitForLock(owner.id, null, 'locales');
    await blocker.query("UPDATE locales SET business_type='BEAUTY' WHERE id=?", [f.localId]);
    await blocker.commit();
    assert.equal(await pending, 0); assert.deepEqual(await state(f, h), before);
  } finally { await blocker.rollback(); blocker.release(); if (pending) await pending; }
});
