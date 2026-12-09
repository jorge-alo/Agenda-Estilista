import { Router } from "express";
import { authMiddleware } from "../../middlewares/auth.middleware";
import { requirePetBusiness } from "../../middlewares/requirePetBusiness";
import serviciosRouter from "./servicios/servicios.routes";
import mascotasRouter from "./mascotas/mascotas.routes";
import preferenciasD30Router from "./recordatorios/recurrencia.preferencias.routes";
import extrasRouter from "./extras/extras.routes";
import horariosRouter from "./horarios/horarios.routes";
import bloqueosRouter from "./bloqueos/bloqueos.routes";
import settingsRouter from "./settings/settings.routes";
import paymentSettingsRouter from "./payments/settings.routes";
import paymentOperationsRouter from './payments/operations.routes';
import { validarLocalContext } from "./payments/settings.controller";
import disponibilidadRouter from "./disponibilidad/disponibilidad.routes";
import turnosRouter from "./turnos/turnos.routes";
import { solicitudesAdminRouter } from "./solicitudes/solicitudes.routes";
import historialRouter from "./historial/historial.routes";

const petRouter = Router();

petRouter.use("/historial", (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
petRouter.use('/payments/operations',(_req,res,next)=>{res.set('Cache-Control','no-store');next();});
petRouter.use(authMiddleware);
petRouter.use("/payments/settings", validarLocalContext);
petRouter.use('/payments/operations',validarLocalContext);
petRouter.use(requirePetBusiness);

petRouter.use(serviciosRouter);
petRouter.use(mascotasRouter);
petRouter.use(preferenciasD30Router);
petRouter.use(extrasRouter);
petRouter.use(horariosRouter);
petRouter.use(bloqueosRouter);
petRouter.use(settingsRouter);
petRouter.use(paymentSettingsRouter);
petRouter.use(paymentOperationsRouter);
petRouter.use(disponibilidadRouter);
petRouter.use(turnosRouter);
petRouter.use(solicitudesAdminRouter);
petRouter.use(historialRouter);

export default petRouter;
