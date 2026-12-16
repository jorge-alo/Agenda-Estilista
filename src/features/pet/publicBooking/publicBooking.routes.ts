import { Router } from "express";
import { crear, disponibilidad, obtener, recibo, reservas } from "./publicBooking.controller";
import { petPublicSessionMiddleware } from "../session/petPublicSession.middleware";
import type { HistoricalRecoveryScope } from '../payments/financial.policy';
import type { CommercialBooking } from '../payments/commercial.policy';

function buildRouter(history?:HistoricalRecoveryScope,commercial?:CommercialBooking) {
  const router = Router();
  const readHistory = history ?? commercial?.policy.history;
  router.get("/:slug/mascotas/:mascotaId/opciones-reserva", petPublicSessionMiddleware,(req,res,next)=>obtener(req,res,next,commercial?.policy));
  router.post("/:slug/disponibilidad", petPublicSessionMiddleware, (req,res,next)=>disponibilidad(req,res,next,readHistory));
  router.post("/:slug/turnos", petPublicSessionMiddleware, (req,res,next)=>crear(req,res,next,history,commercial));
  router.get('/:slug/reservas',petPublicSessionMiddleware,(req,res,next)=>reservas(req,res,next,readHistory));
  router.get('/:slug/reservas/:operationId',petPublicSessionMiddleware,(req,res,next)=>recibo(req,res,next,readHistory));
  return router;
}

export function createPublicBookingRouter(history?:HistoricalRecoveryScope) { return buildRouter(history); }
export function createCommercialPublicBookingRouter(commercial:CommercialBooking) { return buildRouter(undefined,commercial); }

export default createPublicBookingRouter();
