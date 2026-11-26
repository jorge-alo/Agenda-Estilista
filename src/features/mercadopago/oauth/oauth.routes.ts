import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { authMiddleware } from '../../../middlewares/auth.middleware';
import { authorizeRole } from '../../../middlewares/authorizeRole';
import { createRuntimeMpOAuthController } from './oauth.controller';

const callbackLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'No se pudo procesar la respuesta de Mercado Pago.' },
});

const startLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos. Volvé a probar más tarde.' },
});

export function createMpOAuthRouter(controller = createRuntimeMpOAuthController()) {
  const router = Router();
  // Mercado Pago redirects here without the browser's AgendaOK JWT.
  router.get('/callback', callbackLimiter, controller.callback);

  router.use(authMiddleware, authorizeRole('admin'));
  router.get('/status', controller.status);
  router.post('/start', startLimiter, controller.start);
  router.post('/confirm', controller.confirm);
  router.post('/refresh', startLimiter, controller.refresh);
  router.delete('/binding', controller.disconnect);
  return router;
}

export const mpOAuthRouter = createMpOAuthRouter();
