import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import { selectPrivateRolloutFixture } from '../shared/rolloutScope.test-support';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { bookingPayloadHash } from "../payments/bookingOperation";
import {
  admin, body, call, counts, fixture, instrument, pool, q, record, rejected,
  reschedule, session, sessionState, useBookingHarness, type Fixture,
} from "./publicBooking.turnos.test-support";

useBookingHarness("pet-operations");
const accounts: number[] = [];
let currentTest: TestContext;

beforeEach(t => {
  if (!("mock" in t)) throw new Error("PET_OPERATION_MOCKS_UNAVAILABLE");
  currentTest=t;
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    assert.equal(url.hostname, "127.0.0.1", "No external HTTP is permitted in stage 2");
    return localFetch(input, init);
  });
});
afterEach(async () => {
  for (const id of accounts.splice(0)) {
    await q("DELETE FROM pet_booking_operations WHERE account_id=?", [id]);
    await q("DELETE FROM mp_oauth_bindings WHERE account_id=?", [id]);
    await q("DELETE FROM mp_oauth_accounts WHERE id=?", [id]);
  }
});

function keyed(f: Fixture, key: string, payload = body(f)) {
  selectPrivateRolloutFixture(currentTest,f.localId);
  return call(`/api/pet/public/${f.slug}/turnos`, { method: "POST", headers: {
    "Content-Type": "application/json", Authorization: `Bearer ${f.secret}`, "Idempotency-Key": key,
  }, body: JSON.stringify(payload) });
}
async function operationCount(f: Fixture) {
  const [row] = await q<RowDataPacket[]>("SELECT COUNT(*) AS n FROM pet_booking_operations WHERE local_id=?", [f.localId]);
  return Number(row.n);
}
async function sqlCode(sql: string, values: unknown[]): Promise<string> {
  try { await pool.query(sql, values); return "SUCCESS"; }
  catch (error: unknown) {
    return error && typeof error === "object" && "code" in error && typeof error.code === "string"
      && /^ER_[A-Z0-9_]+$/.test(error.code) ? error.code : "UNEXPECTED_DB_FAILURE";
  }
}

test("legacy y admin conservan DTO activo y no escriben operaciones; flag administrativo no activa cobros", async () => {
  const f = await fixture();
  await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='1500.00' WHERE id=?", [f.localId]);
  const legacy = await call(`/api/pet/public/${f.slug}/turnos`, { method: "POST", headers: {
    Authorization: `Bearer ${f.secret}`, "Content-Type": "application/json",
  }, body: JSON.stringify(body(f)) });
  assert.deepEqual(record(legacy), { id: record(legacy).id, fecha: body(f).fecha, hora: "10:00", horaFin: "11:00", estado: "activo" });
  assert.equal((await admin(f, body(f, { hora: "12:00" }))).status, 201);
  assert.equal(await operationCount(f), 0);
});

test("key válida crea turno, extras y operación en un commit, libre de asociaciones/fechas financieras", async () => {
  const f = await fixture(), key = randomUUID();
  await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='1500.00' WHERE id=?", [f.localId]);
  const result = await keyed(f, key, body(f, { extraIds: f.extraIds }));
  assert.equal(result.status, 201); assert.equal(result.noStore, true);
  const dto = record(result);
  assert.match(String(dto.operationId), /^[0-9a-f-]{36}$/);
  assert.equal(dto.estado, "activo"); assert.equal(dto.horaFin, "11:40");
  assert.match(String(dto.createdAt), /\.\d{3}Z$/); assert.match(String(dto.serverTime), /\.\d{3}Z$/);
  assert.deepEqual(dto.deposit, { required: false, amount: null, currency: "ARS", expiresAt: null,
    paymentStatus: null, requiresReview: false, reviewCode: null });
  assert.deepEqual(dto.checkout, { status: "not_required", url: null, code: null });
  assert.ok(!("local_id" in dto) && !("clienteId" in dto));
  const [op] = await q<RowDataPacket[]>(
    `SELECT o.deposit_required,o.amount,o.expires_at,o.account_id,o.binding_id,o.order_id,o.create_admitted_at,
      o.next_reconcile_at,o.checkout_state,o.payment_state,t.pago_id,t.pet_deposit_expires_at
     FROM pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id WHERE o.id=? AND o.local_id=?`,
    [dto.operationId, f.localId]);
  assert.deepEqual({ ...op }, { deposit_required: 0, amount: null, expires_at: null, account_id: null,
    binding_id: null, order_id: null, create_admitted_at: null, next_reconcile_at: null,
    checkout_state: "not_required", payment_state: "none", pago_id: null, pet_deposit_expires_at: null });
  assert.deepEqual(await counts(f), { turnos: 1, extras: 2 }); assert.equal(await operationCount(f), 1);
});

