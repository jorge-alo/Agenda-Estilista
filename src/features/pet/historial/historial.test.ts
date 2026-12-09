import assert from "node:assert/strict";
import { once } from "node:events";
import { request, type Server } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import express from "express";
import jwt from "jsonwebtoken";
import type { ResultSetHeader, RowDataPacket } from "mysql2";
import { pool } from "../../../config/db";
import { normalizeClientPhone } from "../../../shared/phone/normalizeClientPhone";
import {
  contextoRecurrenciaPet,
  sumarDiasCalendarioPet,
} from "../recordatorios/recurrencia.time";
import petRouter from "../pet.routes";
import {
  buildClientesListadoQuery,
  buildHistorialClienteQuery,
  buildHistorialMascotaQuery,
  buildMascotasListadoQuery,
  sqlProximosClientes,
  sqlProximosMascotas,
} from "./historial.service";
import type {
  ClienteDetalle,
  ClienteListadoItem,
  MascotaDetalle,
  MascotaListadoItem,
  Pagina,
  ServicioHistoricoCliente,
  ServicioHistoricoMascota,
} from "./historial.types";

const secret = "PET_HISTORIAL_FICTITIOUS_TEST_SECRET";
const fixtureToken = Math.random().toString(36).slice(2, 10);
const localIds: number[] = [];

let server: Server | undefined;
let port: number;
let localId: number;
let otherPetLocalId: number;
let beautyLocalId: number;
let anaId: number;
let juanId: number;
let sinTurnosId: number;
let foreignClienteId: number;
let firulaisId: number;
let michiId: number;
let foreignMascotaId: number;
let turnoBanoId: number;
let turnoJuanId: number;
let turnoProximoId: number;

let hoy: string;

function token(tenant: number, rol = "admin"): string {
  return jwt.sign({ userId: 1, localId: tenant, rol }, secret, { expiresIn: "1m" });
}

async function http(
  path: string,
  bearer: string | null = token(localId),
): Promise<{ status: number; body: string; cacheControl: string | undefined }> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port,
      method: "GET",
      path: `/api/pet/admin${path}`,
      headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, cacheControl: res.headers["cache-control"] }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

async function json<T>(path: string, bearer: string | null = token(localId)): Promise<T> {
  const response = await http(path, bearer);
  assert.equal(response.status, 200, response.body);
  return JSON.parse(response.body) as T;
}

async function createLocal(businessType: string): Promise<number> {
  const [result] = await pool.query<ResultSetHeader>(
    "INSERT INTO locales (nombre, slug, telefono, business_type) VALUES (?, ?, ?, ?)",
    [`PET historial fixture ${fixtureToken}`, `pet-historial-${fixtureToken}-${localIds.length}`, "1111111111", businessType],
  );
  localIds.push(result.insertId);
  return result.insertId;
}

async function createCliente(
  tenant: number,
  nombre: string,
  telefono: string,
  canonical: string | null,
): Promise<number> {
  const [result] = await pool.query<ResultSetHeader>(
    "INSERT INTO clientes (local_id, nombre, telefono, telefono_normalizado) VALUES (?, ?, ?, ?)",
    [tenant, nombre, telefono, canonical],
  );
  return result.insertId;
}

async function createMascota(
  tenant: number,
  nombre: string,
  raza: string | null = null,
  observaciones: string | null = null,
): Promise<number> {
  const [result] = await pool.query<ResultSetHeader>(
    `INSERT INTO mascotas (local_id, nombre, raza, observaciones, activo, reserva_online_habilitada)
     VALUES (?, ?, ?, ?, 1, 0)`,
    [tenant, nombre, raza, observaciones],
  );
  return result.insertId;
}

async function link(tenant: number, mascotaId: number, clienteId: number): Promise<void> {
  await pool.query(
    "INSERT INTO mascota_clientes (local_id, mascota_id, cliente_id) VALUES (?, ?, ?)",
    [tenant, mascotaId, clienteId],
  );
}

interface TurnoFixture {
  fecha: string;
  hora?: string;
  horaFin?: string;
  estado?: string;
  clienteId: number | null;
  clienteNombre: string;
  clienteTelefono: string;
  mascotaId: number;
  servicioNombre: string;
  duracion?: number;
}

