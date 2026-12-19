import { Router } from "express";
import { authMiddleware, type AuthRequest } from "../../middlewares/auth.middleware";
import { requirePetBusiness } from "../../middlewares/requirePetBusiness";
import serviciosRouter from "./servicios/servicios.routes";
import mascotasRouter from "./mascotas/mascotas.routes";
import preferenciasD30Router from "./recordatorios/recurrencia.preferencias.routes";
import extrasRouter from "./extras/extras.routes";
import horariosRouter from "./horarios/horarios.routes";
import bloqueosRouter from "./bloqueos/bloqueos.routes";
import settingsRouter from "./settings/settings.routes";
import paymentSettingsRouter, { createPetDepositSettingsRouter } from "./payments/settings.routes";
import paymentOperationsRouter, { createPaymentOperationsRouter } from './payments/operations.routes';
import { validarLocalContext } from "./payments/settings.controller";
import { createDisponibilidadRouter } from "./disponibilidad/disponibilidad.routes";
import { createPetTurnosRouter } from "./turnos/turnos.routes";
import { solicitudesAdminRouter } from "./solicitudes/solicitudes.routes";
import historialRouter from "./historial/historial.routes";
import type { CommercialPolicy } from './payments/commercial.policy';
import { historicalScopeIncludesLocal, type HistoricalRecoveryScope } from './payments/financial.policy';

export function createPetAdminRouter(commercial?:{policy:CommercialPolicy;executionScope?:HistoricalRecoveryScope}) {
  const router = Router();
  const history = commercial?.policy.history;
  router.use("/historial", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use('/payments/operations',(_req,res,next)=>{res.set('Cache-Control','no-store');next();});
  router.use(authMiddleware);
  router.use("/payments/settings", validarLocalContext);
  router.use('/payments/operations',validarLocalContext);
  router.use(requirePetBusiness);

  router.use(serviciosRouter,mascotasRouter,preferenciasD30Router,extrasRouter,horariosRouter,bloqueosRouter,settingsRouter);
  if (commercial && history) {
    const scoped = Router().use(createPetDepositSettingsRouter(commercial.policy),
      createPaymentOperationsRouter({history,executionScope:commercial.executionScope}));
    const legacy = Router().use(paymentSettingsRouter,paymentOperationsRouter);
    router.use((req:AuthRequest,res,next)=>
      (historicalScopeIncludesLocal(history,req.user?.localId) ? scoped : legacy)(req,res,next));
  } else {
    router.use(paymentSettingsRouter,paymentOperationsRouter);
  }
  router.use(createDisponibilidadRouter(history),createPetTurnosRouter(history),solicitudesAdminRouter,historialRouter);
  return router;
}
export default createPetAdminRouter();