test("replay canónico ordena extras y devuelve 200 mismo ID/plazo; otra selección da 409 sin efectos", async () => {
  const f = await fixture(), key = randomUUID();
  const first = record(await keyed(f, key, body(f, { extraIds: f.extraIds })));
  const again = await keyed(f, key, body(f, { extraIds: [...f.extraIds].reverse() }));
  assert.equal(again.status, 200);
  const replay = record(again);
  assert.equal(replay.id, first.id); assert.equal(replay.operationId, first.operationId); assert.equal(replay.createdAt, first.createdAt);
  rejected(await keyed(f, key, body(f, { hora: "12:00", extraIds: f.extraIds })), 409, "PET_IDEMPOTENCY_CONFLICT");
  assert.deepEqual(await counts(f), { turnos: 1, extras: 2 }); assert.equal(await operationCount(f), 1);
});

test("replay usa cliente original tras otro login y cambios de SaaS/ownership/configuración/estado", async () => {
  const f = await fixture(), key = randomUUID();
  const first = record(await keyed(f, key));
  const nextSession = await session(f.localId, f.clienteId);
  await q("UPDATE locales SET suscripcion_vencimiento='2000-01-01',pet_deposit_enabled=1,pet_deposit_amount='2500.00' WHERE id=?", [f.localId]);
  await q("UPDATE mascotas SET reserva_online_habilitada=0 WHERE id=? AND local_id=?", [f.mascotaId, f.localId]);
  await q("DELETE FROM mascota_clientes WHERE local_id=? AND mascota_id=?", [f.localId, f.mascotaId]);
  await q("UPDATE turnos SET estado='cancelado',cliente_id=NULL WHERE id=? AND local_id=?", [first.id, f.localId]);
  const replay = await keyed({ ...f, ...nextSession }, key);
  assert.equal(replay.status, 200); assert.equal(record(replay).operationId, first.operationId);
  assert.equal(record(replay).estado, "cancelado"); assert.equal(await operationCount(f), 1);
  await q("UPDATE pet_client_sessions SET revoked_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?", [nextSession.sessionId, f.localId]);
  rejected(await keyed({ ...f, ...nextSession }, key), 401, "PET_SESSION_INVALID");
});

test("misma key no cruza tenant ni otro responsable que comparte mascota", async () => {
  const a = await fixture(), b = await fixture(), key = randomUUID();
  const first = record(await keyed(a, key)), second = record(await keyed(b, key));
  assert.notEqual(first.operationId, second.operationId);
  const client = await q<ResultSetHeader>("INSERT INTO clientes(local_id,nombre,telefono) VALUES (?,'Operaciones Bea','1123452001')", [a.localId]);
  await q("INSERT INTO mascota_clientes(local_id,mascota_id,cliente_id) VALUES (?,?,?)", [a.localId, a.mascotaId, client.insertId]);
  const other = { ...a, clienteId: client.insertId, ...await session(a.localId, client.insertId) };
  rejected(await keyed(other, key), 409, "PET_SLOT_UNAVAILABLE");
  const third = await keyed(other, key, body(other, { hora: "11:00" }));
  assert.equal(third.status, 201); assert.notEqual(record(third).operationId, first.operationId);
});

test("key inválida y DTO protegido no escriben; fallo de slot precommit no consume la key", async () => {
  const f = await fixture();
  for (const key of ["bad", randomUUID().toUpperCase(), `${randomUUID()},${randomUUID()}`, randomUUID().replace(/-4/, "-1")]) {
    rejected(await keyed(f, key), 400, "PET_IDEMPOTENCY_KEY_INVALID");
  }
  rejected(await keyed(f, randomUUID(), body(f, { localId: f.localId })), 400, "PET_BOOKING_INVALID");
  assert.equal(await operationCount(f), 0); assert.equal((await counts(f)).turnos, 0);
  await admin(f);
  const key = randomUUID();
  rejected(await keyed(f, key), 409, "PET_SLOT_UNAVAILABLE");
  assert.equal(await operationCount(f), 0);
  assert.equal((await keyed(f, key, body(f, { hora: "11:00" }))).status, 201);
});