async function createTurno(tenant: number, data: TurnoFixture): Promise<number> {
  const [result] = await pool.query<ResultSetHeader>(
    `INSERT INTO turnos
      (local_id, fecha, hora, hora_fin, estado, cliente_id, cliente_nombre, cliente_telefono,
       mascota_id, estilista_id, alta_exigencia_snapshot, servicio_nombre_snapshot, duracion_servicio_snapshot)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)`,
    [
      tenant,
      data.fecha,
      data.hora ?? "10:00:00",
      data.horaFin ?? "11:00:00",
      data.estado ?? "completado",
      data.clienteId,
      data.clienteNombre,
      data.clienteTelefono,
      data.mascotaId,
      data.servicioNombre,
      data.duracion ?? 90,
    ],
  );
  return result.insertId;
}

async function createExtra(turnoId: number, nombre: string, duracion: number): Promise<void> {
  await pool.query(
    "INSERT INTO turno_extras (turno_id, extra_id, nombre_snapshot, duracion_minutos) VALUES (?, NULL, ?, ?)",
    [turnoId, nombre, duracion],
  );
}

before(async () => {
  hoy = contextoRecurrenciaPet(new Date()).hoyArgentina;
  localId = await createLocal("PET_GROOMING");
  otherPetLocalId = await createLocal("PET_GROOMING");
  beautyLocalId = await createLocal("BEAUTY");

  anaId = await createCliente(localId, "Ana Historial", "11 2345-6789", normalizeClientPhone("+5491123456789"));
  juanId = await createCliente(localId, "Juan Historial", "11 7788-9900", normalizeClientPhone("1177889900"));
  sinTurnosId = await createCliente(localId, "Sin Turnos", "11 0000-0000", null);
  foreignClienteId = await createCliente(
    otherPetLocalId,
    "Cliente Extranjero",
    "11 3333-3333",
    normalizeClientPhone("+5491133333333"),
  );

  firulaisId = await createMascota(localId, "Firulais", "Mestizo", "Se pone nervioso con el secador");
  michiId = await createMascota(localId, "Michi", "Siames", "Come poco");
  foreignMascotaId = await createMascota(otherPetLocalId, "Mascota Extranjera");

  await link(localId, firulaisId, anaId);
  await link(localId, firulaisId, juanId);
  await link(localId, michiId, anaId);
  await link(otherPetLocalId, foreignMascotaId, foreignClienteId);

  turnoBanoId = await createTurno(localId, {
    fecha: sumarDiasCalendarioPet(hoy, -10),
    clienteId: anaId,
    clienteNombre: "Ana Historial",
    clienteTelefono: "11 2345-6789",
    mascotaId: firulaisId,
    servicioNombre: "Baño snapshot",
  });
  await createExtra(turnoBanoId, "Corte de uñas", 15);
  await createTurno(localId, {
    fecha: sumarDiasCalendarioPet(hoy, -40),
    clienteId: anaId,
    clienteNombre: "Ana Historial",
    clienteTelefono: "11 2345-6789",
    mascotaId: firulaisId,
    servicioNombre: "Corte viejo",
  });
  turnoProximoId = await createTurno(localId, {
    fecha: sumarDiasCalendarioPet(hoy, 5),
    estado: "activo",
    clienteId: anaId,
    clienteNombre: "Ana Historial",
    clienteTelefono: "11 2345-6789",
    mascotaId: firulaisId,
    servicioNombre: "Baño futuro",
  });
  await createTurno(localId, {
    fecha: sumarDiasCalendarioPet(hoy, -3),
    estado: "cancelado",
    clienteId: anaId,
    clienteNombre: "Ana Historial",
    clienteTelefono: "11 2345-6789",
    mascotaId: firulaisId,
    servicioNombre: "Cancelado",
  });
  await createTurno(localId, {
    fecha: sumarDiasCalendarioPet(hoy, -5),
    clienteId: anaId,
    clienteNombre: "Ana Historial",
    clienteTelefono: "11 2345-6789",
    mascotaId: michiId,
    servicioNombre: "Baño michi",
    duracion: 60,
  });
  await createTurno(localId, {
    fecha: sumarDiasCalendarioPet(hoy, 2),
    estado: "pendiente_pago",
    clienteId: anaId,
    clienteNombre: "Ana Historial",
    clienteTelefono: "11 2345-6789",
    mascotaId: firulaisId,
    servicioNombre: "Pendiente",
  });
  turnoJuanId = await createTurno(localId, {
    fecha: sumarDiasCalendarioPet(hoy, -20),
    clienteId: juanId,
    clienteNombre: "Juan Historial",
    clienteTelefono: "11 7788-9900",
    mascotaId: firulaisId,
    servicioNombre: "Baño Juan",
  });
  await createTurno(otherPetLocalId, {
    fecha: sumarDiasCalendarioPet(hoy, -7),
    clienteId: foreignClienteId,
    clienteNombre: "Cliente Extranjero",
    clienteTelefono: "11 3333-3333",
    mascotaId: foreignMascotaId,
    servicioNombre: "Baño extranjero",
  });

  // Rename after the service to prove the history uses the current name, not a snapshot.
  await pool.query("UPDATE mascotas SET nombre = ? WHERE id = ? AND local_id = ?", ["Firulais Renombrado", firulaisId, localId]);

  const app = express();
  app.use("/api/pet/admin", petRouter);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  port = address.port;
});

