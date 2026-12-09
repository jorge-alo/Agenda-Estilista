import type { RowDataPacket } from "mysql2";
import { pool } from "../../../config/db";
import {
  InvalidClientPhoneError,
  normalizeClientPhone,
} from "../../../shared/phone/normalizeClientPhone";
import { contextoRecurrenciaPet } from "../recordatorios/recurrencia.time";
import {
  decodeHistorialCursor,
  decodeListaCursor,
  encodeHistorialCursor,
  encodeListaCursor,
  HistorialPetError,
  type ClienteDetalle,
  type ClienteListadoItem,
  type HistorialCursor,
  type HistorialListadoQuery,
  type ListaCursor,
  type MascotaActualCliente,
  type MascotaDetalle,
  type MascotaListadoItem,
  type MascotaResumenCliente,
  type Pagina,
  type ProximoTurno,
  type ResponsableResumen,
  type ServicioHistoricoCliente,
  type ServicioHistoricoMascota,
  type UltimoServicioCliente,
  type UltimoServicioMascota,
} from "./historial.types";

const MS_POR_DIA = 86_400_000;

function searchPattern(text: string): string {
  return `%${text.replace(/[!%_\\]/g, (char) => `!${char}`)}%`;
}

export function whatsappDigitsFromCanonical(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  try {
    const normalized = normalizeClientPhone(value);
    if (!normalized.startsWith("+")) return null;
    const digits = normalized.slice(1);
    return /^\d{8,15}$/.test(digits) ? digits : null;
  } catch {
    return null;
  }
}

function diasDesde(fecha: string, hoy: string): number | null {
  const desde = Date.parse(`${fecha}T00:00:00.000Z`);
  const hasta = Date.parse(`${hoy}T00:00:00.000Z`);
  if (!Number.isFinite(desde) || !Number.isFinite(hasta)) return null;
  return Math.round((hasta - desde) / MS_POR_DIA);
}

function canonicalDeBusqueda(q: string): string | null {
  if (!/^[+\d\s().-]+$/.test(q) || !/\d/.test(q)) return null;
  try {
    return normalizeClientPhone(q);
  } catch (error: unknown) {
    if (error instanceof InvalidClientPhoneError) return null;
    throw error;
  }
}

function buildClienteSearch(q: string): { sql: string; values: unknown[] } {
  if (q === "") return { sql: "", values: [] };
  const pattern = searchPattern(q);
  const canonical = canonicalDeBusqueda(q);
  const values: unknown[] = [pattern, pattern];
  let phoneSql = "";
  if (canonical !== null) {
    phoneSql += " OR c.telefono_normalizado = ?";
    values.push(canonical);
  } else {
    phoneSql += " OR c.telefono_normalizado LIKE ? ESCAPE '!'";
    values.push(pattern);
  }
  phoneSql += " OR (c.telefono_normalizado IS NULL AND c.telefono LIKE ? ESCAPE '!')";
  values.push(pattern);
  const sql = ` AND (c.nombre LIKE ? ESCAPE '!' OR c.telefono LIKE ? ESCAPE '!'${phoneSql}
    OR EXISTS (
      SELECT 1 FROM mascota_clientes mc
      JOIN mascotas m ON m.id = mc.mascota_id AND m.local_id = mc.local_id
      WHERE mc.local_id = c.local_id AND mc.cliente_id = c.id
        AND m.nombre LIKE ? ESCAPE '!'
    ))`;
  values.push(pattern);
  return { sql, values };
}

function buildMascotaSearch(q: string): { sql: string; values: unknown[] } {
  if (q === "") return { sql: "", values: [] };
  const pattern = searchPattern(q);
  const canonical = canonicalDeBusqueda(q);
  const values: unknown[] = [pattern, pattern];
  let phoneSql = "";
  if (canonical !== null) {
    phoneSql += " OR c.telefono_normalizado = ?";
    values.push(canonical);
  } else {
    phoneSql += " OR c.telefono_normalizado LIKE ? ESCAPE '!'";
    values.push(pattern);
  }
  phoneSql += " OR c.telefono LIKE ? ESCAPE '!'";
  values.push(pattern);
  const sql = ` AND (m.nombre LIKE ? ESCAPE '!' OR EXISTS (
    SELECT 1 FROM mascota_clientes mc
    JOIN clientes c ON c.id = mc.cliente_id AND c.local_id = mc.local_id
    WHERE mc.mascota_id = m.id AND mc.local_id = m.local_id
      AND (c.nombre LIKE ? ESCAPE '!'${phoneSql})
  ))`;
  return { sql, values };
}

export const SQL_ULTIMO_CLIENTE_SUBQUERY = `
  SELECT t.cliente_id, t.id AS turno_id,
    DATE_FORMAT(t.fecha, '%Y-%m-%d') AS fecha,
    t.mascota_id, t.servicio_nombre_snapshot,
    COUNT(*) OVER (PARTITION BY t.cliente_id) AS total_completados,
    ROW_NUMBER() OVER (PARTITION BY t.cliente_id ORDER BY t.fecha DESC, t.hora DESC, t.id DESC) AS rn
  FROM turnos t
  WHERE t.local_id = ? AND t.cliente_id IS NOT NULL
    AND t.mascota_id IS NOT NULL AND t.estado = 'completado'`;

