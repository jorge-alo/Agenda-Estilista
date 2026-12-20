import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { pool } from "../../../config/db";
import { calcularDuracionTotal, horaAMinutos, minutosAHora } from "../disponibilidad/disponibilidad.engine";
import { formatearSlots, obtenerSettingsHighDemand, prepararDisponibilidad, prepararSlotsPorContexto, validarCapacidadPet } from "../disponibilidad/disponibilidad.service";
import { TurnoPetError, type ConsultaListadoTurnosPet, type CrearTurnoPetPayload, type ReprogramarTurnoPetPayload, type SeleccionCreacionTurnoPet, type TurnoPetAdminListado, type TurnoPetCreado, type TurnoPetReprogramado } from "./turnos.types";
import { bloquearSesionParaReserva, comprobarVigenciaSesion } from "../session/session.authorization";
import { PetSessionRequestError, type PetSessionContext } from "../session/session.types";
import { bloquearConfiguracionCreacion } from "./turnos.creation-locks";
import { requirePetPublicBookingEnabled, type PetPublicBookingLocal } from "../shared/publicBookingAccess";
import { BookingOperationError, optionalBookingKey, bookingPayloadHash, insertFreeBookingOperation, insertDepositBookingOperation,
  prepareDepositOperation, readBookingOperation, type BookingOperationResult } from "../payments/bookingOperation";
import { assertPublicBookingKey, resolvePublicBookingPolicy, readDepositIntegration, type DepositPolicyRow } from '../payments/booking.policy';
import { cancelPendingPetHoldLocked, expirePetHoldsLocked, hasHistoricalPendingHold } from "../payments/holds";
import { isProductionPilotParticipant,resolvePetFinancialPolicy, resolveProductionPilotContract, type HistoricalRecoveryScope } from '../payments/financial.policy';
import { isPetRolloutLocal } from '../shared/rolloutScope';
import { assertBookingOffer, bookingOfferCapability } from '../payments/bookingOffer';
import type { CommercialPolicy } from '../payments/commercial.policy';

interface LocalRow extends RowDataPacket { id: number; slug: string; business_type: string; pet_concurrent_capacity: number }
interface LocalCreacionRow extends LocalRow, PetPublicBookingLocal, DepositPolicyRow { slug: string }
interface ClienteRow extends RowDataPacket { nombre: string; telefono: string }
interface MascotaRow extends RowDataPacket { activo: number; reserva_online_habilitada?: number }
interface TurnoPetSnapshotRow extends RowDataPacket {
  id: number;
  fecha: string;
  hora: string;
  hora_fin: string;
  estado: string;
  mascota_id: number;
  cliente_id: number | null;
  servicio_id: number | null;
  duracion_servicio_snapshot: number | null;
}
interface MascotaHighDemandRow extends RowDataPacket { activo: number; alta_exigencia: number }
interface ExtraSnapshotRow extends RowDataPacket { duracion_minutos: number }
interface TurnoEstadoRow extends RowDataPacket { estado: string }
interface TurnoPetListadoRow extends RowDataPacket {
  id: number;
  fecha: string;
  hora: string;
  hora_fin: string | null;
  estado: string | null;
  mascota_id: number;
  mascota_nombre: string;
  alta_exigencia_snapshot: number | null;
  cliente_id: number | null;
  cliente_nombre: string;
  cliente_telefono: string;
  servicio_id: number | null;
  servicio_nombre_snapshot: string;
  duracion_servicio_snapshot: number;
}
interface TurnoExtraListadoRow extends RowDataPacket {
  turno_id: number;
  extra_id: number | null;
  nombre_snapshot: string;
  duracion_minutos: number;
}
interface TurnoDisponibilidadReprogramarRow extends RowDataPacket {
  mascota_id: number;
  estado: string | null;
  duracion_servicio_snapshot: number | null;
}

