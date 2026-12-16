import type { NextFunction, Request, Response } from "express";
import { crearReservaPublica, crearReservaPublicaIdempotente, obtenerDisponibilidadPublica, obtenerOpcionesReserva } from "./publicBooking.service";
import { PublicBookingError, validarConsultaDisponibilidadPublica, validarSolicitudCreacionPublica, validarMascotaId } from "./publicBooking.types";
import { BookingOperationError, optionalBookingKey } from "../payments/bookingOperation";
import { getOwnBookingReceipt, replayOwnBooking } from '../payments/receipt.service';
import { listOwnReservations } from '../payments/reservationDiscovery.service';
import { PetSessionRequestError } from '../session/session.types';
import { assertPublicBookingKey, publicBookingMode } from '../payments/booking.policy';
import { isProductionPilotParticipant, type HistoricalRecoveryScope } from '../payments/financial.policy';
import { pool } from '../../../config/db';
import { isPetRolloutLocal, readPetRolloutLocal } from '../shared/rolloutScope';
import type { CommercialBooking, CommercialPolicy } from '../payments/commercial.policy';

export async function recibo(req:Request,res:Response,next:NextFunction,history?:HistoricalRecoveryScope):Promise<void>{
  res.set('Cache-Control','no-store');
  try{
    if(!req.petSession||typeof req.params.slug!=='string'){res.status(401).json({error:'PET_SESSION_INVALID'});return;}
    res.json(await getOwnBookingReceipt(req.petSession,req.params.slug,req.params.operationId,history));
  }catch(error){
    if(error instanceof BookingOperationError||error instanceof PetSessionRequestError){res.status(error.status).json({error:error.code});return;}
    next(error);
  }
}

export async function reservas(req: Request, res: Response, next: NextFunction,history?:HistoricalRecoveryScope): Promise<void> {
  res.set('Cache-Control', 'no-store');
  try {
    if (!req.petSession || typeof req.params.slug !== 'string') {
      res.status(401).json({ error: 'PET_SESSION_INVALID' });
      return;
    }
    res.json(await listOwnReservations(req.petSession, req.params.slug, req.query,history));
  } catch (error) {
    if (error instanceof BookingOperationError || error instanceof PetSessionRequestError) {
      res.status(error.status).json({ error: error.code });
      return;
    }
    next(error);
  }
}

export async function obtener(req: Request, res: Response, next: NextFunction,commercial?:CommercialPolicy): Promise<void> {
  res.set("Cache-Control", "no-store");
  try {
    const context = req.petSession;
    if (!context) {
      res.status(401).json({ error: "PET_SESSION_INVALID" });
      return;
    }
    const mascotaId = validarMascotaId(req.params.mascotaId);
    const opciones = await obtenerOpcionesReserva(context.localId, context.clienteId, mascotaId,
      typeof req.params.slug==='string'?req.params.slug:undefined,commercial);
    res.status(200).json(opciones);
  } catch (error: unknown) {
    if (error instanceof PublicBookingError || error instanceof BookingOperationError) {
      res.status(error.status).json({ error: error.code });
      return;
    }
    next(error);
  }
}

export async function disponibilidad(req: Request, res: Response, next: NextFunction,history?:HistoricalRecoveryScope): Promise<void> {
  res.set("Cache-Control", "no-store");
  try {
    const context = req.petSession;
    if (!context) {
      res.status(401).json({ error: "PET_SESSION_INVALID" });
      return;
    }
    const consulta = validarConsultaDisponibilidadPublica(req.body);
    const resultado = await obtenerDisponibilidadPublica(context.localId, context.clienteId, consulta,history);
    res.status(200).json(resultado);
  } catch (error: unknown) {
    if (error instanceof PublicBookingError) {
      res.status(error.status).json({ error: error.code });
      return;
    }
    next(error);
  }
}

export async function crear(req: Request, res: Response, next: NextFunction,history?:HistoricalRecoveryScope,commercial?:CommercialBooking): Promise<void> {
  res.set("Cache-Control", "no-store");
  try {
    const context = req.petSession;
    const slug = req.params.slug;
    if (!context || typeof slug !== "string") {
      res.status(401).json({ error: "PET_SESSION_INVALID" });
      return;
    }
    if (history) {
      const {seleccion}=validarSolicitudCreacionPublica(req.body,true);
      res.status(200).json(await replayOwnBooking(context,slug,req.headers['idempotency-key'],seleccion,history));
      return;
    }
    if (commercial) {
      const requestKey=optionalBookingKey(req.headers['idempotency-key']);
      const {seleccion,expectedOfferVersion}=validarSolicitudCreacionPublica(req.body,true);
      if(requestKey){
        const result=await crearReservaPublicaIdempotente(context,slug,seleccion,requestKey,expectedOfferVersion,commercial);
        res.status(result.replay?200:201).json(result.receipt);
      }else res.status(201).json(await crearReservaPublica(context,slug,seleccion,expectedOfferVersion,undefined,commercial.policy));
      return;
    }
    const rollout = isPetRolloutLocal(await readPetRolloutLocal(pool,context.localId));
    // Legacy ignored this header, including malformed values. It must not opt another tenant in.
    const requestKey = rollout ? optionalBookingKey(req.headers["idempotency-key"]) : undefined;
    const bookingContext = {...context,slug};
    // For the production participant, only the locked preference can require a key.
    if (!requestKey && !isProductionPilotParticipant(process.env,bookingContext)) {
      assertPublicBookingKey(requestKey,publicBookingMode(process.env,bookingContext)==='required');
    }
    const {seleccion, expectedOfferVersion} = validarSolicitudCreacionPublica(req.body, rollout);
    if (requestKey) {
      const result = await crearReservaPublicaIdempotente(context, slug, seleccion, requestKey, expectedOfferVersion);
      res.status(result.replay ? 200 : 201).json(result.receipt);
      return;
    }
    const turno = await crearReservaPublica(context, slug, seleccion, expectedOfferVersion,history);
    res.status(201).json(turno);
  } catch (error: unknown) {
    if (error instanceof PublicBookingError || error instanceof BookingOperationError || (history&&error instanceof PetSessionRequestError)) {
      if (error.code === "PET_REQUEST_IN_PROGRESS") res.set("Retry-After", "2");
      res.status(error.status).json({ error: error.code });
      return;
    }
    next(error);
  }
}