test("fallo de INSERT operación revierte turno/extras y permite usar la key después", async t => {
  const f = await fixture(), key = randomUUID();
  let fail = true;
  instrument(t, connection => {
    const query = connection.query.bind(connection);
    connection.query = (async (sql: string, values?: unknown[]) => {
      if (fail && sql.includes("INSERT INTO pet_booking_operations")) { fail = false; throw new Error("FIXTURE_OPERATION_INSERT_FAILURE"); }
      return query(sql, values);
    }) as PoolConnection["query"];
  });
  rejected(await keyed(f, key, body(f, { extraIds: f.extraIds })), 500, "INTERNAL_SERVER_ERROR");
  assert.deepEqual(await counts(f), { turnos: 0, extras: 0 }); assert.equal(await operationCount(f), 0);
  assert.equal((await keyed(f, key)).status, 201);
});

test("comprobación final de sesión después de insertar operación revierte todo", async t => {
  const f = await fixture(), before = await sessionState(f);
  instrument(t, connection => {
    const query = connection.query.bind(connection);
    connection.query = (async (sql: string, values?: unknown[]) => {
      const result = await query(sql, values);
      if (sql.includes("INSERT INTO pet_booking_operations")) {
        await query("UPDATE pet_client_sessions SET expires_at=DATE_SUB(UTC_TIMESTAMP(3),INTERVAL 1 SECOND) WHERE id=? AND local_id=?", [f.sessionId, f.localId]);
      }
      return result;
    }) as PoolConnection["query"];
  });
  rejected(await keyed(f, randomUUID(), body(f, { extraIds: f.extraIds })), 401, "PET_SESSION_INVALID");
  assert.deepEqual(await counts(f), { turnos: 0, extras: 0 }); assert.equal(await operationCount(f), 0);
  assert.deepEqual(await sessionState(f), before);
});

test("COMMIT efectivo con ACK perdido se recupera con la misma key sin otro turno", async t => {
  const f = await fixture(), key = randomUUID();
  let fail = true;
  instrument(t, connection => {
    const commit = connection.commit.bind(connection);
    t.mock.method(connection, "commit", async () => {
      await commit();
      if (fail) { fail = false; throw new Error("FIXTURE_COMMIT_ACK_LOST"); }
    });
  });
  rejected(await keyed(f, key), 500, "INTERNAL_SERVER_ERROR");
  assert.equal(await operationCount(f), 1);
  assert.equal((await keyed(f, key)).status, 200);
  assert.equal((await counts(f)).turnos, 1);
});

test("concurrencia misma key converge 201/200; payload distinto da conflicto idempotente", async () => {
  const f = await fixture(), key = randomUUID();
  const results = await Promise.all([keyed(f, key), keyed(f, key)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 201]);
  assert.equal(record(results[0]).operationId, record(results[1]).operationId);
  const other = await fixture(), otherKey = randomUUID();
  const mixed = await Promise.all([keyed(other, otherKey), keyed(other, otherKey, body(other, { hora: "12:00" }))]);
  assert.deepEqual(mixed.map(r => r.status).sort(), [201, 409]);
  assert.deepEqual(record(mixed.find(r => r.status === 409)!), { error: "PET_IDEMPOTENCY_CONFLICT" });
  assert.equal(await operationCount(f), 1); assert.equal(await operationCount(other), 1);
});