beforeEach((t) => {
  assert.ok("mock" in t);
  t.mock.property(process, "env", { JWT_SECRET: secret });
});

after(async () => {
  const errors: unknown[] = [];
  try {
    if (server) {
      await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
    }
  } catch (error: unknown) {
    errors.push(error);
  }
  try {
    if (localIds.length > 0) {
      const placeholders = localIds.map(() => "?").join(",");
      await pool.query(
        `DELETE te FROM turno_extras te JOIN turnos t ON t.id = te.turno_id WHERE t.local_id IN (${placeholders})`,
        localIds,
      );
      await pool.query(`DELETE FROM turnos WHERE local_id IN (${placeholders})`, localIds);
      await pool.query(`DELETE FROM mascota_clientes WHERE local_id IN (${placeholders})`, localIds);
      await pool.query(`DELETE FROM mascotas WHERE local_id IN (${placeholders})`, localIds);
      await pool.query(`DELETE FROM clientes WHERE local_id IN (${placeholders})`, localIds);
      await pool.query(`DELETE FROM locales WHERE id IN (${placeholders})`, localIds);
    }
  } catch (error: unknown) {
    errors.push(error);
  } finally {
    try { await pool.end(); } catch (error: unknown) { errors.push(error); }
  }
  if (errors.length > 0) throw errors[0];
});

test("rechaza sin sesión, BEAUTY y datos de otro tenant", async () => {
  assert.equal((await http("/historial/clientes", null)).status, 401);
  assert.equal((await http("/historial/clientes", token(beautyLocalId))).status, 403);
  assert.equal((await http(`/historial/clientes/${foreignClienteId}`)).status, 404);
  assert.equal((await http(`/historial/clientes/${foreignClienteId}/servicios`)).status, 404);
  assert.equal((await http(`/historial/mascotas/${foreignMascotaId}`)).status, 404);
  assert.equal((await http(`/historial/mascotas/${foreignMascotaId}/servicios`)).status, 404);

  const otherList = await json<Pagina<ClienteListadoItem>>("/historial/clientes", token(otherPetLocalId));
  assert.deepEqual(otherList.items.map((item) => item.nombre), ["Cliente Extranjero"]);
});