export const SQL_ULTIMO_MASCOTA_SUBQUERY = `
  SELECT t.mascota_id, t.id AS turno_id,
    DATE_FORMAT(t.fecha, '%Y-%m-%d') AS fecha,
    t.servicio_nombre_snapshot,
    COUNT(*) OVER (PARTITION BY t.mascota_id) AS total_completados,
    ROW_NUMBER() OVER (PARTITION BY t.mascota_id ORDER BY t.fecha DESC, t.hora DESC, t.id DESC) AS rn
  FROM turnos t
  WHERE t.local_id = ? AND t.mascota_id IS NOT NULL AND t.estado = 'completado'`;

function clienteCursorSql(cursor: ListaCursor | null, values: unknown[]): string {
  if (cursor === null) return "";
  if (cursor.f === null) {
    values.push(cursor.n, cursor.n, cursor.i);
    return " AND lc.fecha IS NULL AND (c.nombre > ? OR (c.nombre = ? AND c.id > ?))";
  }
  values.push(cursor.f, cursor.f, cursor.n, cursor.n, cursor.i);
  return ` AND (lc.fecha < ? OR (lc.fecha = ? AND (c.nombre > ? OR (c.nombre = ? AND c.id > ?)))
    OR lc.fecha IS NULL)`;
}

function mascotaCursorSql(cursor: ListaCursor | null, values: unknown[]): string {
  if (cursor === null) return "";
  if (cursor.f === null) {
    values.push(cursor.n, cursor.n, cursor.i);
    return " AND lm.fecha IS NULL AND (m.nombre > ? OR (m.nombre = ? AND m.id > ?))";
  }
  values.push(cursor.f, cursor.f, cursor.n, cursor.n, cursor.i);
  return ` AND (lm.fecha < ? OR (lm.fecha = ? AND (m.nombre > ? OR (m.nombre = ? AND m.id > ?)))
    OR lm.fecha IS NULL)`;
}

export function buildClientesListadoQuery(
  localId: number,
  q: string,
  cursor: ListaCursor | null,
  limit: number,
): { sql: string; values: unknown[] } {
  const values: unknown[] = [localId, localId];
  const search = buildClienteSearch(q);
  values.push(...search.values);
  const cursorSql = clienteCursorSql(cursor, values);
  values.push(limit + 1);
  return {
    values,
    sql: `SELECT c.id, c.nombre, c.telefono, c.telefono_normalizado,
        lc.turno_id AS ultimo_turno_id, lc.fecha AS ultima_fecha,
        lc.mascota_id AS ultima_mascota_id, um.nombre AS ultima_mascota_nombre,
        lc.servicio_nombre_snapshot AS ultimo_servicio_nombre,
        COALESCE(lc.total_completados, 0) AS total_completados
      FROM clientes c
      LEFT JOIN (${SQL_ULTIMO_CLIENTE_SUBQUERY}) lc ON lc.cliente_id = c.id AND lc.rn = 1
      LEFT JOIN mascotas um ON um.id = lc.mascota_id AND um.local_id = c.local_id
      WHERE c.local_id = ?${search.sql}${cursorSql}
      ORDER BY (lc.fecha IS NULL) ASC, lc.fecha DESC, c.nombre ASC, c.id ASC
      LIMIT ?`,
  };
}

export function buildMascotasListadoQuery(
  localId: number,
  q: string,
  cursor: ListaCursor | null,
  limit: number,
): { sql: string; values: unknown[] } {
  const values: unknown[] = [localId, localId];
  const search = buildMascotaSearch(q);
  values.push(...search.values);
  const cursorSql = mascotaCursorSql(cursor, values);
  values.push(limit + 1);
  return {
    values,
    sql: `SELECT m.id, m.nombre, m.raza, m.activo, m.observaciones,
        lm.turno_id AS ultimo_turno_id, lm.fecha AS ultima_fecha,
        lm.servicio_nombre_snapshot AS ultimo_servicio_nombre,
        COALESCE(lm.total_completados, 0) AS total_completados
      FROM mascotas m
      LEFT JOIN (${SQL_ULTIMO_MASCOTA_SUBQUERY}) lm ON lm.mascota_id = m.id AND lm.rn = 1
      WHERE m.local_id = ?${search.sql}${cursorSql}
      ORDER BY (lm.fecha IS NULL) ASC, lm.fecha DESC, m.nombre ASC, m.id ASC
      LIMIT ?`,
  };
}

