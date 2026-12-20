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
import { pool } from '../../config/db';
import { authorizeRole } from '../../middlewares/authorizeRole';
import { readCommercialAccess, type CommercialSettingsAccess } from './payments/commercialAccess';

export function createPetAdminRouter(commercial?:{policy:CommercialPolicy;executionScope?:HistoricalRecoveryScope;presentationOnly?:boolean},access?:CommercialSettingsAccess) {
  const router = Router();
  const history = commercial?.policy.history;
  router.use("/historial", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use('/payments/operations',(_req,res,next)=>{res.set('Cache-Control','no-store');next();});
  router.use(['/payments/capabilities','/payments/settings'],(_req,res,next)=>{res.set('Cache-Control','no-store');next();});
  router.use(authMiddleware);
  if(access)router.get('/payments/capabilities',authorizeRole('admin'),validarLocalContext,async(req:AuthRequest,res)=>{
    const localId=req.user!.localId;
    try {
      res.json({localId,commercialAvailable:await readCommercialAccess(pool,localId,access.availability)});
    } catch {
      res.status(503).json({error:'PET_COMMERCIAL_UNAVAILABLE'});
    }
  });
  router.use("/payments/settings", validarLocalContext);
  router.use('/payments/operations',validarLocalContext);
  router.use(requirePetBusiness);

  router.use(serviciosRouter,mascotasRouter,preferenciasD30Router,extrasRouter,horariosRouter,bloqueosRouter,settingsRouter);
  const legacy = access ? Router().use(createPetDepositSettingsRouter(undefined,access),
    createPaymentOperationsRouter(undefined,access.availability)) : Router().use(paymentSettingsRouter,paymentOperationsRouter);
  if (commercial && history) {
    const scoped = Router().use(createPetDepositSettingsRouter(commercial.presentationOnly?undefined:commercial.policy,access && {...access,metadataScope:history}),
      createPaymentOperationsRouter({history,executionScope:commercial.executionScope},access?.availability));
    router.use((req:AuthRequest,res,next)=>
      (historicalScopeIncludesLocal(history,req.user?.localId) ? scoped : legacy)(req,res,next));
  } else {
    router.use(legacy);
  }
  router.use(createDisponibilidadRouter(history),createPetTurnosRouter(history),solicitudesAdminRouter,historialRouter);
  return router;
}
export default createPetAdminRouter();