export async function crearTurnoPet(localId: number, data: CrearTurnoPetPayload,history?:HistoricalRecoveryScope): Promise<TurnoPetCreado> {
  const { clienteId, ...seleccion } = data;
  return crearTurnoPetTransaccional({ tipo: "ADMIN", localId, clienteId }, seleccion,history);
}

export async function crearTurnoPetDesdeSesion(
  session: PetSessionContext,
  slugEsperado: string,
  seleccion: SeleccionCreacionTurnoPet,
  expectedOfferVersion?: string,
  history?:HistoricalRecoveryScope,
  commercial?:CommercialPolicy,
): Promise<TurnoPetCreado> {
  return crearTurnoPetTransaccional({ tipo: "PUBLIC", session, slugEsperado, expectedOfferVersion }, seleccion,history,commercial);
}

export async function crearTurnoPetIdempotenteDesdeSesion(
  session: PetSessionContext, slugEsperado: string, seleccion: SeleccionCreacionTurnoPet, requestKey: string, expectedOfferVersion?: string,
  commercial?:CommercialPolicy,
): Promise<BookingOperationResult> {
  return crearTurnoPetTransaccional({ tipo: "PUBLIC", session, slugEsperado, requestKey, expectedOfferVersion }, seleccion,undefined,commercial);
}

type AutoridadCreacion =
  | { tipo: "ADMIN"; localId: number; clienteId: number }
  | { tipo: "PUBLIC"; session: PetSessionContext; slugEsperado: string; requestKey?: string; expectedOfferVersion?: string };