test("keys diferentes no venden dos veces el slot y reprogramar conserva la asociación original", async () => {
  const f = await fixture(), key = randomUUID();
  const results = await Promise.all([keyed(f, key), keyed(f, randomUUID())]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
  const winner = record(results.find(r => r.status === 201)!);
  assert.equal(await operationCount(f), 1);
  assert.equal((await reschedule(f, Number(winner.id), "11:00")).status, 200);
  // Find the winning request key without making any assumptions about the race winner.
  const [op] = await q<RowDataPacket[]>("SELECT request_key FROM pet_booking_operations WHERE id=? AND local_id=?", [winner.operationId, f.localId]);
  const replay = await keyed(f, String(op.request_key));
  assert.equal(replay.status, 200); assert.equal(record(replay).hora, "11:00");
});

test("esquema rechaza key/turno duplicados, relación turno/local cruzada, flags inconsistentes y borrado destructivo", async () => {
  const f = await fixture(), b = await fixture(), key = randomUUID();
  const first = record(await keyed(f, key));
  const manual = record(await admin(f, body(f, { hora: "12:00" })));
  const base = "INSERT INTO pet_booking_operations(id,local_id,turno_id,cliente_original_id,request_key,request_payload_hash,created_at,updated_at) VALUES (?,?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))";
  assert.equal(await sqlCode(base, [randomUUID(), b.localId, manual.id, b.clienteId, randomUUID(), Buffer.alloc(32)]), "ER_NO_REFERENCED_ROW_2");
  assert.equal(await sqlCode(base, [randomUUID(), f.localId, manual.id, f.clienteId, key, Buffer.alloc(32)]), "ER_DUP_ENTRY");
  assert.equal(await sqlCode(base, [randomUUID(), f.localId, first.id, f.clienteId, randomUUID(), Buffer.alloc(32)]), "ER_DUP_ENTRY");
  assert.equal(await sqlCode("UPDATE pet_booking_operations SET deposit_required=1 WHERE id=? AND local_id=?", [first.operationId, f.localId]), "ER_CHECK_CONSTRAINT_VIOLATED");
  assert.equal(await sqlCode("UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?", [first.operationId, f.localId]), "ER_CHECK_CONSTRAINT_VIOLATED");
  assert.equal(await sqlCode("DELETE FROM turnos WHERE id=? AND local_id=?", [first.id, f.localId]), "ER_ROW_IS_REFERENCED_2");
  assert.equal(await sqlCode("DELETE FROM locales WHERE id=?", [f.localId]), "ER_ROW_IS_REFERENCED_2");
});

test("FKs receptor y unicidad Order/referencia preservan seller multi-local; ninguna fila financiera se proyecta como gratis", async () => {
  const a = await fixture(), b = await fixture();
  const aTurno = record(await admin(a)).id, bTurno = record(await admin(b)).id;
  const app = `${Date.now()}${Math.floor(Math.random() * 100000)}`;
  const account = await q<ResultSetHeader>(
    `INSERT INTO mp_oauth_accounts(application_id,environment,seller_id,credentials_ciphertext,scopes,credential_revision,credential_updated_at,expires_at,created_at)
     VALUES (?,'production','123','FIXTURE_NOT_A_CREDENTIAL','read write offline_access',1,UTC_TIMESTAMP(3),TIMESTAMPADD(DAY,1,UTC_TIMESTAMP(3)),UTC_TIMESTAMP(3))`, [app]);
  accounts.push(account.insertId);
  const bindings: number[] = [];
  for (const f of [a, b]) {
    const binding = await q<ResultSetHeader>(
      "INSERT INTO mp_oauth_bindings(local_id,account_id,application_id,environment,connected_by,connected_at) VALUES (?,?,?,'production',1,UTC_TIMESTAMP(3))",
      [f.localId, account.insertId, app]);
    bindings.push(binding.insertId);
  }
  const key = randomUUID(), order = `ORD_FIXTURE_${randomUUID()}`, reference = randomUUID();
  const sql = `INSERT INTO pet_booking_operations(id,local_id,turno_id,cliente_original_id,request_key,request_payload_hash,created_at,updated_at,
    deposit_required,amount,currency,expires_at,application_id,environment,account_id,binding_id,seller_id,external_reference,mp_idempotency_key,order_payload,order_payload_hash,checkout_state,order_id)
    VALUES (?,?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),1,'1.00','ARS',TIMESTAMPADD(SECOND,900,UTC_TIMESTAMP(3)),?,'production',?,?,'123',?,?,?,?,'prepared',?)`;
  const values = (f: Fixture, turno: unknown, binding: number, ref: string, resource: string) => [randomUUID(), f.localId, turno,
    f.clienteId, key, bookingPayloadHash(body(f)), app, account.insertId, binding, ref, randomUUID(), '{"fixture":true}', Buffer.alloc(32), resource];
  assert.equal(await sqlCode(sql, values(a, aTurno, bindings[1], reference, order)), "ER_NO_REFERENCED_ROW_2");
  assert.equal(await sqlCode(sql, values(a, aTurno, bindings[0], reference, order)), "SUCCESS");
  assert.equal(await sqlCode(sql, values(b, bTurno, bindings[1], randomUUID(), order)), "ER_DUP_ENTRY");
  assert.equal(await sqlCode(sql, values(b, bTurno, bindings[1], reference, `ORD_FIXTURE_${randomUUID()}`)), "ER_DUP_ENTRY");
  rejected(await keyed(a, key), 500, "INTERNAL_SERVER_ERROR");
  assert.equal(await operationCount(a), 1);
});