test("lista de clientes: último completado, próximo activo, días y orden con nulos al final", async () => {
  const page = await json<Pagina<ClienteListadoItem>>("/historial/clientes");
  assert.deepEqual(page.items.map((item) => item.nombre), ["Ana Historial", "Juan Historial", "Sin Turnos"]);

  const ana = page.items[0];
  assert.equal(ana.ultimoServicio?.servicioNombre, "Baño michi");
  assert.equal(ana.ultimoServicio?.fecha, sumarDiasCalendarioPet(hoy, -5));
  assert.equal(ana.ultimoServicio?.mascotaNombre, "Michi");
  assert.equal(ana.diasDesdeUltimoServicio, 5);
  assert.equal(ana.proximoTurno?.turnoId, turnoProximoId);
  assert.equal(ana.proximoTurno?.estado, "activo");
  assert.equal(ana.serviciosCompletados, 3);
  assert.deepEqual(ana.mascotas.map((mascota) => mascota.nombre).sort(), ["Firulais Renombrado", "Michi"]);
  assert.equal(ana.whatsappDigits, "5491123456789");

  const juan = page.items[1];
  assert.equal(juan.ultimoServicio?.servicioNombre, "Baño Juan");
  assert.equal(juan.serviciosCompletados, 1);

  const sinTurnos = page.items[2];
  assert.equal(sinTurnos.ultimoServicio, null);
  assert.equal(sinTurnos.diasDesdeUltimoServicio, null);
  assert.equal(sinTurnos.proximoTurno, null);
  assert.equal(sinTurnos.serviciosCompletados, 0);
  assert.equal(sinTurnos.whatsappDigits, null);
  assert.deepEqual(sinTurnos.mascotas, []);
});

test("búsqueda por nombre, teléfono canónico y mascota", async () => {
  const porNombre = await json<Pagina<ClienteListadoItem>>(`/historial/clientes?q=${encodeURIComponent("Sin")}`);
  assert.deepEqual(porNombre.items.map((item) => item.nombre), ["Sin Turnos"]);

  const porTelefono = await json<Pagina<ClienteListadoItem>>(`/historial/clientes?q=${encodeURIComponent("+5491123456789")}`);
  assert.deepEqual(porTelefono.items.map((item) => item.nombre), ["Ana Historial"]);

  const porMascota = await json<Pagina<ClienteListadoItem>>(`/historial/clientes?q=${encodeURIComponent("Michi")}`);
  assert.deepEqual(porMascota.items.map((item) => item.nombre), ["Ana Historial"]);

  const mascotas = await json<Pagina<MascotaListadoItem>>(`/historial/mascotas?q=${encodeURIComponent("Juan")}`);
  assert.deepEqual(mascotas.items.map((item) => item.nombre), ["Firulais Renombrado"]);
});

test("búsqueda de mascotas por teléfono visible y canónico del responsable dentro del local", async () => {
  for (const term of ["2345-6789", "+5491123456789"]) {
    const path = `/historial/mascotas?q=${encodeURIComponent(term)}`;
    const matching = await json<Pagina<MascotaListadoItem>>(path);
    assert.deepEqual(matching.items.map(({ id }) => id), [michiId, firulaisId]);
    const other = await json<Pagina<MascotaListadoItem>>(path, token(otherPetLocalId));
    assert.deepEqual(other.items, []);
  }
});

test("no-store en los seis endpoints de historial, incluso ante rechazos", async () => {
  for (const path of [
    "/historial/clientes", `/historial/clientes/${anaId}`, `/historial/clientes/${anaId}/servicios`,
    "/historial/mascotas", `/historial/mascotas/${firulaisId}`, `/historial/mascotas/${firulaisId}/servicios`,
  ]) {
    const response = await http(path);
    assert.equal(response.status, 200, response.body);
    assert.equal(response.cacheControl, "no-store", path);
  }
  for (const [path, bearer, status] of [
    ["/historial/clientes", null, 401],
    ["/historial/mascotas", token(beautyLocalId), 403],
    ["/historial/mascotas", token(localId, "estilista"), 403],
    [`/historial/clientes/${foreignClienteId}`, token(localId), 404],
  ] as const) {
    const response = await http(path, bearer);
    assert.equal(response.status, status, response.body);
    assert.equal(response.cacheControl, "no-store", path);
  }
});

test("paginación de listas con cursor estable y sin duplicados", async () => {
  const names: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 4; page++) {
    const query = new URLSearchParams({ limit: "1" });
    if (cursor) query.set("cursor", cursor);
    const body = await json<Pagina<ClienteListadoItem>>(`/historial/clientes?${query.toString()}`);
    names.push(...body.items.map((item) => item.nombre));
    cursor = body.nextCursor;
    if (!body.hasMore) break;
  }
  assert.deepEqual(names, ["Ana Historial", "Juan Historial", "Sin Turnos"]);
});

