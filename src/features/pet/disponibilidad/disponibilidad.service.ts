import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { pool } from "../../../config/db";
import { calcularDuracionTotal, calcularSlotsDisponibles, horaAMinutos, minutosAHora } from "./disponibilidad.engine";
import type { AvailabilityBlock, AvailableInterval, HighDemandInput, HighDemandInterval, HighDemandSettings, MinuteInterval, OccupiedInterval } from "./disponibilidad.types";
import { assertPetHoldIntegrity, historicalHoldMarker, readPetHoldClock } from "../payments/holds";
import { isHistoricalRecoveryScope, type HistoricalRecoveryScope } from '../payments/financial.policy';
import { isPetRolloutLocal, readPetRolloutLocal, type PetRolloutLocal } from '../shared/rolloutScope';

const INT_MAX = 2147483647;
const TIME_ZONE = "America/Argentina/Buenos_Aires";
type SqlReader = Pool | PoolConnection;

export class DisponibilidadPetError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface ConsultaDisponibilidadPet {
  mascotaId: number;
  servicioId: number;
  fecha: string;
  extraIds: number[];
}

export interface RespuestaDisponibilidadPet {
  fecha: string;
  duracionMinutos: number;
  slots: Array<{ horaInicio: string; horaFin: string }>;
}

interface MascotaRow extends RowDataPacket {
  id: number;
  activo: number;
  alta_exigencia: number;
}

interface ServicioRow extends RowDataPacket {
  id: number;
  nombre: string;
  activo: number | null;
}

interface DuracionRow extends RowDataPacket {
  duracion_minutos: number;
}

interface ExtraRow extends RowDataPacket {
  id: number;
  nombre: string;
  activo: number;
  duracion_minutos: number | null;
}

export interface ExtraAplicado {
  id: number;
  nombre: string;
  duracionMinutos: number;
}

export interface ContextoDisponibilidadPet {
  duracionMinutos: number;
  duracionServicio: number;
  servicioNombre: string;
  altaExigencia: 0 | 1;
  extras: ExtraAplicado[];
  slots: AvailableInterval[];
}

interface SettingsRow extends RowDataPacket {
  high_demand_rule: "MIN_GAP" | "MAX_PER_DAY";
  high_demand_gap_minutes: number | null;
  high_demand_max_per_day: number | null;
}

interface HorarioRow extends RowDataPacket {
  hora_inicio: string;
  hora_fin: string;
}

interface BloqueoRow extends RowDataPacket {
  es_dia_completo: number | null;
  hora_inicio: string | null;
  hora_fin: string | null;
}

interface TurnoPetRow extends RowDataPacket {
  historical_hold?: number;
  mascota_id: number;
  hora: string;
  hora_fin: string | null;
  estado: "activo" | "pendiente_pago" | "cancelado" | "completado" | null;
  alta_exigencia_snapshot: number | null;
}

interface CapacidadPetRow extends RowDataPacket { pet_concurrent_capacity: number }

interface VecinoHighDemandRow extends RowDataPacket {
  hora: string;
  hora_fin: string | null;
  estado: string | null;
  day_offset: number | string | null;
}

const ESTADOS_HIGH_DEMAND = ["activo", "pendiente_pago", "completado"] as const;

interface ContextoTemporalArgentina {
  fecha: string;
  minimumStartMinutes: number;
}

function errorIntegridad(message: string): DisponibilidadPetError {
  return new DisponibilidadPetError(500, "PET_AVAILABILITY_INTEGRITY_ERROR", message);
}

function numeroEnteroPositivo(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > INT_MAX) {
    throw errorIntegridad(`Valor almacenado inválido para ${label}`);
  }
  return value;
}

function partesArgentina(ahora: Date): Record<string, string> {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  return Object.fromEntries(formatter.formatToParts(ahora)
    .filter(part => part.type !== "literal")
    .map(part => [part.type, part.value]));
}

/** Produces Argentina-local date and a minute ceiling without using the host timezone. */
export function contextoTemporalArgentina(ahora: Date = new Date()): ContextoTemporalArgentina {
  const parts = partesArgentina(ahora);
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  const minimumStartMinutes = Number(parts.hour) * 60 + minute + (second > 0 ? 1 : 0);
  return {
    fecha: `${parts.year}-${parts.month}-${parts.day}`,
    minimumStartMinutes,
  };
}

function parsearHoraDb(value: string | null, campo: string): number {
  if (typeof value !== "string") throw errorIntegridad(`${campo} PET está vacío o no es TIME`);
  try {
    return horaAMinutos(value);
  } catch {
    throw errorIntegridad(`${campo} PET no puede normalizarse a minutos enteros`);
  }
}

