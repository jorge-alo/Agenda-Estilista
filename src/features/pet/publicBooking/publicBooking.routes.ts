import { Router } from "express";
import { crear, disponibilidad, obtener, recibo, reservas } from "./publicBooking.controller";
import { petPublicSessionMiddleware } from "../session/petPublicSession.middleware";
import type { HistoricalRecoveryScope } from '../payments/financial.policy';

export function createPublicBookingRouter(history?:HistoricalRecoveryScope) {
  const router = Router();
  router.get("/:slug/mascotas/:mascotaId/opciones-reserva", petPublicSessionMiddleware, obtener);
  router.post("/:slug/disponibilidad", petPublicSessionMiddleware, (req,res,next)=>disponibilidad(req,res,next,history));
  router.post("/:slug/turnos", petPublicSessionMiddleware, (req,res,next)=>crear(req,res,next,history));
  router.get('/:slug/reservas',petPublicSessionMiddleware,(req,res,next)=>reservas(req,res,next,history));
  router.get('/:slug/reservas/:operationId',petPublicSessionMiddleware,(req,res,next)=>recibo(req,res,next,history));
  return router;
}

export default createPublicBookingRouter();
