import { credentialCipherFromEnvironment } from '../../mercadopago/oauth/credentialCipher';
import { resolveMpOAuthRuntimeConfig } from '../../mercadopago/oauth/oauth.config';
import type { CommercialOAuthScope } from '../../mercadopago/oauth/oauth.rollout';
import { validId, validMpId } from '../../mercadopago/oauth/oauth.types';
import { resolvePetRolloutLocalId } from '../shared/rolloutScope';
import { PetFinancialConfigurationError } from './financial.policy';
import { resolvePetWebhookSecret } from './webhook.signature';

export function resolveSupervisedCommercial(env:Readonly<Record<string,string|undefined>>) {
  if (env.PET_COMMERCIAL_SUPERVISED_ENABLED===undefined || env.PET_COMMERCIAL_SUPERVISED_ENABLED==='false') return undefined;
  if (env.NODE_ENV!=='production' || env.PET_COMMERCIAL_SUPERVISED_ENABLED!=='true'
    || env.PET_COMMERCIAL_LOCAL_ID!==undefined || env.MP_DEPOSITS_LOCAL_SANDBOX==='true') throw new PetFinancialConfigurationError();
  const localId=Number(env.PET_COMMERCIAL_SUPERVISED_LOCAL_ID),slug=env.PET_COMMERCIAL_SUPERVISED_SLUG;
  const sellerId=env.PET_COMMERCIAL_SUPERVISED_SELLER_ID;
  const pilot=resolvePetRolloutLocalId(env), applicationId=env.PET_COMMERCIAL_MP_CLIENT_ID;
  if (!validId(localId) || String(localId)!==env.PET_COMMERCIAL_SUPERVISED_LOCAL_ID || localId===8 || pilot===localId
    || !slug || !/^[a-z0-9-]{1,128}$/.test(slug) || slug==='pelu2' || !validMpId(sellerId) || !validMpId(applicationId)
    || (env.PET_FINANCIAL_PILOT_LOCAL_ID!==undefined && pilot===null)
    || (pilot!==null && (!validMpId(env.MP_DEPOSITS_CLIENT_ID) || !['production','test'].includes(env.MP_DEPOSITS_ENVIRONMENT??'')
      || (env.MP_DEPOSITS_CLIENT_ID===applicationId && env.MP_DEPOSITS_ENVIRONMENT==='production')))) throw new PetFinancialConfigurationError();
  const flag=(value:string|undefined)=>{
    if(value!==undefined && value!=='true' && value!=='false')throw new PetFinancialConfigurationError();
    return value==='true';
  };
  const admissionEnabled=flag(env.PET_COMMERCIAL_ADMISSION_ENABLED),executionEnabled=flag(env.PET_COMMERCIAL_EXECUTION_ENABLED);
  const webhookSecret=resolvePetWebhookSecret({MP_DEPOSITS_WEBHOOK_SECRET:env.PET_COMMERCIAL_MP_WEBHOOK_SECRET});
  if ((admissionEnabled && !executionEnabled) || (executionEnabled && !webhookSecret)
    || (webhookSecret && pilot!==null && webhookSecret===resolvePetWebhookSecret(env))) throw new PetFinancialConfigurationError();
  const config=resolveMpOAuthRuntimeConfig({NODE_ENV:'production',FRONTEND_URL:env.FRONTEND_URL,
    MP_DEPOSITS_CLIENT_ID:applicationId,MP_DEPOSITS_CLIENT_SECRET:env.PET_COMMERCIAL_MP_CLIENT_SECRET,MP_DEPOSITS_ENVIRONMENT:'production'});
  const cipher=credentialCipherFromEnvironment(env);
  const oauthScope:CommercialOAuthScope=Object.freeze({localId,slug,sellerId,applicationId,environment:config.environment});
  return {localId,oauthScope,config,cipher,executionEnabled,admissionEnabled,webhookSecret:webhookSecret??undefined};
}