function intervaloDb(start: string | null, end: string | null, campo: string): MinuteInterval {
  const startMinutes = parsearHoraDb(start, `${campo}.hora_inicio`);
  const endMinutes = parsearHoraDb(end, `${campo}.hora_fin`);
  if (startMinutes >= endMinutes) throw errorIntegridad(`${campo} PET debe terminar después de comenzar`);
  return { startMinutes, endMinutes };
}

function traducirSettings(row: SettingsRow): HighDemandSettings {
  if (row.high_demand_rule === "MIN_GAP") {
    if (row.high_demand_gap_minutes === null) throw errorIntegridad("pet_settings MIN_GAP carece de gap");
    return { rule: "MIN_GAP", gapMinutes: numeroEnteroPositivo(row.high_demand_gap_minutes, "high_demand_gap_minutes") };
  }
  if (row.high_demand_rule === "MAX_PER_DAY") {
    if (row.high_demand_max_per_day === null) throw errorIntegridad("pet_settings MAX_PER_DAY carece de máximo");
    return { rule: "MAX_PER_DAY", maxPerDay: numeroEnteroPositivo(row.high_demand_max_per_day, "high_demand_max_per_day") };
  }
  throw errorIntegridad("Regla almacenada desconocida en pet_settings");
}

async function obtenerHorarios(reader: SqlReader, localId: number, diaSemana: number): Promise<MinuteInterval[]> {
  const [rows] = await reader.query<HorarioRow[]>(
    `SELECT hora_inicio, hora_fin
     FROM horarios_local
     WHERE local_id = ? AND dia_semana = ? AND activo = 1
     ORDER BY hora_inicio, id`,
    [localId, diaSemana],
  );
  return rows.map((row, index) => intervaloDb(row.hora_inicio, row.hora_fin, `horarios_local[${index}]`));
}

async function obtenerBloqueos(reader: SqlReader, localId: number, fecha: string): Promise<AvailabilityBlock[]> {
  const [rows] = await reader.query<BloqueoRow[]>(
    `SELECT es_dia_completo, hora_inicio, hora_fin
     FROM bloqueos_local
     WHERE local_id = ? AND fecha = ?
     ORDER BY hora_inicio, id`,
    [localId, fecha],
  );
  return rows.map((row, index) => {
    if (row.es_dia_completo === 1) return { kind: "FULL_DAY" };
    if (row.es_dia_completo !== 0) throw errorIntegridad(`bloqueos_local[${index}].es_dia_completo inválido`);
    return { kind: "PARTIAL", ...intervaloDb(row.hora_inicio, row.hora_fin, `bloqueos_local[${index}]`) };
  });
}

function availabilityHoldFilter(clock:string|null,history?:HistoricalRecoveryScope){
  if(clock===null)return {sql:'',values:[] as string[]};
  const marker=history&&historicalHoldMarker(history,'turnos');
  return {sql:` AND (estado<>'pendiente_pago' OR ${marker?`NOT (${marker.sql}) OR `:''}pet_deposit_expires_at>CAST(? AS DATETIME(3)))`,
    values:[...(marker?.values??[]),clock]};
}

async function obtenerTurnosPet(reader: SqlReader, localId: number, fecha: string, holdClock: string | null, excludeTurnoId?: number,
  history?:HistoricalRecoveryScope): Promise<{
  occupiedIntervals: OccupiedInterval[];
  highDemandIntervals: HighDemandInterval[];
  highDemandCount: number;
}> {
  const exclusion = excludeTurnoId === undefined ? "" : " AND id <> ?";
  const filter=availabilityHoldFilter(holdClock,history),marker=history&&historicalHoldMarker(history,'turnos');
  const values: (string | number)[] = [...(marker?.values??[]),localId, fecha, ...filter.values, ...(excludeTurnoId === undefined ? [] : [excludeTurnoId])];
  const [rows] = await reader.query<TurnoPetRow[]>(
    `SELECT mascota_id, hora, hora_fin, estado, alta_exigencia_snapshot${marker?`, (${marker.sql}) AS historical_hold`:''}
     FROM turnos
     WHERE local_id = ? AND fecha = ? AND mascota_id IS NOT NULL
         ${filter.sql}${exclusion}`,
    values,
  );
  const occupiedIntervals: OccupiedInterval[] = [];
  const highDemandIntervals: HighDemandInterval[] = [];
  let highDemandCount = 0;

  for (const [index, row] of rows.entries()) {
    if (!["activo", "pendiente_pago", "cancelado", "completado"].includes(row.estado ?? "")) {
      throw errorIntegridad(`turnos PET[${index}] tiene estado inválido`);
    }
    if (row.alta_exigencia_snapshot !== 0 && row.alta_exigencia_snapshot !== 1) {
      throw errorIntegridad(`turnos PET[${index}] carece de snapshot de alta exigencia`);
    }
    if (row.estado === "cancelado") continue;

    // The schema requires hora_fin for every PET row. Keep a runtime guard for legacy/corrupt rows.
    const interval = intervaloDb(row.hora, row.hora_fin, `turnos PET[${index}]`);
    if (row.estado === "activo" || (holdClock !== null && row.estado === "pendiente_pago"&&(!history||row.historical_hold===1))) {
      occupiedIntervals.push({ ...interval, mascotaId: numeroEnteroPositivo(row.mascota_id, "turnos.mascota_id"),
        isHighDemand: row.alta_exigencia_snapshot === 1 });
    }
    if (row.alta_exigencia_snapshot === 1) {
      highDemandCount += 1;
      highDemandIntervals.push(interval);
    }
  }
  return { occupiedIntervals, highDemandIntervals, highDemandCount };
}

