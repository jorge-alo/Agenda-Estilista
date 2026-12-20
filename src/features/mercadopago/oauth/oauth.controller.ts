import type { Request, Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { pool } from '../../../config/db';
import { createMpOAuthRuntime, createMpOAuthService, MpOAuthConfigurationError, type MpOAuthRuntimeConfig } from './oauth.service';
import { MpOAuthError, OAuthUnlinkObligationsError, validId, type OAuthContext } from './oauth.types';
import { isPetRolloutLocal, readPetRolloutLocal } from '../../pet/shared/rolloutScope';
import { createMpOAuthStore, createSharedCommercialOAuthStore, stateHash } from './oauth.store';
import { createMpOAuthProvider } from './oauth.provider';
import type { CredentialCipher } from './credentialCipher';
import type { CommercialOAuthScope, SharedCommercialOAuthScope } from './oauth.rollout';

interface JwtContextRequest extends Request { user?: unknown; }
type OAuthService = ReturnType<typeof createMpOAuthRuntime>['service'];

function contextFromRequest(req: JwtContextRequest): OAuthContext | null {
  const user = req.user;
  if (!user || typeof user !== 'object' || !('userId' in user) || !('localId' in user)
    || !('rol' in user) || user.rol !== 'admin' || !validId(user.userId) || !validId(user.localId)) return null;
  return { userId: user.userId, localId: user.localId, applicationId: '', environment: 'test' };
}

function serviceContext(base: OAuthContext, serviceConfig: { applicationId: string; environment: 'test' | 'production' }): OAuthContext {
  return { ...base, applicationId: serviceConfig.applicationId, environment: serviceConfig.environment };
}

function safeError(error: MpOAuthError): { status: number; message: string } {
  switch (error.code) {
    case 'INVALID_INPUT': return { status: 400, message: 'La solicitud de vinculación no es válida.' };
    case 'NOT_AUTHORIZED': return { status: 403, message: 'No tenés permiso para administrar esta vinculación.' };
    case 'PET_COMMERCIAL_UNAVAILABLE': return { status: 403, message: 'PET_COMMERCIAL_UNAVAILABLE' };
    case 'NOT_FOUND': return { status: 404, message: 'No se encontró la vinculación solicitada.' };
    case 'LEGACY_REQUIRES_REVIEW': return { status: 409, message: 'La configuración manual de Mercado Pago requiere revisión antes de vincular OAuth.' };
    case 'SELLER_CHANGE_UNAVAILABLE': return { status: 409, message: 'No se puede vincular otra cuenta hasta revisar las operaciones existentes.' };
    case 'REVISION_CONFLICT': return { status: 409, message: 'La autorización cambió durante la confirmación. Volvé a iniciar la vinculación.' };
    case 'ATTEMPT_UNAVAILABLE': return { status: 410, message: 'La autorización venció o ya fue utilizada. Volvé a iniciarla.' };
    case 'CREDENTIAL_UNAVAILABLE': return { status: 503, message: 'No se pudieron proteger o recuperar las credenciales de Mercado Pago.' };
    case 'PERSISTENCE_UNAVAILABLE': return { status: 500, message: 'No se pudo completar la vinculación de Mercado Pago.' };
    case 'AUTHORIZATION_BUSY': return { status: 409, message: 'Hay una autorización de Mercado Pago en curso. Esperá a que finalice.' };
    case 'EXCHANGE_REVIEW_REQUIRED': return { status: 503, message: 'Un canje de Mercado Pago requiere revisión antes de iniciar otra autorización.' };
    case 'RECONNECT_REQUIRED': return { status: 409, message: 'La cuenta requiere una nueva autorización de Mercado Pago.' };
    case 'UNLINK_DEPOSITS_ENABLED': return { status: 409, message: 'Desactivá las señas antes de desvincular Mercado Pago.' };
    case 'UNLINK_OBLIGATIONS_PENDING': return { status: 409, message: 'Hay cobros de señas que requieren resolución antes de desvincular Mercado Pago.' };
  }
}

function runtimeService(): OAuthService {
  return createMpOAuthRuntime(pool, process.env).service;
}

function parseAttemptId(value: unknown): number | null {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,9}$/.test(value)) return null;
  const parsed = Number(value);
  return validId(parsed) ? parsed : null;
}