export function sqlProximosClientes(cantidad: number): string {
  const placeholders = Array.from({ length: cantidad }, () => "?").join(",");
  return `SELECT x.cliente_id, x.turno_id, x.fecha, x.hora, x.mascota_id,
      m.nombre AS mascota_nombre
    FROM (
      SELECT t.cliente_id, t.id AS turno_id,
        DATE_FORMAT(t.fecha, '%Y-%m-%d') AS fecha,
        TIME_FORMAT(t.hora, '%H:%i') AS hora,
        t.mascota_id,
        ROW_NUMBER() OVER (PARTITION BY t.cliente_id ORDER BY t.fecha ASC, t.hora ASC, t.id ASC) AS rn
      FROM turnos t
      WHERE t.local_id = ? AND t.estado = 'activo' AND t.mascota_id IS NOT NULL
        AND t.cliente_id IN (${placeholders})
        AND (t.fecha > ? OR (t.fecha = ? AND t.hora >= ?))
    ) x
    JOIN mascotas m ON m.id = x.mascota_id AND m.local_id = ?
    WHERE x.rn = 1`;
}

export function sqlProximosMascotas(cantidad: number): string {
  const placeholders = Array.from({ length: cantidad }, () => "?").join(",");
  return `SELECT x.mascota_id, x.turno_id, x.fecha, x.hora,
      m.nombre AS mascota_nombre
    FROM (
      SELECT t.mascota_id, t.id AS turno_id,
        DATE_FORMAT(t.fecha, '%Y-%m-%d') AS fecha,
        TIME_FORMAT(t.hora, '%H:%i') AS hora,
        ROW_NUMBER() OVER (PARTITION BY t.mascota_id ORDER BY t.fecha ASC, t.hora ASC, t.id ASC) AS rn
      FROM turnos t
      WHERE t.local_id = ? AND t.estado = 'activo' AND t.mascota_id IS NOT NULL
        AND t.mascota_id IN (${placeholders})
        AND (t.fecha > ? OR (t.fecha = ? AND t.hora >= ?))
    ) x
    JOIN mascotas m ON m.id = x.mascota_id AND m.local_id = ?
    WHERE x.rn = 1`;
}

export function buildHistorialClienteQuery(
  localId: number,
  clienteId: number,
  cursor: HistorialCursor | null,
  limit: number,
): { sql: string; values: unknown[] } {
  const values: unknown[] = [localId, clienteId];
  let cursorSql = "";
  if (cursor !== null) {
    cursorSql = ` AND (t.fecha < ? OR (t.fecha = ? AND (t.hora < ? OR (t.hora = ? AND t.id < ?))))`;
    values.push(cursor.f, cursor.f, cursor.h, cursor.h, cursor.i);
  }
  values.push(limit + 1);
  return {
    values,
    sql: `SELECT t.id AS turno_id, DATE_FORMAT(t.fecha, '%Y-%m-%d') AS fecha,
        TIME_FORMAT(t.hora, '%H:%i') AS hora, TIME_FORMAT(t.hora, '%H:%i:%s') AS hora_key,
        t.estado, t.mascota_id, m.nombre AS mascota_nombre,
        t.servicio_nombre_snapshot, t.duracion_servicio_snapshot
      FROM turnos t
      JOIN mascotas m ON m.id = t.mascota_id AND m.local_id = t.local_id
      WHERE t.local_id = ? AND t.cliente_id = ?
        AND t.estado = 'completado' AND t.mascota_id IS NOT NULL${cursorSql}
      ORDER BY t.fecha DESC, t.hora DESC, t.id DESC
      LIMIT ?`,
  };
}

export function buildHistorialMascotaQuery(
  localId: number,
  mascotaId: number,
  cursor: HistorialCursor | null,
  limit: number,
): { sql: string; values: unknown[] } {
  const values: unknown[] = [localId, mascotaId];
  let cursorSql = "";
  if (cursor !== null) {
    cursorSql = ` AND (t.fecha < ? OR (t.fecha = ? AND (t.hora < ? OR (t.hora = ? AND t.id < ?))))`;
    values.push(cursor.f, cursor.f, cursor.h, cursor.h, cursor.i);
  }
  values.push(limit + 1);
  return {
    values,
    sql: `SELECT t.id AS turno_id, DATE_FORMAT(t.fecha, '%Y-%m-%d') AS fecha,
        TIME_FORMAT(t.hora, '%H:%i') AS hora, TIME_FORMAT(t.hora, '%H:%i:%s') AS hora_key,
        t.estado, t.mascota_id, m.nombre AS mascota_nombre,
        t.cliente_id, t.cliente_nombre, t.cliente_telefono,
        t.servicio_nombre_snapshot, t.duracion_servicio_snapshot
      FROM turnos t
      JOIN mascotas m ON m.id = t.mascota_id AND m.local_id = t.local_id
      WHERE t.local_id = ? AND t.mascota_id = ?
        AND t.estado = 'completado' AND t.mascota_id IS NOT NULL${cursorSql}
      ORDER BY t.fecha DESC, t.hora DESC, t.id DESC
      LIMIT ?`,
  };
}