test("validación de query y cursor", async () => {
  async function assertError(path: string, code: string): Promise<void> {
    const response = await http(path);
    assert.equal(response.status, 400);
    assert.equal(JSON.parse(response.body).code, code);
  }
  const clientes = "/historial/clientes";
  for (const query of ["q=a", "limit=99"]) {
    await assertError(`${clientes}?${query}`, "PET_HISTORIAL_INVALID_QUERY");
  }
  for (const cursor of ["", "a".repeat(2049), "abc=", "no-es-json", "e31", "eyKAIjoxfQ"]) {
    await assertError(`${clientes}?cursor=${encodeURIComponent(cursor)}`, "PET_HISTORIAL_INVALID_CURSOR");
  }
  await assertError(`${clientes}?cursor=aa&cursor=bb`, "PET_HISTORIAL_INVALID_CURSOR");
  assert.equal((await http("/historial/clientes/abc")).status, 400);
  const first = await json<Pagina<ClienteListadoItem>>(`${clientes}?limit=1`);
  assert.ok(first.nextCursor);
  const cursor = encodeURIComponent(first.nextCursor);
  await assertError(`${clientes}?cursor=${cursor}&q=Ana`, "PET_HISTORIAL_INVALID_CURSOR");
  await assertError(`/historial/mascotas?cursor=${cursor}`, "PET_HISTORIAL_INVALID_CURSOR");

  const history = await json<Pagina<ServicioHistoricoCliente>>(`${clientes}/${anaId}/servicios?limit=1`);
  assert.ok(history.nextCursor);
  await assertError(`${clientes}/${juanId}/servicios?cursor=${history.nextCursor}`, "PET_HISTORIAL_INVALID_CURSOR");
  await assertError(`/historial/mascotas/${firulaisId}/servicios?cursor=${history.nextCursor}`, "PET_HISTORIAL_INVALID_CURSOR");
  const payload = JSON.parse(Buffer.from(history.nextCursor, "base64url").toString("utf8"));
  const invalidTime = Buffer.from(JSON.stringify({ ...payload, h: "99:00:00" })).toString("base64url");
  await assertError(`${clientes}/${anaId}/servicios?cursor=${invalidTime}`, "PET_HISTORIAL_INVALID_CURSOR");
});

test("detalle de cliente con mascotas actuales, observaciones y resumen", async () => {
  const detalle = await json<ClienteDetalle>(`/historial/clientes/${anaId}`);
  assert.equal(detalle.cliente.nombre, "Ana Historial");
  assert.equal(detalle.cliente.whatsappDigits, "5491123456789");
  assert.deepEqual(detalle.mascotasActuales.map((mascota) => mascota.nombre).sort(), ["Firulais Renombrado", "Michi"]);
  const firulais = detalle.mascotasActuales.find((mascota) => mascota.id === firulaisId);
  assert.equal(firulais?.observaciones, "Se pone nervioso con el secador");
  assert.equal(detalle.resumen.ultimoServicio?.servicioNombre, "Baño michi");
  assert.equal(detalle.resumen.serviciosCompletados, 3);
  assert.equal(detalle.resumen.proximoTurno?.turnoId, turnoProximoId);

  const sinTurnos = await json<ClienteDetalle>(`/historial/clientes/${sinTurnosId}`);
  assert.equal(sinTurnos.cliente.whatsappDigits, null);
  assert.equal(sinTurnos.resumen.ultimoServicio, null);
  assert.equal(sinTurnos.resumen.proximoTurno, null);
  assert.equal(sinTurnos.resumen.serviciosCompletados, 0);
});

