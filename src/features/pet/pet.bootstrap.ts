import type { Express } from 'express';
import { pool } from '../../config/db';
import { credentialCipherFromEnvironment, type CredentialCipher } from '../mercadopago/oauth/credentialCipher';
import { localOAuthDatabaseConfigured, resolveMpOAuthRuntimeConfig, type MpOAuthRuntimeConfig } from '../mercadopago/oauth/oauth.config';
import { createMpOAuthRouter, createPausedMpOAuthRouter } from '../mercadopago/oauth/oauth.routes';
import { createSharedCommercialOAuthController } from '../mercadopago/oauth/oauth.controller';
import type { AuthRequest } from '../../middlewares/auth.middleware';
import { oauthMetadataScope } from '../mercadopago/oauth/oauth.metadata';
import type { CommercialOAuthScope } from '../mercadopago/oauth/oauth.rollout';
import { createPetAdminRouter } from './pet.routes';
import { createPetCommercialRuntime } from './payments/commercial.runtime';
import { resolveSupervisedCommercial } from './payments/commercial.configuration';
import { localHistoricalRecoveryScope, PetFinancialConfigurationError } from './payments/financial.policy';
import { createPetFinancialRuntime, createPetHistoricalRecoveryRuntime } from './payments/financial.runtime';
import { startPetHoldExpirationScheduler } from './payments/holds.scheduler';
import { runPetHoldExpirationCycle } from './payments/holds';
import { isPetFinancialReconciliationEnabled, startPetFinancialReconciliationScheduler } from './payments/orders.reconcile.scheduler';
import type { ReconcileCycleResult } from './payments/orders.reconcile';
import { createPetOrderWebhookRouter, petOrderWebhookRuntimeFromEnvironment } from './payments/webhook.routes';
import { createPetOrderWebhookQueue } from './payments/webhook.service';
import publicBookingRouter from './publicBooking/publicBooking.routes';
import { createPetSessionPublicRouter } from './session/session.routes';
import { resolvePetRolloutLocalId } from './shared/rolloutScope';
import { solicitudesPublicRouter } from './solicitudes/solicitudes.routes';
import { createPetCommercialAvailability } from './shared/commercialAvailability';
import { readCommercialAccess } from './payments/commercialAccess';

type Environment = Readonly<Record<string,string|undefined>>;
interface LocalCommercialComposition {
  localId:number;
  config:MpOAuthRuntimeConfig;
  cipher:CredentialCipher;
  fetchImpl:typeof fetch;
  admissionEnabled?:boolean;
  executionEnabled?:boolean;
  webhookSecret?:string;
  oauthScope?:CommercialOAuthScope;
}

/** The startup path can mount local contracts, but cannot enable commercial financial I/O. */
function localCommercialFromEnvironment(env:Environment):LocalCommercialComposition|undefined {
  const id=env.PET_COMMERCIAL_LOCAL_ID;
  if (id===undefined || env.NODE_ENV==='production') return undefined;
  if (!localOAuthDatabaseConfigured(env) || !/^[1-9]\d{0,9}$/.test(id)) throw new PetFinancialConfigurationError();
  return {localId:Number(id),config:resolveMpOAuthRuntimeConfig(env),cipher:credentialCipherFromEnvironment(env),
    fetchImpl:async()=>{throw new PetFinancialConfigurationError();}};
}

function configuredCommercial(env:Environment):LocalCommercialComposition|undefined {
  const supervised=resolveSupervisedCommercial(env);
  return supervised ? {...supervised,fetchImpl:fetch} : localCommercialFromEnvironment(env);
}

