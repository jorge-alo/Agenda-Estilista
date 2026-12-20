import { Router, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { authMiddleware, type AuthRequest } from '../../../middlewares/auth.middleware';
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

/** Commercial availability does not admit exchanges or credential mutations. */
export function createPausedMpOAuthRouter(allows: (localId: number | undefined) => Promise<boolean>) {
  const router = Router();
  const unavailable = (res: Response) => res.status(503).json({error:'PET_OAUTH_UNAVAILABLE'});
  router.use((_req,res,next)=>{res.set('Cache-Control','no-store');next();});
  router.get('/callback',callbackLimiter,(_req,res)=>unavailable(res.set('Referrer-Policy','no-referrer')));
  router.use(authMiddleware, authorizeRole('admin'));
  const paused = async (req: AuthRequest, res: Response) => {
    try {
      if(!await allows(req.user?.localId))return res.status(403).json({error:'PET_COMMERCIAL_UNAVAILABLE'});
    } catch { /* No failure can reach the OAuth runtime. */ }
    return unavailable(res);
  };
  router.get('/status',paused);
  router.post(['/start','/confirm','/refresh'],paused);
  router.delete('/binding',paused);
  return router;
}
