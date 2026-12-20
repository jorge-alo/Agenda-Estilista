import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { CredentialCipher } from '../../mercadopago/oauth/credentialCipher';
import type { MpOAuthProvider } from '../../mercadopago/oauth/oauth.provider';
import type { MpOAuthRuntimeConfig } from '../../mercadopago/oauth/oauth.service';
import { createFinancialOAuthStore, type HistoricalFinancialOrigin } from '../../mercadopago/oauth/oauth.store';
import { executeOAuthRefresh } from '../../mercadopago/oauth/oauth.refresh-flow';
import { MpOAuthError, validId, validMpId, type FinancialOAuthContext } from '../../mercadopago/oauth/oauth.types';
import { isCommercialOAuthLocal, type CommercialOAuthScope, type OAuthRolloutEnvironment } from '../../mercadopago/oauth/oauth.rollout';
import { FinancialCredential } from './financialCredential';
import { financialScopeFilter, type HistoricalRecoveryScope } from './financial.policy';
import { ORDER_CONTRACT_COLUMNS, resolveOrderAuthority, type PersistedOrderContract } from './orders.authority';

export { FinancialCredential } from './financialCredential';
export type CredentialResolution = { available: true; credential: FinancialCredential }
  | { available: false; code: 'PET_MP_CREDENTIAL_UNAVAILABLE' | 'PET_INTEGRATION_UNAVAILABLE' };

/** Dormant factory: no import-time env/network effects; readiness defaults closed. */
export function createFinancialCredentialResolver(db: Pick<Pool, 'getConnection'>, cipher: CredentialCipher,
  config: MpOAuthRuntimeConfig, provider: MpOAuthProvider | ((localId: number, operationId: string) => MpOAuthProvider),
  creationReady: () => boolean = () => false,
  authorize: (localId: number, operationId: string) => Promise<boolean> = async () => true,
   rolloutEnv?: OAuthRolloutEnvironment, historicalOrigin?: HistoricalFinancialOrigin, commercial?:CommercialOAuthScope) {
  async function resolve(localId: number, operationId: string, purpose: FinancialOAuthContext['purpose'],allowRefresh=true): Promise<CredentialResolution> {
    if (purpose === 'creation' && !creationReady()) return { available: false, code: 'PET_INTEGRATION_UNAVAILABLE' };
    try {
      if (!await authorize(localId, operationId)) throw new MpOAuthError('CREDENTIAL_UNAVAILABLE');
      const store = createFinancialOAuthStore(db, cipher,
        { applicationId: config.clientId, environment: config.environment }, localId, operationId, purpose, rolloutEnv, historicalOrigin, commercial);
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

/** Orders can reject a live access token before its local expiry. Only the observed revision is affected. */
export function commercialAccessRejection(db:Pick<Pool,'getConnection'>,scope:CommercialOAuthScope|HistoricalRecoveryScope) {
  return async (credential:FinancialCredential):Promise<void> => {
    const {applicationId,environment}=scope;
    const shared='historicalRecovery' in scope;
    const {localId,sellerId}=shared?credential:scope;
    if(credential.localId!==localId||credential.applicationId!==applicationId||credential.environment!==environment
      ||credential.sellerId!==sellerId) return;
    const connection=await db.getConnection();
    try {
      await connection.beginTransaction();
      const [locals]=await connection.query<(RowDataPacket & {id:number;slug:string;business_type:string})[]>(
        'SELECT id,slug,business_type FROM locales WHERE id=? FOR UPDATE',[localId]);
      if(shared){
        if(!scope.authorityGates?.commercial||locals[0]?.business_type!=='PET_GROOMING'){await connection.commit();return;}
        const filter=financialScopeFilter(scope);
        const [origin]=await connection.query<(RowDataPacket & PersistedOrderContract)[]>(`SELECT turno_id,${ORDER_CONTRACT_COLUMNS}
          FROM pet_booking_operations o WHERE o.id=? AND o.local_id=? AND ${filter.sql}`,
          [credential.operationId,localId,...filter.values]);
        if(origin.length!==1||resolveOrderAuthority(origin[0])!=='commercial'){await connection.commit();return;}
        await connection.query('SELECT id FROM turnos WHERE id=? AND local_id=? FOR SHARE',[origin[0].turno_id,localId]);
        const [locked]=await connection.query<(RowDataPacket & PersistedOrderContract)[]>(`SELECT ${ORDER_CONTRACT_COLUMNS}
          FROM pet_booking_operations o WHERE o.id=? AND o.local_id=? AND ${filter.sql} FOR SHARE`,
          [credential.operationId,localId,...filter.values]);
        if(locked.length!==1||resolveOrderAuthority(locked[0])!=='commercial'){await connection.commit();return;}
      }
      if(shared||isCommercialOAuthLocal(locals[0],scope))await connection.query(`UPDATE mp_oauth_accounts a
        JOIN mp_oauth_bindings b ON b.account_id=a.id AND b.application_id=a.application_id AND b.environment=a.environment
        JOIN pet_booking_operations o ON o.local_id=b.local_id AND o.binding_id=b.id AND o.account_id=a.id
          AND o.application_id=a.application_id AND o.environment=a.environment AND o.seller_id=a.seller_id
        SET a.credential_state='review_required'
        WHERE o.id=? AND o.deposit_required=1 AND o.create_admitted_at IS NOT NULL
          AND b.id=? AND b.local_id=? AND a.id=? AND a.application_id=? AND a.environment=? AND a.seller_id=?
          AND a.credential_revision=? AND a.credential_state='ready'
          AND NOT EXISTS (SELECT 1 FROM mp_oauth_bindings other WHERE other.account_id=a.id AND other.local_id<>b.local_id)`,
      [credential.operationId,credential.bindingId,localId,credential.accountId,applicationId,environment,sellerId,credential.credentialRevision]);
      await connection.commit();
    } catch {
      try { await connection.rollback(); } catch {/* sanitized */}
      throw new MpOAuthError('PERSISTENCE_UNAVAILABLE');
    } finally { connection.release(); }
  };
}
