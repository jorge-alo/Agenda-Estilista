import type { Response } from "express";
import type { AuthRequest } from "../../../middlewares/auth.middleware";
import {
  HistorialPetError,
  validarId,
  validarQueryListado,
} from "./historial.types";
import {
  listarClientes,
  listarHistorialCliente,
  listarHistorialMascota,
  listarMascotas,
  obtenerCliente,
  obtenerMascota,
} from "./historial.service";

function requireLocalId(req: AuthRequest): number {
  const localId: unknown = req.user?.localId;
  if (typeof localId !== "number" || !Number.isInteger(localId) || localId < 1 || localId > 2147483647) {
    throw new HistorialPetError(401, "PET_HISTORIAL_UNAUTHORIZED", "No autorizado");
  }
  return localId;
}

function responderError(res: Response, error: unknown, fallback: string): Response {
  if (error instanceof HistorialPetError) {
    return res.status(error.status).json({
      error: error.status >= 500 ? fallback : error.message,
      code: error.code,
    });
  }
  return res.status(500).json({ error: fallback });
}

export async function getClientes(req: AuthRequest, res: Response): Promise<Response> {
  try {
    const localId = requireLocalId(req);
    const query = validarQueryListado(req.query);
    return res.json(await listarClientes(localId, query));
  } catch (error: unknown) {
    return responderError(res, error, "Error listando clientes PET");
  }
}

export async function getCliente(req: AuthRequest, res: Response): Promise<Response> {
  try {
    const localId = requireLocalId(req);
    const clienteId = validarId(req.params.clienteId);
    return res.json(await obtenerCliente(localId, clienteId));
  } catch (error: unknown) {
    return responderError(res, error, "Error obteniendo cliente PET");
  }
}

export async function getClienteServicios(req: AuthRequest, res: Response): Promise<Response> {
  try {
    const localId = requireLocalId(req);
    const clienteId = validarId(req.params.clienteId);
    const query = validarQueryListado(req.query);
    return res.json(await listarHistorialCliente(localId, clienteId, query));
  } catch (error: unknown) {
    return responderError(res, error, "Error listando servicios del cliente PET");
  }
}

export async function getMascotas(req: AuthRequest, res: Response): Promise<Response> {
  try {
    const localId = requireLocalId(req);
    const query = validarQueryListado(req.query);
    return res.json(await listarMascotas(localId, query));
  } catch (error: unknown) {
    return responderError(res, error, "Error listando mascotas PET");
  }
}

export async function getMascota(req: AuthRequest, res: Response): Promise<Response> {
  try {
    const localId = requireLocalId(req);
    const mascotaId = validarId(req.params.mascotaId);
    return res.json(await obtenerMascota(localId, mascotaId));
  } catch (error: unknown) {
    return responderError(res, error, "Error obteniendo mascota PET");
  }
}

export async function getMascotaServicios(req: AuthRequest, res: Response): Promise<Response> {
  try {
    const localId = requireLocalId(req);
    const mascotaId = validarId(req.params.mascotaId);
    const query = validarQueryListado(req.query);
    return res.json(await listarHistorialMascota(localId, mascotaId, query));
  } catch (error: unknown) {
    return responderError(res, error, "Error listando servicios de la mascota PET");
  }
}