interface ClienteListadoRow extends RowDataPacket {
  id: number;
  nombre: string;
  telefono: string;
  telefono_normalizado: string | null;
  ultimo_turno_id: number | null;
  ultima_fecha: string | null;
  ultima_mascota_id: number | null;
  ultima_mascota_nombre: string | null;
  ultimo_servicio_nombre: string | null;
  total_completados: number;
}

interface MascotaListadoRow extends RowDataPacket {
  id: number;
  nombre: string;
  raza: string | null;
  activo: number;
  observaciones: string | null;
  ultimo_turno_id: number | null;
  ultima_fecha: string | null;
  ultimo_servicio_nombre: string | null;
  total_completados: number;
}

interface MascotaDeClienteRow extends RowDataPacket {
  cliente_id: number;
  id: number;
  nombre: string;
  activo: number;
}

interface MascotaActualRow extends RowDataPacket {
  cliente_id: number;
  id: number;
  nombre: string;
  raza: string | null;
  observaciones: string | null;
  activo: number;
}

interface ResponsableRow extends RowDataPacket {
  mascota_id: number;
  id: number;
  nombre: string;
  telefono: string;
  telefono_normalizado: string | null;
}

interface ProximoClienteRow extends RowDataPacket {
  cliente_id: number;
  turno_id: number;
  fecha: string;
  hora: string;
  mascota_id: number;
  mascota_nombre: string;
}

interface ProximoMascotaRow extends RowDataPacket {
  mascota_id: number;
  turno_id: number;
  fecha: string;
  hora: string;
  mascota_nombre: string;
}

interface ClienteBaseRow extends RowDataPacket {
  id: number;
  nombre: string;
  telefono: string;
  telefono_normalizado: string | null;
}

interface UltimoClienteRow extends RowDataPacket {
  turno_id: number;
  fecha: string;
  mascota_id: number;
  mascota_nombre: string;
  servicio_nombre_snapshot: string;
  total_completados: number;
}

interface UltimoMascotaRow extends RowDataPacket {
  turno_id: number;
  fecha: string;
  servicio_nombre_snapshot: string;
  total_completados: number;
}

interface MascotaBaseRow extends RowDataPacket {
  id: number;
  nombre: string;
  raza: string | null;
  fecha_nacimiento: string | null;
  sexo: string | null;
  tamano: string | null;
  tipo_pelo: string | null;
  observaciones: string | null;
  activo: number;
}

interface HistorialClienteRow extends RowDataPacket {
  turno_id: number;
  fecha: string;
  hora: string;
  hora_key: string;
  estado: string;
  mascota_id: number;
  mascota_nombre: string;
  servicio_nombre_snapshot: string;
  duracion_servicio_snapshot: number;
}

interface HistorialMascotaRow extends HistorialClienteRow {
  cliente_id: number | null;
  cliente_nombre: string;
  cliente_telefono: string;
}

interface ExtraRow extends RowDataPacket {
  turno_id: number;
  nombre_snapshot: string;
  duracion_minutos: number;
}

async function cargarMascotasDeClientes(
  localId: number,
  ids: number[],
): Promise<Map<number, MascotaResumenCliente[]>> {
  const result = new Map<number, MascotaResumenCliente[]>();
  if (ids.length === 0) return result;
  const [rows] = await pool.query<MascotaDeClienteRow[]>(
    `SELECT mc.cliente_id, m.id, m.nombre, m.activo
     FROM mascota_clientes mc
     JOIN mascotas m ON m.id = mc.mascota_id AND m.local_id = mc.local_id
     WHERE mc.local_id = ? AND mc.cliente_id IN (${ids.map(() => "?").join(",")})
     ORDER BY mc.cliente_id ASC, m.nombre ASC, m.id ASC`,
    [localId, ...ids],
  );
  for (const row of rows) {
    const list = result.get(row.cliente_id) ?? [];
    list.push({ id: row.id, nombre: row.nombre, activo: row.activo === 1 });
    result.set(row.cliente_id, list);
  }
  return result;
}

async function cargarMascotasActualesDeCliente(
  localId: number,
  clienteId: number,
): Promise<MascotaActualCliente[]> {
  const [rows] = await pool.query<MascotaActualRow[]>(
    `SELECT mc.cliente_id, m.id, m.nombre, m.raza, m.observaciones, m.activo
     FROM mascota_clientes mc
     JOIN mascotas m ON m.id = mc.mascota_id AND m.local_id = mc.local_id
     WHERE mc.local_id = ? AND mc.cliente_id = ?
     ORDER BY m.nombre ASC, m.id ASC`,
    [localId, clienteId],
  );
  return rows.map((row) => ({
    id: row.id,
    nombre: row.nombre,
    raza: row.raza,
    observaciones: row.observaciones,
    activo: row.activo === 1,
  }));
}

