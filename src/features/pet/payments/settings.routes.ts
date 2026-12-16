import { Router } from "express";
import { authorizeRole } from "../../../middlewares/authorizeRole";
import * as settings from "./settings.controller";
import type { CommercialPolicy } from './commercial.policy';

export function createPetDepositSettingsRouter(commercial?:CommercialPolicy) {
  const router = Router();
  router.get("/payments/settings", authorizeRole("admin"), (req,res)=>settings.obtener(req,res,commercial));
  router.put("/payments/settings", authorizeRole("admin"), (req,res)=>settings.guardar(req,res,commercial));
  return router;
}

export default createPetDepositSettingsRouter();
