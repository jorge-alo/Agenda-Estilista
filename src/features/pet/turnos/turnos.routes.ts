import { Router } from "express";
import { authorizeRole } from "../../../middlewares/authorizeRole";
import { cancelar, completar, crear, disponibilidadReprogramacion, listar, reprogramar } from "./turnos.controller";
import { historicalScopeIncludesLocal, type HistoricalRecoveryScope } from '../payments/financial.policy';
import type { AuthRequest } from '../../../middlewares/auth.middleware';

export function createPetTurnosRouter(history?:HistoricalRecoveryScope) {
  const router = Router();
  const historyFor = (req:AuthRequest) => history && historicalScopeIncludesLocal(history,req.user?.localId) ? history : undefined;
  // authMiddleware and requirePetBusiness are already applied in pet.routes.ts.
  router.post("/turnos", authorizeRole("admin"), (req,res)=>crear(req,res,historyFor(req)));
  router.get("/turnos", authorizeRole("admin"), listar);
  router.get("/turnos/:id/disponibilidad", authorizeRole("admin"), (req,res)=>disponibilidadReprogramacion(req,res,historyFor(req)));
  router.patch("/turnos/:id/reprogramar", authorizeRole("admin"), (req,res)=>reprogramar(req,res,historyFor(req)));
  router.patch("/turnos/:id/cancelar", authorizeRole("admin"), (req,res)=>cancelar(req,res,historyFor(req)));
  router.patch("/turnos/:id/completar", authorizeRole("admin"), completar);
  return router;
}
export default createPetTurnosRouter();
