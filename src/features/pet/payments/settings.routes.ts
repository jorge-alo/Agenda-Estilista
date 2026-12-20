import { Router } from "express";
import { authorizeRole } from "../../../middlewares/authorizeRole";
import * as settings from "./settings.controller";
import type { CommercialPolicy } from './commercial.policy';
import type { CommercialSettingsAccess } from './commercialAccess';

export function createPetDepositSettingsRouter(commercial?:CommercialPolicy,access?:CommercialSettingsAccess) {
  const router = Router();
  router.get("/payments/settings", authorizeRole("admin"), (req,res)=>settings.obtener(req,res,commercial,access));
  router.put("/payments/settings", authorizeRole("admin"), (req,res)=>settings.guardar(req,res,commercial,access));
  return router;
}

export default createPetDepositSettingsRouter();
