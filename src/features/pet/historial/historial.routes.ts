import { Router } from "express";
import { authorizeRole } from "../../../middlewares/authorizeRole";
import {
  getCliente,
  getClientes,
  getClienteServicios,
  getMascota,
  getMascotas,
  getMascotaServicios,
} from "./historial.controller";

const historialRouter = Router();

// authMiddleware and requirePetBusiness are applied once in pet.routes.ts.
historialRouter.get("/historial/clientes", authorizeRole("admin"), getClientes);
historialRouter.get("/historial/clientes/:clienteId", authorizeRole("admin"), getCliente);
historialRouter.get("/historial/clientes/:clienteId/servicios", authorizeRole("admin"), getClienteServicios);
historialRouter.get("/historial/mascotas", authorizeRole("admin"), getMascotas);
historialRouter.get("/historial/mascotas/:mascotaId", authorizeRole("admin"), getMascota);
historialRouter.get("/historial/mascotas/:mascotaId/servicios", authorizeRole("admin"), getMascotaServicios);

export default historialRouter;