function crearTurnoPetTransaccional(
  autoridad: Exclude<AutoridadCreacion, { tipo: "PUBLIC" }> | { tipo: "PUBLIC"; session: PetSessionContext; slugEsperado: string; requestKey?: never; expectedOfferVersion?: string },
  data: SeleccionCreacionTurnoPet,history?:HistoricalRecoveryScope,commercial?:CommercialPolicy,
): Promise<TurnoPetCreado>;
function crearTurnoPetTransaccional(
  autoridad: { tipo: "PUBLIC"; session: PetSessionContext; slugEsperado: string; requestKey: string; expectedOfferVersion?: string },
  data: SeleccionCreacionTurnoPet,history?:undefined,commercial?:CommercialPolicy,
): Promise<BookingOperationResult>;
async function crearTurnoPetTransaccional(
  autoridad: AutoridadCreacion, data: SeleccionCreacionTurnoPet,history?:HistoricalRecoveryScope,commercial?:CommercialPolicy,
): Promise<TurnoPetCreado | BookingOperationResult> {
  const session = autoridad.tipo === "PUBLIC" ? autoridad.session : null;
  const requestKey = autoridad.tipo === "PUBLIC" ? autoridad.requestKey : undefined;
  const bookingContext=autoridad.tipo==='PUBLIC'?{...autoridad.session,slug:autoridad.slugEsperado}:undefined;
  if(requestKey!==undefined&&(!bookingContext||(!commercial&&!isPetRolloutLocal({id:bookingContext.localId,slug:bookingContext.slug,business_type:'PET_GROOMING'})))){
    throw new BookingOperationError(404,'PET_RESERVATION_NOT_FOUND');
  }
  if(requestKey!==undefined)optionalBookingKey(requestKey);
  const payloadHash = requestKey ? bookingPayloadHash(data) : null;
  const localId = autoridad.tipo === "PUBLIC" ? autoridad.session.localId : autoridad.localId;
  const clienteId = autoridad.tipo === "PUBLIC" ? autoridad.session.clienteId : autoridad.clienteId;
  const lockingRead = session ? " FOR SHARE" : "";
  const connection = await pool.getConnection();
  try {
    // Only this next keyed transaction: local X and existing parent locks remain
    // authoritative; the pre-eligibility key probe must not pin a catalog snapshot.
    if (requestKey) await connection.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
    await connection.beginTransaction();
    // Lock even when there are no turns: all PET reservations of this local serialize here.
    const [locales] = await connection.query<LocalCreacionRow[]>(
      session
        ? "SELECT id, business_type, pet_concurrent_capacity, activo, slug, pet_deposit_enabled, pet_deposit_amount, suscripcion_estado, DATE_FORMAT(suscripcion_vencimiento, '%Y-%m-%d') AS suscripcion_vencimiento FROM locales WHERE id = ? FOR UPDATE"
        : "SELECT id, business_type, pet_concurrent_capacity, slug FROM locales WHERE id = ? FOR UPDATE", [localId],
    );
    if (autoridad.tipo === "PUBLIC" && (!locales.length || locales[0].activo !== 1
      || locales[0].business_type !== "PET_GROOMING" || locales[0].slug !== autoridad.slugEsperado)) {
      throw new PetSessionRequestError(401, "PET_SESSION_INVALID");
    }
    if (!locales.length) throw new TurnoPetError(404, "PET_LOCAL_NOT_FOUND", "Local no encontrado");
    if (locales[0].business_type !== "PET_GROOMING") {
      throw new TurnoPetError(403, "PET_LOCAL_REQUIRED", "Funcionalidad solo para PET_GROOMING");
    }
    if(requestKey&&!commercial&&!isPetRolloutLocal({...locales[0],id:localId}))throw new BookingOperationError(404,'PET_RESERVATION_NOT_FOUND');
    if (session) await bloquearSesionParaReserva(connection, session);
    if (session && requestKey && payloadHash) {
      const receipt = await readBookingOperation(connection, localId, clienteId, requestKey, payloadHash,commercial?.history);
      if (receipt) {
        await comprobarVigenciaSesion(connection, session);
        await connection.commit();
        return { receipt, replay: true };
      }
      if(commercial){
        const [occupiedKey]=await connection.query<RowDataPacket[]>(`SELECT id FROM pet_booking_operations
          WHERE local_id=? AND cliente_original_id=? AND request_key=?`,[localId,clienteId,requestKey]);
        if(occupiedKey.length)throw new BookingOperationError(404,'PET_RESERVATION_NOT_FOUND');
      }
    }
    // Replays retain their original policy. New bookings use the preference under local X.
    const commercialDeposit = commercial && commercial.deposit(locales[0]);
    const policy = commercialDeposit ? {deposit:commercialDeposit,idempotencyRequired:commercialDeposit.required}
      : bookingContext ? resolvePublicBookingPolicy(locales[0],bookingContext) : null;
    if (autoridad.tipo === 'PUBLIC' && policy && bookingContext) {
      if(commercialDeposit){
        assertBookingOffer(bookingContext,commercialDeposit,autoridad.expectedOfferVersion,commercialDeposit.required);
      } else if (isPetRolloutLocal(locales[0])) {
        assertBookingOffer(bookingContext, policy.deposit, autoridad.expectedOfferVersion, bookingOfferCapability().required);
      }
      else if (autoridad.expectedOfferVersion !== undefined) throw new BookingOperationError(409, 'PET_BOOKING_OFFER_CHANGED');
    }
    if (policy) assertPublicBookingKey(requestKey,policy.idempotencyRequired);
    if(commercialDeposit?.required&&!await commercial?.permits(connection,localId))throw new BookingOperationError(409,'PET_DEPOSIT_NOT_READY');
    const holdHistory=commercial?.history??history;
    const petConcurrentCapacity = validarCapacidadPet(locales[0].pet_concurrent_capacity);
    if (session) await requirePetPublicBookingEnabled(connection, locales[0]);
    await expirePetHoldsLocked(connection, localId,undefined,undefined,holdHistory);

    const [mascotas] = await connection.query<MascotaRow[]>(
      session
        ? "SELECT activo, reserva_online_habilitada FROM mascotas WHERE id = ? AND local_id = ? FOR SHARE"
        : "SELECT activo FROM mascotas WHERE id = ? AND local_id = ?",
      [data.mascotaId, localId],
    );
    if (!mascotas.length) throw new TurnoPetError(404, "PET_MASCOTA_NOT_FOUND", "Mascota no encontrada");
    if (mascotas[0].activo !== 1) {
      throw new TurnoPetError(409, "PET_MASCOTA_INACTIVA", "La mascota no está activa para nuevas reservas");
    }
    if (session && mascotas[0].reserva_online_habilitada !== 1) {
      throw new TurnoPetError(404, "PET_MASCOTA_ONLINE_DISABLED", "Mascota no disponible para reserva online");
    }

    const [clientes] = await connection.query<ClienteRow[]>(
      `SELECT nombre, telefono FROM clientes WHERE id = ? AND local_id = ?${lockingRead}`,
      [clienteId, localId],
    );
    if (!clientes.length) throw new TurnoPetError(404, "PET_CLIENTE_NOT_FOUND", "Responsable no encontrado");
    const [relaciones] = await connection.query<RowDataPacket[]>(
      `SELECT cliente_id FROM mascota_clientes
        WHERE mascota_id = ? AND cliente_id = ? AND local_id = ?${lockingRead}`,
      [data.mascotaId, clienteId, localId],
    );
    if (!relaciones.length) {
      throw new TurnoPetError(409, "PET_RESPONSABLE_NO_ASOCIADO", "Responsable no asociado a la mascota");
    }
    if (session) await bloquearConfiguracionCreacion(connection, localId, data);
    const context = await prepararDisponibilidad(connection, localId, data, {
      lockSettings: true, petConcurrentCapacity, rolloutLocal: locales[0],history:holdHistory,
    });

    const slot = context.slots.find(candidate => candidate.startMinutes === horaAMinutos(data.hora));
    if (!slot) throw new TurnoPetError(409, "PET_SLOT_UNAVAILABLE", "El horario ya no está disponible");
    const horaFin = minutosAHora(slot.endMinutes);

    const deposit = policy?.deposit;
    let prepared = null;
    const pilot = !commercial && deposit?.required && isProductionPilotParticipant(process.env,bookingContext)
      ? resolveProductionPilotContract(process.env) : undefined;
    if (deposit?.required) {
      const integration = commercial ? {...await commercial.integration(connection,localId),payloadProfile:'commercial' as const}
        : await readDepositIntegration(connection,localId,process.env,bookingContext);
      if (!requestKey || !deposit.amount || integration.readiness !== 'ready' || !integration.receiver || integration.payloadProfile === null) {
        throw new BookingOperationError(409, 'PET_DEPOSIT_NOT_READY');
      }
      prepared = await prepareDepositOperation(connection, locales[0].slug, deposit.amount, integration.receiver,
         commercial?.frontendOrigin??process.env.FRONTEND_URL,integration.payloadProfile);
    }

    const [turno] = await connection.query<ResultSetHeader>(
      `INSERT INTO turnos (
        local_id, fecha, hora, hora_fin, estilista_id, mascota_id, cliente_id,
        cliente_nombre, cliente_telefono, servicio_id, servicio_nombre_snapshot,
        duracion_servicio_snapshot, alta_exigencia_snapshot, estado, pago_id, pet_deposit_expires_at
      ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      [localId, data.fecha, data.hora, horaFin, data.mascotaId, clienteId,
        clientes[0].nombre, clientes[0].telefono, data.servicioId,
        context.servicioNombre, context.duracionServicio, context.altaExigencia,
        prepared ? 'pendiente_pago' : 'activo', prepared?.expires ?? null],
    );
    for (const extra of context.extras) {
      await connection.query(
        `INSERT INTO turno_extras (turno_id, extra_id, nombre_snapshot, duracion_minutos)
         VALUES (?, ?, ?, ?)`,
        [turno.insertId, extra.id, extra.nombre, extra.duracionMinutos],
      );
    }
    const receipt = requestKey && payloadHash
      ? prepared
        ? await insertDepositBookingOperation(connection, localId, clienteId, turno.insertId, requestKey, payloadHash, prepared,pilot)
        : await insertFreeBookingOperation(connection, localId, clienteId, turno.insertId, requestKey, payloadHash)
      : null;
    if (session) await requirePetPublicBookingEnabled(connection, locales[0]);
    if (session) await comprobarVigenciaSesion(connection, session);
    if (prepared) {
      const [deadline] = await connection.query<RowDataPacket[]>(`SELECT (CAST(? AS DATETIME(3))>UTC_TIMESTAMP(3)
        ${pilot?'AND UTC_TIMESTAMP(3)>=CAST(? AS DATETIME(3)) AND UTC_TIMESTAMP(3)<CAST(? AS DATETIME(3))':''}) AS live`,
      [prepared.expires,...(pilot?[pilot.startsAt.replace('T',' ').replace('Z',''),pilot.endsAt.replace('T',' ').replace('Z','')]:[])]);
      if (deadline[0]?.live !== 1) throw new BookingOperationError(409, 'PET_DEPOSIT_NOT_READY');
      if(pilot){
        try{
          const current=resolvePetFinancialPolicy(process.env);
           if(current.profile!=='production_pilot'||!current.creationEnabled||JSON.stringify(current.pilot)!==JSON.stringify(pilot))throw new Error();
        }catch{throw new BookingOperationError(409,'PET_DEPOSIT_NOT_READY');}
      }
    }
    await connection.commit();
    if (receipt) return { receipt, replay: false };
    return {
      id: turno.insertId, fecha: data.fecha, hora: data.hora, horaFin, estado: "activo",
      mascotaId: data.mascotaId, clienteId, servicioId: data.servicioId,
    };
  } catch (error: unknown) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function reprogramarTurnoPet(
  localId: number,
  turnoId: number,
  data: ReprogramarTurnoPetPayload,
  history?:HistoricalRecoveryScope,
): Promise<TurnoPetReprogramado> {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [locales] = await connection.query<LocalRow[]>(
      "SELECT id, business_type, pet_concurrent_capacity, slug FROM locales WHERE id = ? FOR UPDATE", [localId],
    );
    if (!locales.length) throw new TurnoPetError(404, "PET_LOCAL_NOT_FOUND", "Local no encontrado");
    if (locales[0].business_type !== "PET_GROOMING") {
      throw new TurnoPetError(403, "PET_LOCAL_REQUIRED", "Funcionalidad solo para PET_GROOMING");
    }
    const petConcurrentCapacity = validarCapacidadPet(locales[0].pet_concurrent_capacity);
    await expirePetHoldsLocked(connection, localId,undefined,undefined,history);

    const [turnos] = await connection.query<TurnoPetSnapshotRow[]>(
      `SELECT id, fecha, hora, hora_fin, estado, mascota_id, cliente_id, servicio_id,
              duracion_servicio_snapshot
       FROM turnos
       WHERE id = ? AND local_id = ? AND mascota_id IS NOT NULL
       FOR UPDATE`,
      [turnoId, localId],
    );
    if (!turnos.length) throw new TurnoPetError(404, "PET_TURNO_NOT_FOUND", "Turno no encontrado");
    const turno = turnos[0];
    if (turno.estado !== "activo") {
      throw new TurnoPetError(409, "PET_TURNO_STATE_NOT_REPROGRAMMABLE", "Solo se pueden reprogramar turnos activos");
    }

    if (turno.duracion_servicio_snapshot === null) {
      throw new TurnoPetError(500, "PET_TURNO_SNAPSHOT_INVALID", "El turno no tiene duración de servicio válida");
    }
    const [extras] = await connection.query<ExtraSnapshotRow[]>(
      "SELECT duracion_minutos FROM turno_extras WHERE turno_id = ? ORDER BY id FOR SHARE",
      [turnoId],
    );
    const duracionTotal = calcularDuracionTotal(
      turno.duracion_servicio_snapshot,
      extras.map(extra => extra.duracion_minutos),
    );

    const [mascotas] = await connection.query<MascotaHighDemandRow[]>(
      "SELECT activo, alta_exigencia FROM mascotas WHERE id = ? AND local_id = ? FOR SHARE",
      [turno.mascota_id, localId],
    );
    if (!mascotas.length) throw new TurnoPetError(404, "PET_MASCOTA_NOT_FOUND", "Mascota no encontrada");
    if (mascotas[0].activo !== 1) throw new TurnoPetError(409, "PET_MASCOTA_INACTIVA", "La mascota no está activa");
    if (mascotas[0].alta_exigencia !== 0 && mascotas[0].alta_exigencia !== 1) {
      throw new TurnoPetError(500, "PET_TURNO_SNAPSHOT_INVALID", "La clasificación actual de la mascota es inválida");
    }

    const altaExigencia = mascotas[0].alta_exigencia === 1;
    const settings = altaExigencia ? await obtenerSettingsHighDemand(connection, localId, true) : null;
    const slots = await prepararSlotsPorContexto(connection, localId, {
      fecha: data.fecha,
      duracionMinutos: duracionTotal,
      mascotaId: turno.mascota_id,
      altaExigencia,
      settings,
      petConcurrentCapacity,
      excludeTurnoId: turnoId,
      rolloutLocal: locales[0],history,
    });
    const slot = slots.find(candidate => candidate.startMinutes === horaAMinutos(data.hora));
    if (!slot) throw new TurnoPetError(409, "PET_SLOT_UNAVAILABLE", "El horario ya no está disponible");
    const horaFin = minutosAHora(slot.endMinutes);

    await connection.query<ResultSetHeader>(
      `UPDATE turnos
       SET fecha = ?, hora = ?, hora_fin = ?, alta_exigencia_snapshot = ?
       WHERE id = ? AND local_id = ? AND mascota_id IS NOT NULL AND estado = 'activo'`,
      [data.fecha, data.hora, horaFin, mascotas[0].alta_exigencia, turnoId, localId],
    );
    await connection.commit();
    return {
      id: turnoId,
      fecha: data.fecha,
      hora: data.hora,
      horaFin,
      estado: "activo",
      mascotaId: turno.mascota_id,
      clienteId: turno.cliente_id,
      servicioId: turno.servicio_id,
    };
  } catch (error: unknown) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function cambiarEstadoTurnoPet(
  localId: number,
  turnoId: number,
  nuevoEstado: "cancelado" | "completado",
  history?:HistoricalRecoveryScope,
): Promise<{ id: number; estado: "cancelado" | "completado" }> {
  const code = nuevoEstado === "cancelado"
    ? "PET_TURNO_STATE_NOT_CANCELLABLE"
    : "PET_TURNO_STATE_NOT_COMPLETABLE";
  const action = nuevoEstado === "cancelado" ? "cancelar" : "completar";
  const connection = await pool.getConnection();
  let transactionStarted = false;
  try {
    await connection.beginTransaction();
    transactionStarted = true;
    const [locales] = await connection.query<LocalRow[]>(
      "SELECT id, business_type, slug FROM locales WHERE id = ? FOR UPDATE", [localId],
    );
    if (!locales.length) throw new TurnoPetError(404, "PET_LOCAL_NOT_FOUND", "Local no encontrado");
    if (locales[0].business_type !== "PET_GROOMING") {
      throw new TurnoPetError(403, "PET_LOCAL_REQUIRED", "Funcionalidad solo para PET_GROOMING");
    }

    const [turnos] = await connection.query<TurnoEstadoRow[]>(
      `SELECT estado FROM turnos
       WHERE id = ? AND local_id = ? AND mascota_id IS NOT NULL
       FOR UPDATE`,
      [turnoId, localId],
    );
    if (!turnos.length) throw new TurnoPetError(404, "PET_TURNO_NOT_FOUND", "Turno no encontrado");
    if (nuevoEstado === "cancelado" && turnos[0].estado === "pendiente_pago"
      && (history?await hasHistoricalPendingHold(connection,localId,turnoId,history):isPetRolloutLocal(locales[0]))) {
      await cancelPendingPetHoldLocked(connection, localId, turnoId,undefined,history);
      await connection.commit();
      transactionStarted = false;
      return { id: turnoId, estado: "cancelado" };
    }
    if (turnos[0].estado !== "activo") {
      throw new TurnoPetError(409, code, `Solo se pueden ${action} turnos PET activos`);
    }

    const [result] = await connection.query<ResultSetHeader>(
      `UPDATE turnos
       SET estado = ?
       WHERE id = ? AND local_id = ? AND mascota_id IS NOT NULL AND estado = 'activo'`,
      [nuevoEstado, turnoId, localId],
    );
    if (result.affectedRows !== 1) {
      throw new TurnoPetError(409, code, `Solo se pueden ${action} turnos PET activos`);
    }

    await connection.commit();
    transactionStarted = false;
    return { id: turnoId, estado: nuevoEstado };
  } catch (error: unknown) {
    if (transactionStarted) await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export function cancelarTurnoPet(localId: number, turnoId: number,history?:HistoricalRecoveryScope) {
  return cambiarEstadoTurnoPet(localId, turnoId, "cancelado",history);
}

export function completarTurnoPet(localId: number, turnoId: number) {
  return cambiarEstadoTurnoPet(localId, turnoId, "completado");
}

export async function obtenerDisponibilidadReprogramarTurnoPet(
  localId: number,
  turnoId: number,
  fecha: string,
  history?:HistoricalRecoveryScope,
): Promise<{ fecha: string; duracionMinutos: number; slots: Array<{ horaInicio: string; horaFin: string }> }> {
  // Read-only snapshot; the PATCH reprogramar transaction remains authoritative.
  const [turnos] = await pool.query<TurnoDisponibilidadReprogramarRow[]>(
    `SELECT mascota_id, estado, duracion_servicio_snapshot
     FROM turnos
     WHERE id = ? AND local_id = ? AND mascota_id IS NOT NULL`,
    [turnoId, localId],
  );
  if (!turnos.length) throw new TurnoPetError(404, "PET_TURNO_NOT_FOUND", "Turno no encontrado");
  const turno = turnos[0];
  if (turno.estado !== "activo") {
    throw new TurnoPetError(409, "PET_TURNO_STATE_NOT_REPROGRAMMABLE", "Solo se pueden reprogramar turnos PET activos");
  }
  if (turno.duracion_servicio_snapshot === null) {
    throw new TurnoPetError(500, "PET_TURNO_SNAPSHOT_INVALID", "El turno no tiene duración de servicio válida");
  }

  const [extras] = await pool.query<ExtraSnapshotRow[]>(
    "SELECT duracion_minutos FROM turno_extras WHERE turno_id = ? ORDER BY id",
    [turnoId],
  );
  const duracionMinutos = calcularDuracionTotal(
    turno.duracion_servicio_snapshot,
    extras.map(extra => extra.duracion_minutos),
  );

  const [mascotas] = await pool.query<MascotaHighDemandRow[]>(
    "SELECT activo, alta_exigencia FROM mascotas WHERE id = ? AND local_id = ?",
    [turno.mascota_id, localId],
  );
  if (!mascotas.length) throw new TurnoPetError(404, "PET_MASCOTA_NOT_FOUND", "Mascota no encontrada");
  if (mascotas[0].activo !== 1) throw new TurnoPetError(409, "PET_MASCOTA_INACTIVA", "La mascota no está activa");
  if (mascotas[0].alta_exigencia !== 0 && mascotas[0].alta_exigencia !== 1) {
    throw new TurnoPetError(500, "PET_TURNO_SNAPSHOT_INVALID", "La clasificación actual de la mascota es inválida");
  }

  const altaExigencia = mascotas[0].alta_exigencia === 1;
  const settings = altaExigencia ? await obtenerSettingsHighDemand(pool, localId) : null;
  const slots = await prepararSlotsPorContexto(pool, localId, {
    history,
    fecha,
    duracionMinutos,
    mascotaId: turno.mascota_id,
    altaExigencia,
    settings,
    excludeTurnoId: turnoId,
  });

  return { fecha, duracionMinutos, slots: formatearSlots(slots) };
}

export async function listarTurnosPetAdmin(
  localId: number,
  consulta: ConsultaListadoTurnosPet,
): Promise<TurnoPetAdminListado[]> {
  const rangeMode = consulta.fecha === undefined;
  const datePredicate = rangeMode ? "t.fecha BETWEEN ? AND ?" : "t.fecha = ?";
  const dateValues = rangeMode
    ? [consulta.desde, consulta.hasta]
    : [consulta.fecha];
  const [turnos] = await pool.query<TurnoPetListadoRow[]>(
    `SELECT t.id,
            DATE_FORMAT(t.fecha, '%Y-%m-%d') AS fecha,
            TIME_FORMAT(t.hora, '%H:%i') AS hora,
            TIME_FORMAT(t.hora_fin, '%H:%i') AS hora_fin,
            t.estado,
            t.mascota_id,
            m.nombre AS mascota_nombre,
            t.alta_exigencia_snapshot,
            t.cliente_id,
            t.cliente_nombre,
            t.cliente_telefono,
            t.servicio_id,
            t.servicio_nombre_snapshot,
            t.duracion_servicio_snapshot
     FROM turnos t
     INNER JOIN mascotas m
       ON m.id = t.mascota_id AND m.local_id = t.local_id
     WHERE t.local_id = ?
       AND t.mascota_id IS NOT NULL
       AND ${datePredicate}
     ORDER BY ${rangeMode ? "t.fecha ASC, " : ""}t.hora ASC, t.id ASC`,
    [localId, ...dateValues],
  );
  if (!turnos.length) return [];

  const turnoIds = turnos.map(turno => turno.id);
  const placeholders = turnoIds.map(() => "?").join(", ");
  const [extras] = await pool.query<TurnoExtraListadoRow[]>(
    `SELECT te.turno_id, te.extra_id, te.nombre_snapshot, te.duracion_minutos
     FROM turno_extras te
     INNER JOIN turnos t ON t.id = te.turno_id
     WHERE t.local_id = ?
       AND t.mascota_id IS NOT NULL
       AND t.id IN (${placeholders})
     ORDER BY te.turno_id ASC, te.id ASC`,
    [localId, ...turnoIds],
  );
  const extrasPorTurno = new Map<number, TurnoExtraListadoRow[]>();
  for (const extra of extras) {
    const turnoExtras = extrasPorTurno.get(extra.turno_id) ?? [];
    turnoExtras.push(extra);
    extrasPorTurno.set(extra.turno_id, turnoExtras);
  }

  return turnos.map(turno => ({
    id: turno.id,
    fecha: turno.fecha,
    hora: turno.hora,
    horaFin: turno.hora_fin,
    estado: turno.estado,
    mascota: {
      id: turno.mascota_id,
      nombre: turno.mascota_nombre,
      altaExigenciaSnapshot: turno.alta_exigencia_snapshot === null
        ? null
        : turno.alta_exigencia_snapshot === 1,
    },
    responsable: {
      id: turno.cliente_id,
      nombre: turno.cliente_nombre,
      telefono: turno.cliente_telefono,
    },
    servicio: {
      id: turno.servicio_id,
      nombre: turno.servicio_nombre_snapshot,
      duracionMinutos: turno.duracion_servicio_snapshot,
    },
    extras: (extrasPorTurno.get(turno.id) ?? []).map(extra => ({
      id: extra.extra_id,
      nombre: extra.nombre_snapshot,
      duracionMinutos: extra.duracion_minutos,
    })),
  }));
}
