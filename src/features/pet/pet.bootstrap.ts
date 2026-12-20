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
import { historicalRecoveryScope, localHistoricalRecoveryScope, PetFinancialConfigurationError, sharedOrderRecoveryScope } from './payments/financial.policy';
import { createPetHistoricalRecoveryRuntime } from './payments/financial.runtime';
import { createCommercialPolicy } from './payments/commercial.policy';
import { startPetHoldExpirationScheduler } from './payments/holds.scheduler';
import { runPetHoldExpirationCycle } from './payments/holds';
import { isPetFinancialReconciliationEnabled, startPetFinancialReconciliationScheduler } from './payments/orders.reconcile.scheduler';
import { createPetOrderWebhookRouter, petOrderWebhookRuntimeFromEnvironment } from './payments/webhook.routes';
import { createPetOrderWebhookQueue } from './payments/webhook.service';
import publicBookingRouter from './publicBooking/publicBooking.routes';
import { createPetSessionPublicRouter } from './session/session.routes';
import { resolvePetRolloutLocalId } from './shared/rolloutScope';
import { solicitudesPublicRouter } from './solicitudes/solicitudes.routes';
import { createPetCommercialAvailability } from './shared/commercialAvailability';
import { readCommercialAccess } from './payments/commercialAccess';
import { createCommercialPublicBookingRouter } from './publicBooking/publicBooking.routes';
import { resolvePetWebhookSecret } from './payments/webhook.signature';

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

type SimulatedFinancial = Pick<LocalCommercialComposition,'cipher'|'fetchImpl'>;

/** Default composition: one app, a shared signed ingress, and one recovery scheduler. */
export function mountPetBackend(app:Express,env:Environment=process.env,
  commercial:LocalCommercialComposition|undefined=localCommercialFromEnvironment(env), simulatedOAuthFetch?:typeof fetch,
  simulatedFinancial?:SimulatedFinancial) {
  const availability=createPetCommercialAvailability(env.PET_COMMERCIAL_EXCLUDED_LOCAL_IDS);
  const metadata=oauthMetadataScope(env);
  const sharedHistory=metadata && historicalRecoveryScope(metadata.applicationId,metadata.environment);
  const financial=(()=>{
    if(commercial || (simulatedFinancial ? !localOAuthDatabaseConfigured(env) : env.NODE_ENV!=='production'))return null;
    try {
      const config=resolveMpOAuthRuntimeConfig(env);
      if(config.localSandbox||!config.frontendUrl.startsWith('https:')||(env.NODE_ENV==='production'&&config.environment!=='production'))return null;
      return {config,cipher:simulatedFinancial?.cipher??credentialCipherFromEnvironment(env),fetchImpl:simulatedFinancial?.fetchImpl??fetch};
    }catch{return null;}
  })();
  const sharedSecret=resolvePetWebhookSecret(env);
  const sharedGates={historical:!!financial&&isPetFinancialReconciliationEnabled(env),
    commercial:!!financial&&!!sharedSecret&&env.PET_COMMERCIAL_EXECUTION_ENABLED==='true'};
  const sharedScope=sharedHistory && sharedOrderRecoveryScope(sharedHistory,sharedGates);
  if (commercial && (env.NODE_ENV==='production' || commercial.localId===8
    || commercial.localId===resolvePetRolloutLocalId(env) || (!commercial.oauthScope && isPetFinancialReconciliationEnabled(env))
    || (commercial.oauthScope && (commercial.oauthScope.localId!==commercial.localId
       || commercial.oauthScope.applicationId!==commercial.config.clientId || commercial.oauthScope.environment!==commercial.config.environment))
    || (commercial.executionEnabled===true && !commercial.webhookSecret))) throw new PetFinancialConfigurationError();
  const localHistory=commercial && localHistoricalRecoveryScope(commercial.config.clientId,commercial.config.environment,commercial.localId);
  const history=localHistory??sharedScope??undefined;
  const runtime=commercial && localHistory ? createPetCommercialRuntime({...commercial,history:localHistory,rolloutLocalIds:[commercial.localId]})
    : financial && history ? createPetCommercialRuntime({...financial,history,availability,
      admissionEnabled:env.PET_COMMERCIAL_ADMISSION_ENABLED==='true',executionEnabled:sharedGates.commercial}) : null;
  const recovery=commercial && localHistory ? createPetHistoricalRecoveryRuntime({db:pool,scope:localHistory,
    config:commercial.config,cipher:commercial.cipher,fetchImpl:commercial.fetchImpl,executionEnabled:commercial.executionEnabled,
    oauthScope:commercial.oauthScope}) : financial && sharedScope ? createPetHistoricalRecoveryRuntime({db:pool,scope:sharedScope,
      ...financial,executionEnabled:sharedGates.historical||sharedGates.commercial}) : null;
  const queue=createPetOrderWebhookQueue(pool,env);
  const webhook=recovery && commercial?.webhookSecret ? {
    applicationId:recovery.scope.applicationId,environment:recovery.scope.environment,scope:recovery.scope,
    secret:commercial.webhookSecret,queue,
  } : null;

  const standaloneSandbox=env.PET_FINANCIAL_PROFILE==='local_test'&&env.MP_DEPOSITS_LOCAL_SANDBOX==='true'&&localOAuthDatabaseConfigured(env);
  const closedBooking={policy:createCommercialPolicy({history,availability}),dispatchNew:async()=>({status:'disabled'})};
  app.use('/api/pet/admin',createPetAdminRouter(history ? {policy:runtime?.commercial.policy??closedBooking.policy,
    executionScope:recovery?.scope,presentationOnly:!runtime} : undefined,{availability,metadataScope:metadata}));
  app.use('/api/pet/public',solicitudesPublicRouter,createPetSessionPublicRouter(history?.recoveryLocalId),
    runtime?.publicBookingRouter ?? (standaloneSandbox ? publicBookingRouter : createCommercialPublicBookingRouter(closedBooking)));
  if (commercial?.oauthScope) {
    app.use('/api/mercadopago/webhooks/pet-commercial',createPetOrderWebhookRouter(webhook));
  }
  const sharedWebhook=recovery && sharedSecret ? {applicationId:recovery.scope.applicationId,environment:recovery.scope.environment,
    scope:recovery.scope,secret:sharedSecret,queue} : null;
  app.use('/api/mercadopago/webhooks',createPetOrderWebhookRouter(commercial
    ? (commercial.oauthScope ? petOrderWebhookRuntimeFromEnvironment(env,queue) : webhook) : sharedWebhook));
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
      const holds=localHistory && resolvePetRolloutLocalId(env)!==null
        ? startPetHoldExpirationScheduler(schedule,async cursor=>{
          const [pilot,commercial]=await Promise.allSettled([runPetHoldExpirationCycle(cursor,undefined,env),
             runPetHoldExpirationCycle(holdCursor,undefined,env,localHistory)]);
          if(commercial.status==='fulfilled')holdCursor=commercial.value.nextLocalId;
          else console.error('PET commercial hold expiration cycle failed',{class:'EXPIRATION_FAILURE'});
          if(pilot.status==='rejected')throw new PetFinancialConfigurationError();
          return pilot.value;
        },env) : startPetHoldExpirationScheduler(schedule,undefined,env,history);
      const financial=recovery && startPetFinancialReconciliationScheduler(schedule,recovery.reconciler.runCycle);
      return {stop(){holds?.stop();financial?.stop();}};
    },
  };
}
