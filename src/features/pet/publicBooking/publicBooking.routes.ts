import { Router } from "express";
import { crear, disponibilidad, obtener, recibo, reservas } from "./publicBooking.controller";
import { petPublicSessionMiddleware } from "../session/petPublicSession.middleware";
import { historicalScopeIncludesLocal, type HistoricalRecoveryScope } from '../payments/financial.policy';
import type { CommercialBooking } from '../payments/commercial.policy';

function buildRouter(history?:HistoricalRecoveryScope,commercial?:CommercialBooking) {
  const router = Router();
  const commercialFor = (id: number | undefined) =>
    commercial && id !== undefined && historicalScopeIncludesLocal(commercial.policy.history,id) ? commercial : undefined;
  const readHistory = (id: number | undefined) => history ?? commercialFor(id)?.policy.history;
  router.get("/:slug/mascotas/:mascotaId/opciones-reserva", petPublicSessionMiddleware,(req,res,next)=>obtener(req,res,next,commercialFor(req.petSession?.localId)?.policy));
  router.post("/:slug/disponibilidad", petPublicSessionMiddleware, (req,res,next)=>disponibilidad(req,res,next,readHistory(req.petSession?.localId)));
  router.post("/:slug/turnos", petPublicSessionMiddleware, (req,res,next)=>crear(req,res,next,history,commercialFor(req.petSession?.localId)));
  router.get('/:slug/reservas',petPublicSessionMiddleware,(req,res,next)=>reservas(req,res,next,readHistory(req.petSession?.localId)));
  router.get('/:slug/reservas/:operationId',petPublicSessionMiddleware,(req,res,next)=>recibo(req,res,next,readHistory(req.petSession?.localId)));
  return router;
}

export function createPublicBookingRouter(history?:HistoricalRecoveryScope) { return buildRouter(history); }
export function createCommercialPublicBookingRouter(commercial:CommercialBooking) { return buildRouter(undefined,commercial); }

export default createPublicBookingRouter();
