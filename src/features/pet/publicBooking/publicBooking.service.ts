import type { RowDataPacket } from "mysql2/promise";
import { pool } from "../../../config/db";
import {
  DisponibilidadPetError,
  formatearSlots,
  prepararDisponibilidad,
  type ConsultaDisponibilidadPet,
  type RespuestaDisponibilidadPet,
} from "../disponibilidad/disponibilidad.service";
import { autorizarMascota } from "./publicBooking.authorization";
import { PetSessionRequestError, type PetSessionContext } from "../session/session.types";
import { crearTurnoPetDesdeSesion, crearTurnoPetIdempotenteDesdeSesion } from "../turnos/turnos.service";
import { bookingOfferCapability, bookingOfferVersion } from '../payments/bookingOffer';
import { BookingOperationError, type BookingOperationResult } from "../payments/bookingOperation";
import { resolvePublicBookingPolicy, readDepositIntegration, type DepositPolicyRow } from '../payments/booking.policy';
import { createPetFinancialRuntime } from '../payments/financial.runtime';
import { getOwnBookingReceipt } from '../payments/receipt.service';
import { isPetRolloutLocal } from '../shared/rolloutScope';
import type { HistoricalRecoveryScope } from '../payments/financial.policy';
import type { CommercialBooking, CommercialPolicy } from '../payments/commercial.policy';
import { TurnoPetError, type SeleccionCreacionTurnoPet } from "../turnos/turnos.types";
import { PetPublicBookingUnavailableError, PetPublicLocalUnavailableError, requirePetPublicBookingForLocal } from "../shared/publicBookingAccess";
import {
  PublicBookingError,
  duracionPublica,
  type OpcionesReserva,
  type OpcionesReservaExtra,
  type OpcionesReservaServicio,
  type TurnoPublicoCreado,
} from "./publicBooking.types";

interface ServicioRow extends RowDataPacket {
  id: number;
  nombre: string;
  descripcion: string | null;
  duracion_minutos: number;
}

interface ExtraRow extends RowDataPacket {
  id: number;
  nombre: string;
  duracion_minutos: number;
}

async function listarServiciosPublicos(localId: number, mascotaId: number): Promise<OpcionesReservaServicio[]> {
  const [rows] = await pool.query<ServicioRow[]>(
    `SELECT s.id, s.nombre, s.descripcion, ms.duracion_minutos
     FROM mascota_servicios ms
     JOIN servicios s ON s.id = ms.servicio_id AND s.local_id = ms.local_id
     WHERE ms.mascota_id = ? AND ms.local_id = ? AND s.activo = 1
     ORDER BY s.nombre, s.id`,
    [mascotaId, localId],
  );
  return rows.map(row => ({
    id: row.id,
    nombre: row.nombre,
    descripcion: row.descripcion,
    duracionMinutos: duracionPublica(row.duracion_minutos, `mascota_servicios[${row.id}]`),
  }));
}

async function listarExtrasPublicos(localId: number, mascotaId: number): Promise<OpcionesReservaExtra[]> {
  const [rows] = await pool.query<ExtraRow[]>(
    `SELECT e.id, e.nombre, me.duracion_minutos
     FROM mascota_extras me
     JOIN extras e ON e.id = me.extra_id AND e.local_id = me.local_id
     WHERE me.mascota_id = ? AND me.local_id = ? AND e.activo = 1
     ORDER BY e.nombre, e.id`,
    [mascotaId, localId],
  );
  return rows.map(row => ({
    id: row.id,
    nombre: row.nombre,
    duracionExtraMinutos: duracionPublica(row.duracion_minutos, `mascota_extras[${row.id}]`),
  }));
}

/**
 * Read-only, non-durable snapshot: availability and booking will revalidate.
 * Servicios and extras are fetched separately to avoid a cartesian product.
 */
