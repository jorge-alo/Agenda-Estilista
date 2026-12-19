import { Router } from "express";
import { obtener } from "./disponibilidad.controller";
import { authorizeRole } from "../../../middlewares/authorizeRole";
import { historicalScopeIncludesLocal, type HistoricalRecoveryScope } from '../payments/financial.policy';
import type { AuthRequest } from '../../../middlewares/auth.middleware';

export function createDisponibilidadRouter(history?:HistoricalRecoveryScope) {
  const router = Router();
  router.get("/disponibilidad", authorizeRole("admin"), (req:AuthRequest,res)=>
    obtener(req,res,history && historicalScopeIncludesLocal(history,req.user?.localId) ? history : undefined));
  return router;
}
export default createDisponibilidadRouter();
