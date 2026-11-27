import type { Pool } from 'mysql2/promise';
import type { CredentialCipher } from '../../mercadopago/oauth/credentialCipher';
import type { MpOAuthProvider } from '../../mercadopago/oauth/oauth.provider';
import type { MpOAuthRuntimeConfig } from '../../mercadopago/oauth/oauth.service';
import { createFinancialOAuthStore } from '../../mercadopago/oauth/oauth.store';
import { executeOAuthRefresh } from '../../mercadopago/oauth/oauth.refresh-flow';
import { MpOAuthError, validId, validMpId, type FinancialOAuthContext } from '../../mercadopago/oauth/oauth.types';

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
  config: MpOAuthRuntimeConfig, provider: MpOAuthProvider, creationReady: () => boolean = () => false) {
  async function resolve(localId: number, operationId: string, purpose: FinancialOAuthContext['purpose']): Promise<CredentialResolution> {
    if (purpose === 'creation' && !creationReady()) return { available: false, code: 'PET_INTEGRATION_UNAVAILABLE' };
    try {
      const store = createFinancialOAuthStore(db, cipher,
        { applicationId: config.clientId, environment: config.environment }, localId, operationId, purpose);
      let access = await store.readUsableAccess(300);
      if (!access) {
        if (!provider.refreshCredentials) throw new MpOAuthError('CREDENTIAL_UNAVAILABLE');
        await executeOAuthRefresh(store, (dispatch, retain) => provider.refreshCredentials!({
          clientId: config.clientId, clientSecret: config.clientSecret, environment: config.environment,
          sellerId: dispatch.sellerId, refreshToken: dispatch.refreshToken,
        }, retain));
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
  return { resolveForCreation: (localId: number, operationId: string) => resolve(localId, operationId, 'creation'),
    resolveForReconciliation: (localId: number, operationId: string) => resolve(localId, operationId, 'reconciliation') };
}
export type FinancialCredentialResolver = ReturnType<typeof createFinancialCredentialResolver>;