export function validarCapacidadPet(capacity: number): number {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 10) {
    throw errorIntegridad("locales.pet_concurrent_capacity tiene un valor inválido");
  }
  return capacity;
}

async function obtenerCapacidadPet(reader: SqlReader, localId: number): Promise<number> {
  const [rows] = await reader.query<CapacidadPetRow[]>(
    "SELECT pet_concurrent_capacity FROM locales WHERE id = ? AND business_type = 'PET_GROOMING'", [localId],
  );
  if (!rows.length) throw errorIntegridad("No se encontró la capacidad del local PET");
  return validarCapacidadPet(rows[0].pet_concurrent_capacity);
}

function vecinoDesdeRow(row: VecinoHighDemandRow, campo: string): HighDemandInterval {
  if (row.estado === null || !(ESTADOS_HIGH_DEMAND as readonly string[]).includes(row.estado)) {
    throw errorIntegridad(`turno PET vecino ${campo} tiene estado inválido`);
  }
  const dayOffset = Number(row.day_offset);
  if (!Number.isSafeInteger(dayOffset)) {
    throw errorIntegridad(`turno PET vecino ${campo} tiene desplazamiento de días inválido`);
  }
  return { ...intervaloDb(row.hora, row.hora_fin, `turno PET vecino ${campo}`), dayOffset };
}

/**
 * Closest high-demand turn strictly before and after the candidate date.
 * DATEDIFF keeps the absolute day axis independent from the host timezone.
 * A single neighbor per side is enough: PET turns never cross midnight, so the
 * latest (fecha, hora_fin) maximizes the previous end and the earliest (fecha, hora)
 * minimizes the next start.
 */
async function obtenerVecinosHighDemand(
  reader: SqlReader,
  localId: number,
  fecha: string,
  holdClock: string | null,
  excludeTurnoId?: number,
  history?:HistoricalRecoveryScope,
): Promise<HighDemandInterval[]> {
  const exclusion = excludeTurnoId === undefined ? "" : " AND id <> ?";
  const holdFilter=availabilityHoldFilter(holdClock,history);
  const values: (string | number)[] = [fecha, localId, ...holdFilter.values, fecha,
    ...(excludeTurnoId === undefined ? [] : [excludeTurnoId])];
  const columnas = `hora, hora_fin, estado, DATEDIFF(fecha, ?) AS day_offset`;
  const filtro = `local_id = ? AND mascota_id IS NOT NULL
       AND alta_exigencia_snapshot = 1
        AND estado IN ('activo', 'pendiente_pago', 'completado')
         ${holdFilter.sql}`;

  const [previos] = await reader.query<VecinoHighDemandRow[]>(
    `SELECT ${columnas}
     FROM turnos
     WHERE ${filtro} AND fecha < ?${exclusion}
     ORDER BY fecha DESC, hora_fin DESC, id DESC
     LIMIT 1`,
    values,
  );
  const [posteriores] = await reader.query<VecinoHighDemandRow[]>(
    `SELECT ${columnas}
     FROM turnos
     WHERE ${filtro} AND fecha > ?${exclusion}
     ORDER BY fecha ASC, hora ASC, id ASC
     LIMIT 1`,
    values,
  );

  return [
    ...previos.map(row => vecinoDesdeRow(row, "anterior")),
    ...posteriores.map(row => vecinoDesdeRow(row, "posterior")),
  ];
}