async function cargarResponsablesDeMascotas(
  localId: number,
  ids: number[],
): Promise<Map<number, ResponsableResumen[]>> {
  const result = new Map<number, ResponsableResumen[]>();
  if (ids.length === 0) return result;
  const [rows] = await pool.query<ResponsableRow[]>(
    `SELECT mc.mascota_id, c.id, c.nombre, c.telefono, c.telefono_normalizado
     FROM mascota_clientes mc
     JOIN clientes c ON c.id = mc.cliente_id AND c.local_id = mc.local_id
     WHERE mc.local_id = ? AND mc.mascota_id IN (${ids.map(() => "?").join(",")})
     ORDER BY mc.mascota_id ASC, c.nombre ASC, c.id ASC`,
    [localId, ...ids],
  );
  for (const row of rows) {
    const list = result.get(row.mascota_id) ?? [];
    list.push({
      id: row.id,
      nombre: row.nombre,
      telefono: row.telefono,
      whatsappDigits: whatsappDigitsFromCanonical(row.telefono_normalizado),
    });
    result.set(row.mascota_id, list);
  }
  return result;
}

async function cargarResponsablesDeMascota(
  localId: number,
  mascotaId: number,
): Promise<ResponsableResumen[]> {
  const [rows] = await pool.query<ResponsableRow[]>(
    `SELECT mc.mascota_id, c.id, c.nombre, c.telefono, c.telefono_normalizado
     FROM mascota_clientes mc
     JOIN clientes c ON c.id = mc.cliente_id AND c.local_id = mc.local_id
     WHERE mc.local_id = ? AND mc.mascota_id = ?
     ORDER BY c.nombre ASC, c.id ASC`,
    [localId, mascotaId],
  );
  return rows.map((row) => ({
    id: row.id,
    nombre: row.nombre,
    telefono: row.telefono,
    whatsappDigits: whatsappDigitsFromCanonical(row.telefono_normalizado),
  }));
}

async function cargarProximosDeClientes(
  localId: number,
  ids: number[],
  hoy: string,
  hora: string,
): Promise<Map<number, ProximoTurno>> {
  const result = new Map<number, ProximoTurno>();
  if (ids.length === 0) return result;
  const [rows] = await pool.query<ProximoClienteRow[]>(
    sqlProximosClientes(ids.length),
    [localId, ...ids, hoy, hoy, hora, localId],
  );
  for (const row of rows) {
    result.set(row.cliente_id, {
      turnoId: row.turno_id,
      fecha: row.fecha,
      hora: row.hora,
      mascotaId: row.mascota_id,
      mascotaNombre: row.mascota_nombre,
      estado: "activo",
    });
  }
  return result;
}

