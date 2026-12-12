import { Router } from 'express';
import { crearLinkPago, webhook, webhookTurno, webhookSuscripcion } from './pagos.controller';
import { authMiddleware } from '../../middlewares/auth.middleware';
import { requireBeautyBusiness } from '../../middlewares/requireBeautyBusiness';

const pagosRouter = Router();

// Ruta legacy de creación de link de pago: solo BEAUTY. PET usa OAuth/Orders.
pagosRouter.post('/crear-link', authMiddleware, requireBeautyBusiness, crearLinkPago);

// Webhook de Mercado Pago (NO requiere autenticación, MP lo llama directamente)
pagosRouter.post('/webhook', webhook);
pagosRouter.post('/webhook/turnos', webhookTurno);
pagosRouter.post('/webhook/suscripciones', webhookSuscripcion);

export default pagosRouter;
