import { fechaPetValida } from "../disponibilidad/disponibilidad.types";

export const HISTORIAL_LIMITE_DEFAULT = 20;
export const HISTORIAL_LIMITE_MAX = 50;
export const HISTORIAL_Q_MAX = 100;
export const HISTORIAL_ID_MAX = 2147483647;
export const HISTORIAL_CURSOR_MAX = 2048;

export type HistorialVista = "clientes" | "mascotas";
export type HistorialScope = "cliente" | "mascota";

export class HistorialPetError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HistorialPetError";
  }
}

export interface HistorialListadoQuery {
  q: string;
  limit: number;
  cursor: string | null;
}

function invalidQuery(): never {
  throw new HistorialPetError(
    400,
    "PET_HISTORIAL_INVALID_QUERY",
    "Use q vacío o de 2 a 100 caracteres, limit entero entre 1 y 50 y cursor opaco",
  );
}

function invalidCursor(): never {
  throw new HistorialPetError(400, "PET_HISTORIAL_INVALID_CURSOR", "Cursor inválido");
}

export function validarQueryListado(raw: unknown): HistorialListadoQuery {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalidQuery();
  const query = raw as Record<string, unknown>;
  const keys = Object.keys(query);
  if (keys.some((key) => !["q", "limit", "cursor"].includes(key))) invalidQuery();

  let q = "";
  if (query.q !== undefined) {
    if (typeof query.q !== "string") invalidQuery();
    q = query.q.trim();
    if (q.length === 1 || q.length > HISTORIAL_Q_MAX) invalidQuery();
  }

  let limit = HISTORIAL_LIMITE_DEFAULT;
  if (query.limit !== undefined) {
    if (typeof query.limit !== "string" || !/^[1-9]\d?$/.test(query.limit)) invalidQuery();
    limit = Number(query.limit);
    if (limit < 1 || limit > HISTORIAL_LIMITE_MAX) invalidQuery();
  }

  let cursor: string | null = null;
  if (query.cursor !== undefined) {
    if (
      typeof query.cursor !== "string"
      || query.cursor.length === 0
      || query.cursor.length > HISTORIAL_CURSOR_MAX
      || !/^[A-Za-z0-9_-]+$/.test(query.cursor)
    ) {
      invalidCursor();
    }
    cursor = query.cursor;
  }

  return { q, limit, cursor };
}

export function validarId(raw: unknown): number {
  if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw)) {
    throw new HistorialPetError(400, "PET_HISTORIAL_INVALID_ID", "ID inválido");
  }
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1 || id > HISTORIAL_ID_MAX) {
    throw new HistorialPetError(400, "PET_HISTORIAL_INVALID_ID", "ID inválido");
  }
  return id;
}

export interface ListaCursor {
  v: 1;
  t: "l";
  localId: number;
  vista: HistorialVista;
  q: string;
  f: string | null;
  n: string;
  i: number;
}

export interface HistorialCursor {
  v: 1;
  t: "h";
  localId: number;
  scope: HistorialScope;
  sid: number;
  f: string;
  h: string;
  i: number;
}

function decodeOpaque(raw: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return invalidCursor();
  try {
    const bytes = Buffer.from(raw, "base64url");
    if (bytes.toString("base64url") !== raw) return invalidCursor();
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return invalidCursor();
  }
}

