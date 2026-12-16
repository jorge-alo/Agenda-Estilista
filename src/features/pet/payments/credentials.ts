import type { Pool } from 'mysql2/promise';
import type { CredentialCipher } from '../../mercadopago/oauth/credentialCipher';
import type { MpOAuthProvider } from '../../mercadopago/oauth/oauth.provider';
import type { MpOAuthRuntimeConfig } from '../../mercadopago/oauth/oauth.service';
import { createFinancialOAuthStore, type HistoricalFinancialOrigin } from '../../mercadopago/oauth/oauth.store';
import { executeOAuthRefresh } from '../../mercadopago/oauth/oauth.refresh-flow';
import { MpOAuthError, validId, validMpId, type FinancialOAuthContext } from '../../mercadopago/oauth/oauth.types';
import type { OAuthRolloutEnvironment } from '../../mercadopago/oauth/oauth.rollout';

/** No secret-bearing enumerable field, JSON representation or refresh token crosses this boundary. */
export class FinancialCredential {
  #token: string;
  constructor(readonly localId: number, readonly operationId: string, readonly purpose: FinancialOAuthContext['purpose'],
    readonly applicationId: string, readonly environment: FinancialOAuthContext['environment'], readonly accountId: number,
    readonly bindingId: number, readonly sellerId: string, readonly credentialRevision: number, readonly expiresAt: string, token: string) {
    this.#token = token;
  }
  authorization(): string { return `Bearer ${this.#token}`; }
}
export type CredentialResolution = { available: true; credential: FinancialCredential }
  | { available: false; code: 'PET_MP_CREDENTIAL_UNAVAILABLE' | 'PET_INTEGRATION_UNAVAILABLE' };

/** Dormant factory: no import-time env/network effects; readiness defaults closed. */
export function createFinancialCredentialResolver(db: Pick<Pool, 'getConnection'>, cipher: CredentialCipher,
  config: MpOAuthRuntimeConfig, provider: MpOAuthProvider | ((localId: number, operationId: string) => MpOAuthProvider),
  creationReady: () => boolean = () => false,
  authorize: (localId: number, operationId: string) => Promise<boolean> = async () => true,
   rolloutEnv?: OAuthRolloutEnvironment, historicalOrigin?: HistoricalFinancialOrigin) {
  async function resolve(localId: number, operationId: string, purpose: FinancialOAuthContext['purpose'],allowRefresh=true): Promise<CredentialResolution> {
    if (purpose === 'creation' && !creationReady()) return { available: false, code: 'PET_INTEGRATION_UNAVAILABLE' };
    try {
      if (!await authorize(localId, operationId)) throw new MpOAuthError('CREDENTIAL_UNAVAILABLE');
      const store = createFinancialOAuthStore(db, cipher,
        { applicationId: config.clientId, environment: config.environment }, localId, operationId, purpose, rolloutEnv, historicalOrigin);
      let access = await store.readUsableAccess(allowRefresh?300:0);
      if (!access) {
        if(!allowRefresh)return {available:false,code:'PET_MP_CREDENTIAL_UNAVAILABLE'};
        const scopedProvider = typeof provider === 'function' ? provider(localId, operationId) : provider;
        if (!scopedProvider.refreshCredentials) throw new MpOAuthError('CREDENTIAL_UNAVAILABLE');
        await executeOAuthRefresh(store, async (dispatch, retain) => {
          // Recheck at the remote boundary, after OAuth's durable dispatch/locks, before token rotation.
          if (!await authorize(localId, operationId)) throw new MpOAuthError('CREDENTIAL_UNAVAILABLE');
          return scopedProvider.refreshCredentials!({
            clientId: config.clientId, clientSecret: config.clientSecret, environment: config.environment,
            sellerId: dispatch.sellerId, refreshToken: dispatch.refreshToken,
          }, retain);
        });
        access = await store.readUsableAccess(0);
      }
      if (!access || !validId(access.accountId) || !validId(access.bindingId) || !validMpId(access.sellerId)) {
        throw new MpOAuthError('CREDENTIAL_UNAVAILABLE');
      }
      if (purpose === 'creation' && !creationReady()) return { available: false, code: 'PET_INTEGRATION_UNAVAILABLE' };
      return { available: true, credential: new FinancialCredential(localId, operationId, purpose,
        config.clientId, config.environment, access.accountId, access.bindingId, access.sellerId,
        access.credentialRevision, access.expiresAt, access.accessToken) };
    } catch { return { available: false, code: 'PET_MP_CREDENTIAL_UNAVAILABLE' }; }
  }
  return { resolveForCreation: (localId: number, operationId: string, allowRefresh = true) => resolve(localId, operationId, 'creation',allowRefresh),
    resolveForReconciliation: (localId: number, operationId: string) => resolve(localId, operationId, 'reconciliation'),
    resolveForInspection:(localId:number,operationId:string)=>resolve(localId,operationId,'reconciliation',false) };
}
export type FinancialCredentialResolver = ReturnType<typeof createFinancialCredentialResolver>;