function queryString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function publicBinding(binding: NonNullable<Awaited<ReturnType<OAuthService['status']>>['binding']>) {
  return { sellerId: binding.sellerId, environment: binding.environment,
    connectedAt: binding.connectedAt, expiresAt: binding.expiresAt };
}

export function createMpOAuthController(service: OAuthService) {
  return {
    start: async (req: JwtContextRequest, res: Response) => {
      const base = contextFromRequest(req);
      if (!base) return res.status(403).json({ error: 'No autorizado' });
      try {
        const result = await service.start(serviceContext(base, service.context));
        return res.status(200).json(result);
      } catch (error: unknown) {
        return sendFailure(res, error);
      }
    },

    status: async (req: JwtContextRequest, res: Response) => {
      const base = contextFromRequest(req);
      if (!base) return res.status(403).json({ error: 'No autorizado' });
      const requested = req.query.attempt_id;
      const attemptId = requested === undefined ? undefined : parseAttemptId(requested);
      if (requested !== undefined && attemptId === null) return res.status(400).json({ error: 'Solicitud inválida' });
      try {
        const result = await service.status(serviceContext(base, service.context), attemptId ?? undefined);
        return res.set('Cache-Control', 'no-store').status(200).json({
          binding: result.binding ? publicBinding(result.binding) : null,
          pendingConfirmation: result.pendingConfirmation,
          authorizationInProgress: result.authorizationInProgress,
          credentialStatus: result.credentialStatus,
          legacyTokenConfigured: result.legacyTokenConfigured,
          ...(result.commercialAction ? {commercialAction:result.commercialAction} : {}),
        });
      } catch (error: unknown) {
        return sendFailure(res, error);
      }
    },

    confirm: async (req: JwtContextRequest, res: Response) => {
      const base = contextFromRequest(req);
      if (!base) return res.status(403).json({ error: 'No autorizado' });
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)
        || Object.keys(req.body).some(key => key !== 'attemptId')) {
        return res.status(400).json({ error: 'Solicitud inválida' });
      }
      const attemptId = req.body.attemptId;
      if (!validId(attemptId)) return res.status(400).json({ error: 'Solicitud inválida' });
      try {
        const result = await service.confirm(serviceContext(base, service.context), attemptId);
        if (result.status === 'blocked') {
          const error = new MpOAuthError(result.code as ConstructorParameters<typeof MpOAuthError>[0]);
          return sendFailure(res, error);
        }
        return res.set('Cache-Control', 'no-store').status(200).json({ binding: publicBinding(result.binding) });
      } catch (error: unknown) {
        return sendFailure(res, error);
      }
    },

    disconnect: async (req: JwtContextRequest, res: Response) => {
      res.set('Cache-Control', 'no-store');
      const base = contextFromRequest(req);
      if (!base) return res.status(403).json({ error: 'No autorizado' });
      if (req.body !== undefined && (req.body === null || typeof req.body !== 'object'
        || Array.isArray(req.body) || Object.keys(req.body).length !== 0)) {
        return res.status(400).json({ error: 'Solicitud inválida' });
      }
      try {
        const binding = await service.disconnect(serviceContext(base, service.context));
        if (!binding) return res.status(404).json({ error: 'No hay una cuenta vinculada a este local.' });
        return res.set('Cache-Control', 'no-store').status(200).json({ disconnected: true });
      } catch (error: unknown) {
        return sendFailure(res, error);
      }
    },

    refresh: async (req: JwtContextRequest, res: Response) => {
      const base = contextFromRequest(req);
      if (!base) return res.status(403).json({ error: 'No autorizado' });
      if (req.body !== undefined && (req.body === null || typeof req.body !== 'object'
        || Array.isArray(req.body) || Object.keys(req.body).length !== 0)) {
        return res.status(400).json({ error: 'Solicitud inválida' });
      }
      try {
        const result = await service.refresh(serviceContext(base, service.context));
        return res.set('Cache-Control', 'no-store').status(200).json(result);
      } catch (error: unknown) { return sendFailure(res, error); }
    },

    callback: async (req: Request, res: Response) => {
      // Provider query data is never reflected or logged. Duplicate/array parameters fail closed.
      res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer');
      const code = queryString(req.query.code);
      const state = queryString(req.query.state);
      const providerError = queryString(req.query.error);
      if ((req.query.code !== undefined && code === undefined)
        || (req.query.state !== undefined && state === undefined)
        || (req.query.error !== undefined && providerError === undefined)
        || (providerError !== undefined && code !== undefined)) {
        return res.status(400).json({ error: 'No se pudo validar la respuesta de Mercado Pago.' });
      }
      try {
        const result = await service.callback({ code, state, providerError });
        return res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer')
          .redirect(303, result.redirectUrl);
      } catch (error: unknown) {
        // Configuration failures are not echoed to the provider browser or server logs.
        if (error instanceof MpOAuthConfigurationError) {
          return res.status(503).json({ error: 'No se pudo procesar la respuesta de Mercado Pago.' });
        }
        return res.status(500).json({ error: 'No se pudo procesar la respuesta de Mercado Pago.' });
      }
    },
  };
}