export function formatearSlots(slots: AvailableInterval[]): Array<{ horaInicio: string; horaFin: string }> {
  return slots.map(slot => ({
    horaInicio: minutosAHora(slot.startMinutes),
    horaFin: minutosAHora(slot.endMinutes),
  }));
}

export async function obtenerSettingsHighDemand(
  reader: SqlReader,
  localId: number,
  lockSettings = false,
): Promise<HighDemandSettings> {
  const [rows] = await reader.query<SettingsRow[]>(
    `SELECT high_demand_rule, high_demand_gap_minutes, high_demand_max_per_day
     FROM pet_settings WHERE local_id = ?${lockSettings ? " FOR SHARE" : ""}`,
    [localId],
  );
  if (!rows.length) {
    throw new DisponibilidadPetError(409, "PET_HIGH_DEMAND_SETTINGS_REQUIRED", "El local debe configurar la regla de alta exigencia");
  }
  return traducirSettings(rows[0]);
}

export interface PrepararSlotsPetInput {
  fecha: string;
  duracionMinutos: number;
  mascotaId: number;
  altaExigencia: boolean;
  settings: HighDemandSettings | null;
  petConcurrentCapacity?: number;
  excludeTurnoId?: number;
  /** Internal persisted local row, already X-locked in transactional callers. Never from HTTP input. */
  rolloutLocal?: PetRolloutLocal;
  history?: HistoricalRecoveryScope;
}

export async function prepararSlotsPorContexto(
  reader: SqlReader,
  localId: number,
  input: PrepararSlotsPetInput,
): Promise<AvailableInterval[]> {
  if (input.altaExigencia && input.settings === null) {
    throw new DisponibilidadPetError(409, "PET_HIGH_DEMAND_SETTINGS_REQUIRED", "El local debe configurar la regla de alta exigencia");
  }
  const capacity = input.petConcurrentCapacity === undefined
    ? await obtenerCapacidadPet(reader, localId) : validarCapacidadPet(input.petConcurrentCapacity);
  const temporal = contextoTemporalArgentina();
  if (input.fecha < temporal.fecha) return [];
  const local = input.rolloutLocal ?? (input.history
    ? (await reader.query<(RowDataPacket&PetRolloutLocal)[]>('SELECT id,slug,business_type FROM locales WHERE id=?',[localId]))[0][0]
    : await readPetRolloutLocal(reader, localId));
  const scoped = local?.id === localId && (input.history?isHistoricalRecoveryScope(input.history)&&local.business_type==='PET_GROOMING':isPetRolloutLocal(local));
  if (scoped) await assertPetHoldIntegrity(reader, localId,input.history);
  const holdClock = scoped ? await readPetHoldClock(reader) : null;

  const [year, month, day] = input.fecha.split("-").map(Number);
  const diaSemana = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const schedules = await obtenerHorarios(reader, localId, diaSemana);
  const blocks = await obtenerBloqueos(reader, localId, input.fecha);
  const turns = await obtenerTurnosPet(reader, localId, input.fecha, holdClock, input.excludeTurnoId,scoped?input.history:undefined);

  const minimumStartMinutes = input.fecha === temporal.fecha ? temporal.minimumStartMinutes : null;
  if (minimumStartMinutes !== null && minimumStartMinutes >= 1440) return [];

  let highDemand: HighDemandInput;
  if (!input.altaExigencia) {
    highDemand = { isHighDemand: false, settings: null };
  } else if (input.settings?.rule === "MIN_GAP") {
    // Only MIN_GAP needs the cross-date axis; MAX_PER_DAY keeps counting the candidate day alone.
    const vecinos = await obtenerVecinosHighDemand(reader, localId, input.fecha, holdClock, input.excludeTurnoId,scoped?input.history:undefined);
    highDemand = {
      isHighDemand: true,
      settings: input.settings,
      intervals: [...turns.highDemandIntervals, ...vecinos],
    };
  } else {
    highDemand = { isHighDemand: true, settings: input.settings, count: turns.highDemandCount };
  }

  return calcularSlotsDisponibles({
    schedules,
    blocks,
    durationMinutes: input.duracionMinutos,
    petConcurrentCapacity: capacity,
    candidateMascotaId: input.mascotaId,
    occupiedIntervals: turns.occupiedIntervals,
    minimumStartMinutes,
    highDemand,
  });
}