export async function obtenerOpcionesReserva(localId: number, clienteId: number, mascotaId: number,_slug?:string,
  commercial?:CommercialPolicy): Promise<OpcionesReserva> {
  try {
    const local = await requirePetPublicBookingForLocal(pool, localId);
    await autorizarMascota(localId, clienteId, mascotaId);
    const [servicios, extras] = await Promise.all([
      listarServiciosPublicos(localId, mascotaId),
      listarExtrasPublicos(localId, mascotaId),
    ]);
    if(!commercial&&!isPetRolloutLocal(local))return {servicios,extras};
    const bookingContext={localId,clienteId,slug:local.slug};
    const [rows] = await pool.query<(RowDataPacket & DepositPolicyRow)[]>(
      'SELECT pet_deposit_enabled,pet_deposit_amount FROM locales WHERE id=?', [localId]);
    if (rows.length !== 1) throw new PublicBookingError(404,'PET_PUBLIC_LOCAL_UNAVAILABLE','Local no disponible');
    if(commercial){
      const deposit=commercial.deposit(rows[0]);
      const available=!deposit.required||(await commercial.integration(pool,localId)).serviceAvailable;
      return {servicios,extras,bookingContract:{version:1,idempotencyRequired:deposit.required},deposit:{...deposit,currency:'ARS',available},
        offerPrecondition:{version:1,required:deposit.required},offerVersion:bookingOfferVersion(bookingContext,deposit)};
    }
    const {idempotencyRequired,deposit} = resolvePublicBookingPolicy(rows[0],bookingContext);
    const available = !deposit.required || (await readDepositIntegration(pool,localId,process.env,bookingContext)).readiness === 'ready';
    return { servicios, extras, bookingContract:{version:1,idempotencyRequired}, deposit:{...deposit,currency:'ARS',available},
      offerPrecondition:bookingOfferCapability(), offerVersion:bookingOfferVersion(bookingContext,deposit) };
  } catch (error: unknown) {
    mapearErrorPublicBooking(error);
  }
}

/**
 * Explicit internal -> public mapping. Only known PET-07 disqualifications are
 * translated; integrity errors, RangeError and anything unrecognized are
 * rethrown into the sanitized 500 pipeline. Empty slots are a valid answer.
 */
function mapearErrorPublicBooking(error: unknown): never {
  if (error instanceof BookingOperationError) {
    throw new PublicBookingError(error.status, error.code, "Operación de reserva no disponible");
  }
  if (error instanceof PetPublicBookingUnavailableError) {
    throw new PublicBookingError(409, "PET_BOOKING_UNAVAILABLE", "Reserva no disponible");
  }
  if (error instanceof PetPublicLocalUnavailableError) {
    throw new PublicBookingError(401, "PET_SESSION_INVALID", "Sesión inválida");
  }
  if ((error instanceof DisponibilidadPetError || error instanceof TurnoPetError
    || error instanceof PetSessionRequestError) && error.status < 500) {
    switch (error.code) {
      case "PET_SESSION_INVALID":
      case "PET_LOCAL_NOT_FOUND":
      case "PET_LOCAL_REQUIRED":
      case "PET_CLIENTE_NOT_FOUND":
        throw new PublicBookingError(401, "PET_SESSION_INVALID", "Sesión inválida");
      case "PET_MASCOTA_NOT_FOUND":
      case "PET_MASCOTA_INACTIVA":
      case "PET_MASCOTA_ONLINE_DISABLED":
      case "PET_RESPONSABLE_NO_ASOCIADO":
        throw new PublicBookingError(404, "PET_MASCOTA_UNAVAILABLE", "Mascota no disponible");
      case "PET_SERVICIO_NOT_FOUND":
      case "PET_SERVICIO_INACTIVO":
      case "PET_SERVICIO_NO_ASOCIADO":
        throw new PublicBookingError(404, "PET_SERVICE_UNAVAILABLE", "Servicio no disponible");
      case "PET_EXTRA_NOT_FOUND":
      case "PET_EXTRA_INACTIVO":
      case "PET_EXTRA_NO_ASOCIADO":
        throw new PublicBookingError(404, "PET_EXTRA_UNAVAILABLE", "Extra no disponible");
      case "PET_SLOT_UNAVAILABLE":
        throw new PublicBookingError(409, "PET_SLOT_UNAVAILABLE", "Horario no disponible");
      case "PET_HIGH_DEMAND_SETTINGS_REQUIRED":
        throw new PublicBookingError(409, "PET_BOOKING_UNAVAILABLE", "Reserva no disponible");
      default:
        throw error;
    }
  }
  throw error;
}