export function createSharedCommercialOAuthController(config: MpOAuthRuntimeConfig, cipher: CredentialCipher,
  availability: SharedCommercialOAuthScope['availability'], fetchImpl: typeof fetch) {
  const store = createSharedCommercialOAuthStore(pool,cipher,{applicationId:config.clientId,environment:config.environment,availability});
  return createMpOAuthController(createMpOAuthService(config,store,
    createMpOAuthProvider(fetchImpl,5000,{redirectUri:config.redirectUri,sandboxOnly:config.localSandbox})));
}

function sendFailure(res: Response, error: unknown) {
  if (error instanceof MpOAuthConfigurationError) {
    return res.status(503).json({ error: 'La vinculación de Mercado Pago no está disponible.' });
  }
  if (error instanceof MpOAuthError) {
    const mapped = safeError(error);
    if (error instanceof OAuthUnlinkObligationsError) return res.status(mapped.status).json({
      error:mapped.message, code:error.code, obligations:error.obligations, hasMore:error.hasMore,
    });
    if (error.code==='UNLINK_DEPOSITS_ENABLED') return res.status(mapped.status).json({error:mapped.message,code:error.code});
    return res.status(mapped.status).json({ error: mapped.message });
  }
  return res.status(500).json({ error: 'No se pudo completar la vinculación de Mercado Pago.' });
}

export function createRuntimeMpOAuthController(env:Readonly<Record<string,string|undefined>>=process.env, commercial?:{
  scope:CommercialOAuthScope; config:MpOAuthRuntimeConfig; cipher:CredentialCipher; fetchImpl:typeof fetch;
}) {
  let controller: ReturnType<typeof createMpOAuthController> | undefined;
  const scoped = commercial && createMpOAuthController(createMpOAuthService(commercial.config,
    createMpOAuthStore(pool,commercial.cipher,undefined,commercial.scope),
    createMpOAuthProvider(commercial.fetchImpl,5000,{redirectUri:commercial.config.redirectUri})));
  const getController = () => {
    controller ??= createMpOAuthController(env===process.env ? runtimeService() : createMpOAuthRuntime(pool,env).service);
    return controller;
  };
  const forward = (name: keyof ReturnType<typeof createMpOAuthController>) => async (req: Request, res: Response) => {
    res.set('Cache-Control','no-store');
    try {
      if(name==='callback' && commercial && scoped){
        res.set('Referrer-Policy','no-referrer');
        let hash:Buffer|undefined;
        if(typeof req.query.state==='string')try{hash=stateHash(req.query.state);}catch{/* existing controller handles malformed state */}
        if(hash){
          const {localId,applicationId,environment}=commercial.scope;
          const [rows]=await pool.query<RowDataPacket[]>(`SELECT id FROM mp_oauth_attempts
            WHERE local_id=? AND application_id=? AND environment=? AND state_hash=?`,[localId,applicationId,environment,hash]);
          if(rows.length===1)return await scoped.callback(req,res);
        }
      }else if(name!=='callback'){
        const ctx=contextFromRequest(req as JwtContextRequest);
        if(ctx && commercial && scoped && ctx.localId===commercial.scope.localId){
          if(name==='disconnect')throw new MpOAuthError('NOT_AUTHORIZED');
          return await scoped[name](req as JwtContextRequest,res);
        }
        if(!ctx||!isPetRolloutLocal(await readPetRolloutLocal(pool,ctx.localId,env),env))throw new MpOAuthError('NOT_AUTHORIZED');
      }
      return await getController()[name](req as JwtContextRequest, res);
    }
    catch (error: unknown) { return sendFailure(res, error); }
  };
  return { start: forward('start'), status: forward('status'), confirm: forward('confirm'),
    disconnect: forward('disconnect'), refresh: forward('refresh'), callback: forward('callback') };
}
