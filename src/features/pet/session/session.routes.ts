import { Router } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { consumeAccess, getSessionMe, logoutSession, requestAccess } from "./session.controller";
import { petPublicSessionMiddleware } from "./petPublicSession.middleware";

const requestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  keyGenerator: req => `${ipKeyGenerator(req.ip ?? "", 56)}:${String(req.params.slug)}`,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Demasiadas solicitudes. Intentá nuevamente más tarde." },
});

const consumeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyGenerator: req => `${ipKeyGenerator(req.ip ?? "", 56)}:${String(req.params.slug)}`,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Demasiadas solicitudes. Intentá nuevamente más tarde." },
});

export function createPetSessionPublicRouter(commercialLocalId?:number) {
  const router = Router();
  router.post("/:slug/session/request", requestLimiter, requestAccess);
  router.post("/:slug/session/consume", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  }, consumeLimiter, consumeAccess);
  router.get("/:slug/session/me", petPublicSessionMiddleware, (req,res,next)=>getSessionMe(req,res,next,commercialLocalId));
  router.post("/:slug/session/logout", logoutSession);
  return router;
}
export const petSessionPublicRouter = createPetSessionPublicRouter();