export function decodeListaCursor(
  raw: string | null,
  expected: { localId: number; vista: HistorialVista; q: string },
): ListaCursor | null {
  if (raw === null) return null;
  const value = decodeOpaque(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalidCursor();
  const row = value as Record<string, unknown>;
  if (
    row.v !== 1
    || row.t !== "l"
    || row.localId !== expected.localId
    || row.vista !== expected.vista
    || row.q !== expected.q
    || !(row.f === null || fechaPetValida(row.f))
    || typeof row.n !== "string"
    || row.n.length === 0
    || row.n.length > 255
    || typeof row.i !== "number"
    || !Number.isSafeInteger(row.i)
    || row.i < 1
    || row.i > HISTORIAL_ID_MAX
  ) {
    return invalidCursor();
  }
  return {
    v: 1,
    t: "l",
    localId: expected.localId,
    vista: expected.vista,
    q: expected.q,
    f: row.f as string | null,
    n: row.n,
    i: row.i,
  };
}

export function encodeListaCursor(cursor: ListaCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeHistorialCursor(
  raw: string | null,
  expected: { localId: number; scope: HistorialScope; sid: number },
): HistorialCursor | null {
  if (raw === null) return null;
  const value = decodeOpaque(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalidCursor();
  const row = value as Record<string, unknown>;
  if (
    row.v !== 1
    || row.t !== "h"
    || row.localId !== expected.localId
    || row.scope !== expected.scope
    || row.sid !== expected.sid
    || !fechaPetValida(row.f)
    || typeof row.h !== "string"
    || !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(row.h)
    || typeof row.i !== "number"
    || !Number.isSafeInteger(row.i)
    || row.i < 1
    || row.i > HISTORIAL_ID_MAX
  ) {
    return invalidCursor();
  }
  return {
    v: 1,
    t: "h",
    localId: expected.localId,
    scope: expected.scope,
    sid: expected.sid,
    f: row.f,
    h: row.h,
    i: row.i,
  };
}

export function encodeHistorialCursor(cursor: HistorialCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export interface UltimoServicioCliente {
  turnoId: number;
  fecha: string;
  mascotaId: number;
  mascotaNombre: string;
  servicioNombre: string;
}

export interface UltimoServicioMascota {
  turnoId: number;
  fecha: string;
  servicioNombre: string;
}

export interface ProximoTurno {
  turnoId: number;
  fecha: string;
  hora: string;
  mascotaId: number;
  mascotaNombre: string;
  estado: "activo";
}

export interface MascotaResumenCliente {
  id: number;
  nombre: string;
  activo: boolean;
}

export interface ResponsableResumen {
  id: number;
  nombre: string;
  telefono: string;
  whatsappDigits: string | null;
}

export interface ClienteListadoItem {
  id: number;
  nombre: string;
  telefono: string;
  telefonoNormalizado: string | null;
  whatsappDigits: string | null;
  mascotas: MascotaResumenCliente[];
  ultimoServicio: UltimoServicioCliente | null;
  diasDesdeUltimoServicio: number | null;
  proximoTurno: ProximoTurno | null;
  serviciosCompletados: number;
}

export interface MascotaListadoItem {
  id: number;
  nombre: string;
  raza: string | null;
  activo: boolean;
  observaciones: string | null;
  responsables: ResponsableResumen[];
  ultimoServicio: UltimoServicioMascota | null;
  diasDesdeUltimoServicio: number | null;
  proximoTurno: ProximoTurno | null;
  serviciosCompletados: number;
}

export interface MascotaActualCliente {
  id: number;
  nombre: string;
  raza: string | null;
  observaciones: string | null;
  activo: boolean;
}

export interface ClienteDetalle {
  cliente: {
    id: number;
    nombre: string;
    telefono: string;
    telefonoNormalizado: string | null;
    whatsappDigits: string | null;
  };
  mascotasActuales: MascotaActualCliente[];
  resumen: {
    ultimoServicio: UltimoServicioCliente | null;
    diasDesdeUltimoServicio: number | null;
    proximoTurno: ProximoTurno | null;
    serviciosCompletados: number;
  };
}

export interface MascotaDetalle {
  mascota: {
    id: number;
    nombre: string;
    raza: string | null;
    fechaNacimiento: string | null;
    sexo: string | null;
    tamano: string | null;
    tipoPelo: string | null;
    observaciones: string | null;
    activo: boolean;
  };
  responsablesActuales: ResponsableResumen[];
  resumen: {
    ultimoServicio: UltimoServicioMascota | null;
    diasDesdeUltimoServicio: number | null;
    proximoTurno: ProximoTurno | null;
    serviciosCompletados: number;
  };
}

export interface ServicioHistoricoCliente {
  turnoId: number;
  fecha: string;
  hora: string;
  estado: "completado";
  mascota: { id: number; nombre: string };
  servicio: { nombre: string; duracionMinutos: number };
  extras: Array<{ nombre: string; duracionMinutos: number }>;
}

export interface ServicioHistoricoMascota extends ServicioHistoricoCliente {
  responsable: { id: number | null; nombre: string; telefono: string };
}

export interface Pagina<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
}