async function cargarProximoDeCliente(
  localId: number,
  clienteId: number,
  hoy: string,
  hora: string,
): Promise<ProximoTurno | null> {
  const [rows] = await pool.query<ProximoClienteRow[]>(
    sqlProximosClientes(1),
    [localId, clienteId, hoy, hoy, hora, localId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    turnoId: row.turno_id,
    fecha: row.fecha,
    hora: row.hora,
    mascotaId: row.mascota_id,
    mascotaNombre: row.mascota_nombre,
    estado: "activo",
  };
}

async function cargarProximosDeMascotas(
  localId: number,
  ids: number[],
  hoy: string,
  hora: string,
): Promise<Map<number, ProximoTurno>> {
  const result = new Map<number, ProximoTurno>();
  if (ids.length === 0) return result;
  const [rows] = await pool.query<ProximoMascotaRow[]>(
    sqlProximosMascotas(ids.length),
    [localId, ...ids, hoy, hoy, hora, localId],
  );
  for (const row of rows) {
    result.set(row.mascota_id, {
      turnoId: row.turno_id,
      fecha: row.fecha,
      hora: row.hora,
      mascotaId: row.mascota_id,
      mascotaNombre: row.mascota_nombre,
      estado: "activo",
    });
  }
  return result;
}

async function cargarProximoDeMascota(
  localId: number,
  mascotaId: number,
  hoy: string,
  hora: string,
): Promise<ProximoTurno | null> {
  const [rows] = await pool.query<ProximoMascotaRow[]>(
    sqlProximosMascotas(1),
    [localId, mascotaId, hoy, hoy, hora, localId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    turnoId: row.turno_id,
    fecha: row.fecha,
    hora: row.hora,
    mascotaId: row.mascota_id,
    mascotaNombre: row.mascota_nombre,
    estado: "activo",
  };
}

async function cargarUltimoDeCliente(
  localId: number,
  clienteId: number,
): Promise<{ ultimo: UltimoServicioCliente | null; total: number }> {
  const [rows] = await pool.query<UltimoClienteRow[]>(
    `SELECT t.id AS turno_id, DATE_FORMAT(t.fecha, '%Y-%m-%d') AS fecha,
        t.mascota_id, m.nombre AS mascota_nombre, t.servicio_nombre_snapshot,
        COUNT(*) OVER () AS total_completados
     FROM turnos t
     JOIN mascotas m ON m.id = t.mascota_id AND m.local_id = t.local_id
     WHERE t.local_id = ? AND t.cliente_id = ?
       AND t.estado = 'completado' AND t.mascota_id IS NOT NULL
     ORDER BY t.fecha DESC, t.hora DESC, t.id DESC
     LIMIT 1`,
    [localId, clienteId],
  );
  const row = rows[0];
  if (!row) return { ultimo: null, total: 0 };
  return {
    ultimo: {
      turnoId: row.turno_id,
      fecha: row.fecha,
      mascotaId: row.mascota_id,
      mascotaNombre: row.mascota_nombre,
      servicioNombre: row.servicio_nombre_snapshot,
    },
    total: Number(row.total_completados),
  };
}

async function cargarUltimoDeMascota(
  localId: number,
  mascotaId: number,
): Promise<{ ultimo: UltimoServicioMascota | null; total: number }> {
  const [rows] = await pool.query<UltimoMascotaRow[]>(
    `SELECT t.id AS turno_id, DATE_FORMAT(t.fecha, '%Y-%m-%d') AS fecha,
        t.servicio_nombre_snapshot, COUNT(*) OVER () AS total_completados
     FROM turnos t
     WHERE t.local_id = ? AND t.mascota_id = ?
       AND t.estado = 'completado' AND t.mascota_id IS NOT NULL
     ORDER BY t.fecha DESC, t.hora DESC, t.id DESC
     LIMIT 1`,
    [localId, mascotaId],
  );
  const row = rows[0];
  if (!row) return { ultimo: null, total: 0 };
  return {
    ultimo: {
      turnoId: row.turno_id,
      fecha: row.fecha,
      servicioNombre: row.servicio_nombre_snapshot,
    },
    total: Number(row.total_completados),
  };
}

async function cargarExtras(
  localId: number,
  turnoIds: number[],
): Promise<Map<number, Array<{ nombre: string; duracionMinutos: number }>>> {
  const result = new Map<number, Array<{ nombre: string; duracionMinutos: number }>>();
  if (turnoIds.length === 0) return result;
  const [rows] = await pool.query<ExtraRow[]>(
    `SELECT te.turno_id, te.nombre_snapshot, te.duracion_minutos
     FROM turno_extras te
     JOIN turnos t ON t.id = te.turno_id
     WHERE t.local_id = ? AND te.turno_id IN (${turnoIds.map(() => "?").join(",")})
     ORDER BY te.turno_id ASC, te.id ASC`,
    [localId, ...turnoIds],
  );
  for (const row of rows) {
    const list = result.get(row.turno_id) ?? [];
    list.push({ nombre: row.nombre_snapshot, duracionMinutos: row.duracion_minutos });
    result.set(row.turno_id, list);
  }
  return result;
}

async function exigirCliente(localId: number, clienteId: number): Promise<void> {
  const [rows] = await pool.query<(RowDataPacket & { id: number })[]>(
    "SELECT id FROM clientes WHERE id = ? AND local_id = ?",
    [clienteId, localId],
  );
  if (rows.length === 0) {
    throw new HistorialPetError(404, "PET_HISTORIAL_CLIENTE_NOT_FOUND", "Cliente no encontrado");
  }
}

async function exigirMascota(localId: number, mascotaId: number): Promise<void> {
  const [rows] = await pool.query<(RowDataPacket & { id: number })[]>(
    "SELECT id FROM mascotas WHERE id = ? AND local_id = ?",
    [mascotaId, localId],
  );
  if (rows.length === 0) {
    throw new HistorialPetError(404, "PET_HISTORIAL_MASCOTA_NOT_FOUND", "Mascota no encontrada");
  }
}

export async function listarClientes(
  localId: number,
  query: HistorialListadoQuery,
): Promise<Pagina<ClienteListadoItem>> {
  const cursor = decodeListaCursor(query.cursor, { localId, vista: "clientes", q: query.q });
  const { sql, values } = buildClientesListadoQuery(localId, query.q, cursor, query.limit);
  const [rows] = await pool.query<ClienteListadoRow[]>(sql, values);
  const hasMore = rows.length > query.limit;
  const page = rows.slice(0, query.limit);
  if (page.length === 0) return { items: [], nextCursor: null, hasMore: false };

  const contexto = contextoRecurrenciaPet(new Date());
  const ids = page.map((row) => row.id);
  const [mascotas, proximos] = await Promise.all([
    cargarMascotasDeClientes(localId, ids),
    cargarProximosDeClientes(localId, ids, contexto.hoyArgentina, contexto.horaArgentina),
  ]);

  const items = page.map((row) => {
    const ultimo: UltimoServicioCliente | null = row.ultimo_turno_id !== null
      && row.ultima_fecha !== null
      && row.ultima_mascota_id !== null
      && row.ultima_mascota_nombre !== null
      && row.ultimo_servicio_nombre !== null
      ? {
        turnoId: row.ultimo_turno_id,
        fecha: row.ultima_fecha,
        mascotaId: row.ultima_mascota_id,
        mascotaNombre: row.ultima_mascota_nombre,
        servicioNombre: row.ultimo_servicio_nombre,
      }
      : null;
    return {
      id: row.id,
      nombre: row.nombre,
      telefono: row.telefono,
      telefonoNormalizado: row.telefono_normalizado,
      whatsappDigits: whatsappDigitsFromCanonical(row.telefono_normalizado),
      mascotas: mascotas.get(row.id) ?? [],
      ultimoServicio: ultimo,
      diasDesdeUltimoServicio: row.ultima_fecha === null ? null : diasDesde(row.ultima_fecha, contexto.hoyArgentina),
      proximoTurno: proximos.get(row.id) ?? null,
      serviciosCompletados: Number(row.total_completados),
    };
  });

  const last = page[page.length - 1];
  const nextCursor = hasMore
    ? encodeListaCursor({
      v: 1,
      t: "l",
      localId,
      vista: "clientes",
      q: query.q,
      f: last.ultima_fecha,
      n: last.nombre,
      i: last.id,
    })
    : null;
  return { items, nextCursor, hasMore };
}

export async function listarMascotas(
  localId: number,
  query: HistorialListadoQuery,
): Promise<Pagina<MascotaListadoItem>> {
  const cursor = decodeListaCursor(query.cursor, { localId, vista: "mascotas", q: query.q });
  const { sql, values } = buildMascotasListadoQuery(localId, query.q, cursor, query.limit);
  const [rows] = await pool.query<MascotaListadoRow[]>(sql, values);
  const hasMore = rows.length > query.limit;
  const page = rows.slice(0, query.limit);
  if (page.length === 0) return { items: [], nextCursor: null, hasMore: false };

  const contexto = contextoRecurrenciaPet(new Date());
  const ids = page.map((row) => row.id);
  const [responsables, proximos] = await Promise.all([
    cargarResponsablesDeMascotas(localId, ids),
    cargarProximosDeMascotas(localId, ids, contexto.hoyArgentina, contexto.horaArgentina),
  ]);

  const items = page.map((row) => ({
    id: row.id,
    nombre: row.nombre,
    raza: row.raza,
    activo: row.activo === 1,
    observaciones: row.observaciones,
    responsables: responsables.get(row.id) ?? [],
    ultimoServicio: row.ultimo_turno_id !== null && row.ultima_fecha !== null && row.ultimo_servicio_nombre !== null
      ? {
        turnoId: row.ultimo_turno_id,
        fecha: row.ultima_fecha,
        servicioNombre: row.ultimo_servicio_nombre,
      }
      : null,
    diasDesdeUltimoServicio: row.ultima_fecha === null ? null : diasDesde(row.ultima_fecha, contexto.hoyArgentina),
    proximoTurno: proximos.get(row.id) ?? null,
    serviciosCompletados: Number(row.total_completados),
  }));

  const last = page[page.length - 1];
  const nextCursor = hasMore
    ? encodeListaCursor({
      v: 1,
      t: "l",
      localId,
      vista: "mascotas",
      q: query.q,
      f: last.ultima_fecha,
      n: last.nombre,
      i: last.id,
    })
    : null;
  return { items, nextCursor, hasMore };
}

export async function obtenerCliente(localId: number, clienteId: number): Promise<ClienteDetalle> {
  const [rows] = await pool.query<ClienteBaseRow[]>(
    "SELECT id, nombre, telefono, telefono_normalizado FROM clientes WHERE id = ? AND local_id = ?",
    [clienteId, localId],
  );
  const cliente = rows[0];
  if (!cliente) {
    throw new HistorialPetError(404, "PET_HISTORIAL_CLIENTE_NOT_FOUND", "Cliente no encontrado");
  }
  const contexto = contextoRecurrenciaPet(new Date());
  const [mascotasActuales, ultimo, proximo] = await Promise.all([
    cargarMascotasActualesDeCliente(localId, clienteId),
    cargarUltimoDeCliente(localId, clienteId),
    cargarProximoDeCliente(localId, clienteId, contexto.hoyArgentina, contexto.horaArgentina),
  ]);
  return {
    cliente: {
      id: cliente.id,
      nombre: cliente.nombre,
      telefono: cliente.telefono,
      telefonoNormalizado: cliente.telefono_normalizado,
      whatsappDigits: whatsappDigitsFromCanonical(cliente.telefono_normalizado),
    },
    mascotasActuales,
    resumen: {
      ultimoServicio: ultimo.ultimo,
      diasDesdeUltimoServicio: ultimo.ultimo === null ? null : diasDesde(ultimo.ultimo.fecha, contexto.hoyArgentina),
      proximoTurno: proximo,
      serviciosCompletados: ultimo.total,
    },
  };
}

export async function obtenerMascota(localId: number, mascotaId: number): Promise<MascotaDetalle> {
  const [rows] = await pool.query<MascotaBaseRow[]>(
    `SELECT id, nombre, raza, DATE_FORMAT(fecha_nacimiento, '%Y-%m-%d') AS fecha_nacimiento,
        sexo, tamano, tipo_pelo, observaciones, activo
     FROM mascotas WHERE id = ? AND local_id = ?`,
    [mascotaId, localId],
  );
  const mascota = rows[0];
  if (!mascota) {
    throw new HistorialPetError(404, "PET_HISTORIAL_MASCOTA_NOT_FOUND", "Mascota no encontrada");
  }
  const contexto = contextoRecurrenciaPet(new Date());
  const [responsablesActuales, ultimo, proximo] = await Promise.all([
    cargarResponsablesDeMascota(localId, mascotaId),
    cargarUltimoDeMascota(localId, mascotaId),
    cargarProximoDeMascota(localId, mascotaId, contexto.hoyArgentina, contexto.horaArgentina),
  ]);
  return {
    mascota: {
      id: mascota.id,
      nombre: mascota.nombre,
      raza: mascota.raza,
      fechaNacimiento: mascota.fecha_nacimiento,
      sexo: mascota.sexo,
      tamano: mascota.tamano,
      tipoPelo: mascota.tipo_pelo,
      observaciones: mascota.observaciones,
      activo: mascota.activo === 1,
    },
    responsablesActuales,
    resumen: {
      ultimoServicio: ultimo.ultimo,
      diasDesdeUltimoServicio: ultimo.ultimo === null ? null : diasDesde(ultimo.ultimo.fecha, contexto.hoyArgentina),
      proximoTurno: proximo,
      serviciosCompletados: ultimo.total,
    },
  };
}

export async function listarHistorialCliente(
  localId: number,
  clienteId: number,
  query: HistorialListadoQuery,
): Promise<Pagina<ServicioHistoricoCliente>> {
  await exigirCliente(localId, clienteId);
  const cursor = decodeHistorialCursor(query.cursor, { localId, scope: "cliente", sid: clienteId });
  const { sql, values } = buildHistorialClienteQuery(localId, clienteId, cursor, query.limit);
  const [rows] = await pool.query<HistorialClienteRow[]>(sql, values);
  const hasMore = rows.length > query.limit;
  const page = rows.slice(0, query.limit);
  if (page.length === 0) return { items: [], nextCursor: null, hasMore: false };
  const extras = await cargarExtras(localId, page.map((row) => row.turno_id));
  const items = page.map((row): ServicioHistoricoCliente => ({
    turnoId: row.turno_id,
    fecha: row.fecha,
    hora: row.hora,
    estado: "completado",
    mascota: { id: row.mascota_id, nombre: row.mascota_nombre },
    servicio: {
      nombre: row.servicio_nombre_snapshot,
      duracionMinutos: row.duracion_servicio_snapshot,
    },
    extras: extras.get(row.turno_id) ?? [],
  }));
  const last = page[page.length - 1];
  const nextCursor = hasMore
    ? encodeHistorialCursor({
      v: 1,
      t: "h",
      localId,
      scope: "cliente",
      sid: clienteId,
      f: last.fecha,
      h: last.hora_key,
      i: last.turno_id,
    })
    : null;
  return { items, nextCursor, hasMore };
}

export async function listarHistorialMascota(
  localId: number,
  mascotaId: number,
  query: HistorialListadoQuery,
): Promise<Pagina<ServicioHistoricoMascota>> {
  await exigirMascota(localId, mascotaId);
  const cursor = decodeHistorialCursor(query.cursor, { localId, scope: "mascota", sid: mascotaId });
  const { sql, values } = buildHistorialMascotaQuery(localId, mascotaId, cursor, query.limit);
  const [rows] = await pool.query<HistorialMascotaRow[]>(sql, values);
  const hasMore = rows.length > query.limit;
  const page = rows.slice(0, query.limit);
  if (page.length === 0) return { items: [], nextCursor: null, hasMore: false };
  const extras = await cargarExtras(localId, page.map((row) => row.turno_id));
  const items = page.map((row): ServicioHistoricoMascota => ({
    turnoId: row.turno_id,
    fecha: row.fecha,
    hora: row.hora,
    estado: "completado",
    responsable: {
      id: row.cliente_id,
      nombre: row.cliente_nombre,
      telefono: row.cliente_telefono,
    },
    mascota: { id: row.mascota_id, nombre: row.mascota_nombre },
    servicio: {
      nombre: row.servicio_nombre_snapshot,
      duracionMinutos: row.duracion_servicio_snapshot,
    },
    extras: extras.get(row.turno_id) ?? [],
  }));
  const last = page[page.length - 1];
  const nextCursor = hasMore
    ? encodeHistorialCursor({
      v: 1,
      t: "h",
      localId,
      scope: "mascota",
      sid: mascotaId,
      f: last.fecha,
      h: last.hora_key,
      i: last.turno_id,
    })
    : null;
  return { items, nextCursor, hasMore };
}
