import { Router, type Request, type Response } from 'express';
import type { PetOrderWebhookQueue } from './webhook.service';
import { PetWebhookQueueError } from './webhook.service';
import { resolvePetWebhookSecret, verifyOrderWebhook } from './webhook.signature';
import type { MpEnvironment } from '../../mercadopago/oauth/oauth.types';
import { isHistoricalRecoveryScope, resolvePetFinancialPolicy, type FinancialOperationScope } from './financial.policy';

export interface PetOrderWebhookRuntime {
  applicationId: string;
  environment: MpEnvironment;
  secret: string | null;
  queue: PetOrderWebhookQueue;
  now?: () => number;
  scope?: FinancialOperationScope;
}
export function createPetOrderWebhookHandler(runtime: PetOrderWebhookRuntime) {
  return async (req: Request, res: Response): Promise<void> => {
    const scope=runtime.scope;
    if (!runtime.secret || (!isHistoricalRecoveryScope(scope)&&(!scope?.local||!scope.pilot))
      || scope?.applicationId!==runtime.applicationId || scope.environment!==runtime.environment) {
      res.status(503).json({ error: 'PET_WEBHOOK_VERIFICATION_UNAVAILABLE' }); return;
    }
    const verified = verifyOrderWebhook({ secret: runtime.secret, signature: req.get('x-signature'),
      requestId: req.get('x-request-id'), queryDataId: req.query['data.id'], body: req.body, nowMs: runtime.now?.() });
    if (!verified.ok) { res.status(401).json({ error: 'PET_WEBHOOK_SIGNATURE_INVALID' }); return; }
    if (verified.envelope.topic !== 'order') { res.status(200).send('OK'); return; }
    try {
      await runtime.queue.enqueue(runtime.applicationId, runtime.environment, verified.envelope.dataId,runtime.scope);
      res.status(200).send('OK');
    } catch (error) {
      if (error instanceof PetWebhookQueueError) {
        res.status(503).json({ error: 'PET_WEBHOOK_QUEUE_UNAVAILABLE' }); return;
      }
      res.status(503).json({ error: 'PET_WEBHOOK_QUEUE_UNAVAILABLE' });
    }
  };
}
export function createPetOrderWebhookRouter(runtime: PetOrderWebhookRuntime | null): Router {
  const router = Router();
  if (!runtime) router.post('/', (_req,res) => { res.status(503).json({ error: 'PET_WEBHOOK_VERIFICATION_UNAVAILABLE' }); });
  else router.post('/', createPetOrderWebhookHandler(runtime));
  return router;
}
export function petOrderWebhookRuntimeFromEnvironment(
  env: Readonly<Record<string, string | undefined>>, queue: PetOrderWebhookQueue,
): PetOrderWebhookRuntime | null {
  const applicationId = env.MP_DEPOSITS_CLIENT_ID, environment = env.MP_DEPOSITS_ENVIRONMENT;
  if (!applicationId || !/^[1-9][0-9]{0,31}$/.test(applicationId)
    || (environment !== 'test' && environment !== 'production')) return null;
  try {
    const policy=resolvePetFinancialPolicy(env);
    if(policy.profile!=='production_pilot'||!policy.executionEnabled||!policy.scope.local||!policy.scope.pilot)return null;
    return {applicationId,environment,secret:resolvePetWebhookSecret(env),queue,scope:policy.scope};
  } catch {return null;}
}