test("historial de cliente: solo completados, snapshots y extras, sin importes", async () => {
  const page = await json<Pagina<ServicioHistoricoCliente>>(`/historial/clientes/${anaId}/servicios`);
  assert.deepEqual(page.items.map((item) => item.fecha), [
    sumarDiasCalendarioPet(hoy, -5),
    sumarDiasCalendarioPet(hoy, -10),
    sumarDiasCalendarioPet(hoy, -40),
  ]);
  assert.ok(page.items.every((item) => item.estado === "completado"));
  const bano = page.items.find((item) => item.turnoId === turnoBanoId);
  assert.deepEqual(bano?.servicio, { nombre: "Baño snapshot", duracionMinutos: 90 });
  assert.deepEqual(bano?.extras, [{ nombre: "Corte de uñas", duracionMinutos: 15 }]);
  assert.equal(JSON.stringify(page).includes("importe"), false);

  const first = await json<Pagina<ServicioHistoricoCliente>>(`/historial/clientes/${anaId}/servicios?limit=1`);
  assert.equal(first.hasMore, true);
  const second = await json<Pagina<ServicioHistoricoCliente>>(
    `/historial/clientes/${anaId}/servicios?limit=1&cursor=${encodeURIComponent(first.nextCursor!)}`,
  );
  assert.equal(second.items[0].turnoId, page.items[1].turnoId);
  assert.notEqual(first.items[0].turnoId, second.items[0].turnoId);
});

test("lista y detalle de mascotas con responsables actuales e historial por mascota", async () => {
  const page = await json<Pagina<MascotaListadoItem>>("/historial/mascotas");
  assert.deepEqual(page.items.map((item) => item.nombre), ["Michi", "Firulais Renombrado"]);
  const firulais = page.items[1];
  assert.equal(firulais.ultimoServicio?.servicioNombre, "Baño snapshot");
  assert.equal(firulais.serviciosCompletados, 3);
  assert.deepEqual(firulais.responsables.map((r) => r.nombre).sort(), ["Ana Historial", "Juan Historial"]);
  assert.equal(firulais.observaciones, "Se pone nervioso con el secador");

  const detalle = await json<MascotaDetalle>(`/historial/mascotas/${firulaisId}`);
  assert.equal(detalle.mascota.nombre, "Firulais Renombrado");
  assert.equal(detalle.responsablesActuales.length, 2);
  assert.equal(detalle.resumen.serviciosCompletados, 3);

  const historial = await json<Pagina<ServicioHistoricoMascota>>(`/historial/mascotas/${firulaisId}/servicios`);
  assert.equal(historial.items.length, 3);
  assert.equal(historial.items[0].mascota.nombre, "Firulais Renombrado");
  const juanTurno = historial.items.find((item) => item.turnoId === turnoJuanId);
  assert.deepEqual(juanTurno?.responsable, {
    id: juanId,
    nombre: "Juan Historial",
    telefono: "11 7788-9900",
  });
  assert.equal(JSON.stringify(historial).includes("importe"), false);
});

test("EXPLAIN de las consultas nuevas en MySQL local", async (t) => {
  const contexto = contextoRecurrenciaPet(new Date());
  const listadoClientes = buildClientesListadoQuery(localId, "", null, 20);
  const listadoMascotas = buildMascotasListadoQuery(localId, "", null, 20);
  const historialCliente = buildHistorialClienteQuery(localId, anaId, null, 20);
  const historialMascota = buildHistorialMascotaQuery(localId, firulaisId, null, 20);
  const proximoClienteSql = sqlProximosClientes(1);
  const proximoMascotaSql = sqlProximosMascotas(1);
  const cases: Array<[string, string, unknown[]]> = [
    ["clientes", listadoClientes.sql, listadoClientes.values],
    ["mascotas", listadoMascotas.sql, listadoMascotas.values],
    ["historial_cliente", historialCliente.sql, historialCliente.values],
    ["historial_mascota", historialMascota.sql, historialMascota.values],
    ["proximo_cliente", proximoClienteSql, [localId, anaId, contexto.hoyArgentina, contexto.hoyArgentina, contexto.horaArgentina, localId]],
    ["proximo_mascota", proximoMascotaSql, [localId, firulaisId, contexto.hoyArgentina, contexto.hoyArgentina, contexto.horaArgentina, localId]],
  ];
  for (const [name, sql, values] of cases) {
    const [rows] = await pool.query<RowDataPacket[]>(`EXPLAIN ${sql}`, values);
    assert.ok(rows.length > 0, `${name} debe producir plan`);
    t.diagnostic(`${name}: ${rows.map((row) => `${String(row.table)}:${String(row.type)}:${String(row.key ?? "NULL")}`).join(" | ")}`);
  }
});