export async function prepararDisponibilidad(
  reader: SqlReader,
  localId: number,
  consulta: ConsultaDisponibilidadPet,
  options: { lockSettings?: boolean; excludeTurnoId?: number; petConcurrentCapacity?: number; rolloutLocal?: PetRolloutLocal; history?:HistoricalRecoveryScope } = {},
): Promise<ContextoDisponibilidadPet> {
  const [mascotas] = await reader.query<MascotaRow[]>(
    "SELECT id, activo, alta_exigencia FROM mascotas WHERE id = ? AND local_id = ?",
    [consulta.mascotaId, localId],
  );
  if (!mascotas.length) throw new DisponibilidadPetError(404, "PET_MASCOTA_NOT_FOUND", "Mascota no encontrada");
  const mascota = mascotas[0];
  if (mascota.activo !== 1) throw new DisponibilidadPetError(409, "PET_MASCOTA_INACTIVA", "La mascota no está activa para nuevas reservas");
  if (mascota.alta_exigencia !== 0 && mascota.alta_exigencia !== 1) throw errorIntegridad("mascotas.alta_exigencia tiene un valor inválido");

  const [servicios] = await reader.query<ServicioRow[]>(
    "SELECT id, nombre, activo FROM servicios WHERE id = ? AND local_id = ?",
    [consulta.servicioId, localId],
  );
  if (!servicios.length) throw new DisponibilidadPetError(404, "PET_SERVICIO_NOT_FOUND", "Servicio no encontrado");
  if (servicios[0].activo !== 1) throw new DisponibilidadPetError(409, "PET_SERVICIO_INACTIVO", "El servicio no está activo");

  const [relacionesServicio] = await reader.query<DuracionRow[]>(
    `SELECT duracion_minutos FROM mascota_servicios
     WHERE local_id = ? AND mascota_id = ? AND servicio_id = ?`,
    [localId, consulta.mascotaId, consulta.servicioId],
  );
  if (!relacionesServicio.length) throw new DisponibilidadPetError(409, "PET_SERVICIO_NO_ASOCIADO", "El servicio no está habilitado para esta mascota");

  let extrasAplicados: ExtraAplicado[] = [];
  if (consulta.extraIds.length) {
    const placeholders = consulta.extraIds.map(() => "?").join(", ");
    const [extras] = await reader.query<ExtraRow[]>(
      `SELECT e.id, e.nombre, e.activo, me.duracion_minutos
       FROM extras e
       LEFT JOIN mascota_extras me
         ON me.extra_id = e.id AND me.mascota_id = ? AND me.local_id = e.local_id
       WHERE e.local_id = ? AND e.id IN (${placeholders})`,
      [consulta.mascotaId, localId, ...consulta.extraIds],
    );
    if (extras.length !== consulta.extraIds.length) {
      throw new DisponibilidadPetError(404, "PET_EXTRA_NOT_FOUND", "Uno o más extras no existen en este local");
    }
    for (const extra of extras) {
      if (extra.activo !== 1) throw new DisponibilidadPetError(409, "PET_EXTRA_INACTIVO", "Uno o más extras no están activos");
      if (extra.duracion_minutos === null) throw new DisponibilidadPetError(409, "PET_EXTRA_NO_ASOCIADO", "Uno o más extras no están habilitados para esta mascota");
    }
    extrasAplicados = extras.map(extra => ({
      id: extra.id, nombre: extra.nombre, duracionMinutos: extra.duracion_minutos as number,
    }));
  }

  const duracionServicio = relacionesServicio[0].duracion_minutos;
  const duracionMinutos = calcularDuracionTotal(duracionServicio, extrasAplicados.map(extra => extra.duracionMinutos));
  const settings = mascota.alta_exigencia === 1
    ? await obtenerSettingsHighDemand(reader, localId, options.lockSettings)
    : null;
  const base = {
    duracionMinutos, duracionServicio, servicioNombre: servicios[0].nombre,
    altaExigencia: mascota.alta_exigencia as 0 | 1, extras: extrasAplicados,
  };
  const slots = await prepararSlotsPorContexto(reader, localId, {
    fecha: consulta.fecha,
    duracionMinutos,
    mascotaId: consulta.mascotaId,
    altaExigencia: mascota.alta_exigencia === 1,
    settings,
    petConcurrentCapacity: options.petConcurrentCapacity,
    excludeTurnoId: options.excludeTurnoId,
    rolloutLocal: options.rolloutLocal,
    history: options.history,
  });

  return { ...base, slots };
}

export async function obtenerDisponibilidad(
  localId: number,
  consulta: ConsultaDisponibilidadPet,
): Promise<RespuestaDisponibilidadPet> {
  // GET is only a snapshot; POST reuses the preparation with its locked connection.
  const result = await prepararDisponibilidad(pool, localId, consulta);
  return { fecha: consulta.fecha, duracionMinutos: result.duracionMinutos, slots: formatearSlots(result.slots) };
}
