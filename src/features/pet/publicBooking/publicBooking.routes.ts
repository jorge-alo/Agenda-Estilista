import { Router } from "express";
import { crear, disponibilidad, obtener, recibo, reservas } from "./publicBooking.controller";
import { petPublicSessionMiddleware } from "../session/petPublicSession.middleware";

const publicBookingRouter = Router();

publicBookingRouter.get("/:slug/mascotas/:mascotaId/opciones-reserva", petPublicSessionMiddleware, obtener);
publicBookingRouter.post("/:slug/disponibilidad", petPublicSessionMiddleware, disponibilidad);
publicBookingRouter.post("/:slug/turnos", petPublicSessionMiddleware, crear);
publicBookingRouter.get('/:slug/reservas',petPublicSessionMiddleware,reservas);
publicBookingRouter.get('/:slug/reservas/:operationId',petPublicSessionMiddleware,recibo);

export default publicBookingRouter;
