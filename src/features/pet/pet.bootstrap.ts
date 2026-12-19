import type { Express } from 'express';
import { pool } from '../../config/db';
import { credentialCipherFromEnvironment, type CredentialCipher } from '../mercadopago/oauth/credentialCipher';
import { localOAuthDatabaseConfigured, resolveMpOAuthRuntimeConfig, type MpOAuthRuntimeConfig } from '../mercadopago/oauth/oauth.config';
import { createPetAdminRouter } from './pet.routes';
import { createPetCommercialRuntime } from './payments/commercial.runtime';
import { localHistoricalRecoveryScope, PetFinancialConfigurationError } from './payments/financial.policy';
import { createPetFinancialRuntime, createPetHistoricalRecoveryRuntime } from './payments/financial.runtime';
import { createPetHoldExpirationScheduler, startPetHoldExpirationScheduler } from './payments/holds.scheduler';
import { isPetFinancialReconciliationEnabled, startPetFinancialReconciliationScheduler } from './payments/orders.reconcile.scheduler';
import { createPetOrderWebhookRouter, petOrderWebhookRuntimeFromEnvironment } from './payments/webhook.routes';
import { createPetOrderWebhookQueue } from './payments/webhook.service';
import publicBookingRouter from './publicBooking/publicBooking.routes';
import { createPetSessionPublicRouter } from './session/session.routes';
import { resolvePetRolloutLocalId } from './shared/rolloutScope';
import { solicitudesPublicRouter } from './solicitudes/solicitudes.routes';

type Environment = Readonly<Record<string,string|undefined>>;
interface LocalCommercialComposition {
  localId:number;
  config:MpOAuthRuntimeConfig;
  cipher:CredentialCipher;
  fetchImpl:typeof fetch;
  admissionEnabled?:boolean;
  executionEnabled?:boolean;
  webhookSecret?:string;
}

/** The startup path can mount local contracts, but cannot enable commercial financial I/O. */
function localCommercialFromEnvironment(env:Environment):LocalCommercialComposition|undefined {
  const id=env.PET_COMMERCIAL_LOCAL_ID;
  if (id===undefined || env.NODE_ENV==='production') return undefined;
  if (!localOAuthDatabaseConfigured(env) || !/^[1-9]\d{0,9}$/.test(id)) throw new PetFinancialConfigurationError();
  return {localId:Number(id),config:resolveMpOAuthRuntimeConfig(env),cipher:credentialCipherFromEnvironment(env),
    fetchImpl:async()=>{throw new PetFinancialConfigurationError();}};
}

/** One non-pilot tenant, independent of admission. Explicit transport/gates are only injected by tests. */
export function mountPetBackend(app:Express,env:Environment=process.env,
  commercial:LocalCommercialComposition|undefined=localCommercialFromEnvironment(env)) {
  if (commercial && (env.NODE_ENV==='production' || commercial.localId===8
    || commercial.localId===resolvePetRolloutLocalId(env) || isPetFinancialReconciliationEnabled(env)
    || (commercial.executionEnabled===true && !commercial.webhookSecret))) throw new PetFinancialConfigurationError();
  const history=commercial && localHistoricalRecoveryScope(commercial.config.clientId,commercial.config.environment,commercial.localId);
  const runtime=commercial && history && createPetCommercialRuntime({...commercial,history,rolloutLocalIds:[commercial.localId]});
  const recovery=commercial && history && createPetHistoricalRecoveryRuntime({db:pool,scope:history,
    config:commercial.config,cipher:commercial.cipher,fetchImpl:commercial.fetchImpl,executionEnabled:commercial.executionEnabled});
  const queue=createPetOrderWebhookQueue(pool,env);
  const webhook=commercial ? (recovery && commercial.webhookSecret ? {
    applicationId:recovery.scope.applicationId,environment:recovery.scope.environment,scope:recovery.scope,
    secret:commercial.webhookSecret,queue,
  } : null) : petOrderWebhookRuntimeFromEnvironment(env,queue);

  app.use('/api/pet/admin',createPetAdminRouter(runtime ? {policy:runtime.commercial.policy,executionScope:recovery?.scope} : undefined));
  app.use('/api/pet/public',solicitudesPublicRouter,createPetSessionPublicRouter(history?.recoveryLocalId),
    runtime?.publicBookingRouter ?? publicBookingRouter);
  app.use('/api/mercadopago/webhooks',createPetOrderWebhookRouter(webhook));

  const startCommercialHolds=createPetHoldExpirationScheduler();
  return {
    startWorkers(schedule?:Parameters<typeof startPetHoldExpirationScheduler>[0]) {
      const pilotHolds=startPetHoldExpirationScheduler(schedule,undefined,env);
      const commercialHolds=history && startCommercialHolds(schedule,undefined,env,history);
      let financial:ReturnType<typeof startPetFinancialReconciliationScheduler>|undefined;
      if (recovery) financial=startPetFinancialReconciliationScheduler(schedule,recovery.reconciler.runCycle);
      else if (isPetFinancialReconciliationEnabled(env)) {
        try {
          const pilot=createPetFinancialRuntime({db:pool,env});
          if (pilot) financial=startPetFinancialReconciliationScheduler(schedule,pilot.reconciler.runCycle);
        } catch {
          console.error('PET financial reconciliation unavailable',{class:'RECONCILIATION_CONFIGURATION_UNAVAILABLE'});
        }
      }
      return {stop(){pilotHolds?.stop();commercialHolds?.stop();financial?.stop();}};
    },
  };
}