/** A configured production namespace is separate from the historical pilot. */
export function mountPetBackend(app:Express,env:Environment=process.env,
  commercial:LocalCommercialComposition|undefined=configuredCommercial(env), simulatedOAuthFetch?:typeof fetch) {
  if (commercial && ((env.NODE_ENV==='production' && !commercial.oauthScope) || commercial.localId===8
    || commercial.localId===resolvePetRolloutLocalId(env) || (!commercial.oauthScope && isPetFinancialReconciliationEnabled(env))
    || (commercial.oauthScope && (commercial.oauthScope.localId!==commercial.localId
       || commercial.oauthScope.applicationId!==commercial.config.clientId || commercial.oauthScope.environment!==commercial.config.environment))
    || (commercial.executionEnabled===true && !commercial.webhookSecret))) throw new PetFinancialConfigurationError();
  const history=commercial && localHistoricalRecoveryScope(commercial.config.clientId,commercial.config.environment,commercial.localId);
  const runtime=commercial && history && createPetCommercialRuntime({...commercial,history,rolloutLocalIds:[commercial.localId]});
  const recovery=commercial && history && createPetHistoricalRecoveryRuntime({db:pool,scope:history,
    config:commercial.config,cipher:commercial.cipher,fetchImpl:commercial.fetchImpl,executionEnabled:commercial.executionEnabled,
    oauthScope:commercial.oauthScope});
  const queue=createPetOrderWebhookQueue(pool,env);
  const webhook=recovery && commercial?.webhookSecret ? {
    applicationId:recovery.scope.applicationId,environment:recovery.scope.environment,scope:recovery.scope,
    secret:commercial.webhookSecret,queue,
  } : null;

  const availability=createPetCommercialAvailability(env.PET_COMMERCIAL_EXCLUDED_LOCAL_IDS);
  app.use('/api/pet/admin',createPetAdminRouter(runtime ? {policy:runtime.commercial.policy,executionScope:recovery?.scope} : undefined,
    {availability,metadataScope:oauthMetadataScope(env)}));
  app.use('/api/pet/public',solicitudesPublicRouter,createPetSessionPublicRouter(history?.recoveryLocalId),
    runtime?.publicBookingRouter ?? publicBookingRouter);
  if (commercial?.oauthScope) {
    app.use('/api/mercadopago/webhooks/pet-commercial',createPetOrderWebhookRouter(webhook));
  }
  app.use('/api/mercadopago/webhooks',createPetOrderWebhookRouter(commercial && !commercial.oauthScope
    ? webhook : petOrderWebhookRuntimeFromEnvironment(env,queue)));
  const allows=(localId:number|undefined)=>readCommercialAccess(pool,localId,availability);
  const oauth=(()=>{
    if(env.PET_COMMERCIAL_OAUTH_ENABLED!=='true'||(env.NODE_ENV!=='production'&&!simulatedOAuthFetch))return null;
    try {
      const config=resolveMpOAuthRuntimeConfig(env);
      return createSharedCommercialOAuthController(config,credentialCipherFromEnvironment(env),availability,simulatedOAuthFetch??fetch);
    }catch { return null; }
  })();
  app.use('/api/mercadopago/oauth',oauth ? createMpOAuthRouter(oauth,async (req:AuthRequest,res,next)=>{
    try {
      if(await allows(req.user?.localId)){next();return;}
      res.status(403).json({error:'PET_COMMERCIAL_UNAVAILABLE'});
    }catch {res.status(503).json({error:'PET_OAUTH_UNAVAILABLE'});}
  }):createPausedMpOAuthRouter(allows));

  return {
    startWorkers(schedule?:Parameters<typeof startPetHoldExpirationScheduler>[0]) {
      let holdCursor=0;
      const holds=history && resolvePetRolloutLocalId(env)!==null
        ? startPetHoldExpirationScheduler(schedule,async cursor=>{
          const [pilot,commercial]=await Promise.allSettled([runPetHoldExpirationCycle(cursor,undefined,env),
            runPetHoldExpirationCycle(holdCursor,undefined,env,history)]);
          if(commercial.status==='fulfilled')holdCursor=commercial.value.nextLocalId;
          else console.error('PET commercial hold expiration cycle failed',{class:'EXPIRATION_FAILURE'});
          if(pilot.status==='rejected')throw new PetFinancialConfigurationError();
          return pilot.value;
        },env) : startPetHoldExpirationScheduler(schedule,undefined,env,history);
      let financial:ReturnType<typeof startPetFinancialReconciliationScheduler>|undefined;
      let runPilot:((cursor:number)=>Promise<ReconcileCycleResult>)|undefined;
      if (isPetFinancialReconciliationEnabled(env)) {
        try {
          const pilot=createPetFinancialRuntime({db:pool,env});
          runPilot=pilot?.reconciler.runCycle;
        } catch {
          console.error('PET financial reconciliation unavailable',{class:'RECONCILIATION_CONFIGURATION_UNAVAILABLE'});
        }
      }
      if (recovery && runPilot) {
        const pilotCycle=runPilot;
        let commercialCursor=0;
        financial=startPetFinancialReconciliationScheduler(schedule,async cursor=>{
          const [pilot,commercial]=await Promise.allSettled([pilotCycle(cursor),recovery.reconciler.runCycle(commercialCursor)]);
          if(commercial.status==='fulfilled')commercialCursor=commercial.value.nextLocalId;
          else console.error('PET commercial reconciliation cycle failed',{class:'RECONCILIATION_FAILURE'});
          if(pilot.status==='rejected')throw new PetFinancialConfigurationError();
          return pilot.value;
        });
      } else if (recovery) financial=startPetFinancialReconciliationScheduler(schedule,recovery.reconciler.runCycle);
      else if (runPilot) financial=startPetFinancialReconciliationScheduler(schedule,runPilot);
      return {stop(){holds?.stop();financial?.stop();}};
    },
  };
}