/**
 * Informative, non-durable snapshot: no transaction, locks or holds. The booking
 * flow (PET-12E) revalidates every rule under a transaction. The shared domain
 * (prepararDisponibilidad) stays the single source of truth for durations,
 * service/extra validation, schedules, blocks, occupancy, high-demand and TZ.
 */
export async function obtenerDisponibilidadPublica(
  localId: number,
  clienteId: number,
  consulta: ConsultaDisponibilidadPet,
  history?:HistoricalRecoveryScope,
): Promise<RespuestaDisponibilidadPet> {
  try {
    await requirePetPublicBookingForLocal(pool, localId);
    await autorizarMascota(localId, clienteId, consulta.mascotaId);
    const resultado = await prepararDisponibilidad(pool, localId, consulta, {history});
    return {
      fecha: consulta.fecha,
      duracionMinutos: resultado.duracionMinutos,
      slots: formatearSlots(resultado.slots),
    };
  } catch (error: unknown) {
    mapearErrorPublicBooking(error);
  }
}

/** Headerless pilot compatibility: preserves the deployed response and transaction. */
export async function crearReservaPublica(
  context: PetSessionContext,
  slugEsperado: string,
  seleccion: SeleccionCreacionTurnoPet,
  expectedOfferVersion?: string,
  history?:HistoricalRecoveryScope,
  commercial?:CommercialPolicy,
): Promise<TurnoPublicoCreado> {
  try {
    const turno = await crearTurnoPetDesdeSesion(context, slugEsperado, seleccion, expectedOfferVersion,history,commercial);
    // Explicit projection; the shared ADMIN result also carries internal IDs.
    return { id: turno.id, fecha: turno.fecha, hora: turno.hora, horaFin: turno.horaFin, estado: turno.estado };
  } catch (error: unknown) {
    mapearErrorPublicBooking(error);
  }
}

export async function crearReservaPublicaIdempotente(
  context: PetSessionContext, slugEsperado: string, seleccion: SeleccionCreacionTurnoPet, requestKey: string, expectedOfferVersion?: string,
  commercial?:CommercialBooking,
): Promise<BookingOperationResult> {
  let result: BookingOperationResult;
  try {
    result = await crearTurnoPetIdempotenteDesdeSesion(context, slugEsperado, seleccion, requestKey, expectedOfferVersion,commercial?.policy);
  } catch (error: unknown) {
    if (error && typeof error === "object" && "code" in error
      && (error.code === "ER_LOCK_WAIT_TIMEOUT" || error.code === "ER_LOCK_DEADLOCK")) {
      throw new PublicBookingError(409, "PET_REQUEST_IN_PROGRESS", "Reintentar la misma operación");
    }
    mapearErrorPublicBooking(error);
  }
  // The creation transaction has committed AND released its connection. Replays never dispatch.
  if (result.replay || !result.receipt.deposit.required) return result;
  let dispatchFailed = false;
  try {
    const dispatched = commercial ? await commercial.dispatchNew(context.localId,result.receipt.operationId)
      : await createPetFinancialRuntime({db:pool,env:process.env})?.dispatcher.dispatchCreation(context.localId,result.receipt.operationId);
    if (!dispatched) dispatchFailed = true;
    else {
      dispatchFailed = dispatched.status === 'disabled' || dispatched.status === 'not_admitted';
    }
  } catch { dispatchFailed = true; /* The durable operation survives post-commit uncertainty. */ }
  try {
    const receipt = await getOwnBookingReceipt(context,slugEsperado,result.receipt.operationId,commercial?.policy.history);
    if (dispatchFailed && receipt.checkout.status === 'generating' && receipt.checkout.code === null) {
      receipt.checkout.code = 'PET_CHECKOUT_UNAVAILABLE';
    }
    return {...result,receipt};
  } catch {
    // A post-commit read/session failure cannot turn a known reservation into an unknown creation.
    return {...result,receipt:{...result.receipt,checkout:{status:'generating',url:null,code:'PET_PAYMENT_VERIFICATION_DELAYED'}}};
  }
}
