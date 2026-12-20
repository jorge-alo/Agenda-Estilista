import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { readLocalOAuthMetadata } from '../../mercadopago/oauth/oauth.metadata';
import { accountAAD } from '../../mercadopago/oauth/oauth.store';
import { assertExclusiveOAuthSeller, type CommercialOAuthScope } from '../../mercadopago/oauth/oauth.rollout';
import type { CredentialCipher } from '../../mercadopago/oauth/credentialCipher';
import { validId } from '../../mercadopago/oauth/oauth.types';
import { historicalScopeIncludesLocal, isHistoricalRecoveryScope, PetFinancialConfigurationError, type HistoricalRecoveryScope } from './financial.policy';
import { BookingOperationError } from './bookingOperation';
import type { DepositPolicyRow } from './booking.policy';
import type { PetDepositSettings } from './settings.types';
import type { PetCommercialAvailability } from '../shared/commercialAvailability';
import { readCommercialAccess } from './commercialAccess';

type Reader = Pick<PoolConnection, 'query'>;
export function createCommercialPolicy(input: {
  history?: HistoricalRecoveryScope; frontendOrigin?: string;
  admissionEnabled?: boolean; executionEnabled?: boolean; rolloutLocalIds?: readonly number[];
  cipher?: CredentialCipher; oauthScope?:CommercialOAuthScope; availability?:PetCommercialAvailability;
}) {
  if (input.history && !isHistoricalRecoveryScope(input.history)) throw new PetFinancialConfigurationError();
  const history = input.history && Object.freeze({...input.history});
  const frontendOrigin=input.frontendOrigin;
  if (frontendOrigin!==undefined) {
    let origin: URL;
    try { origin = new URL(frontendOrigin); } catch { throw new PetFinancialConfigurationError(); }
    if (origin.protocol !== 'https:' || origin.origin !== frontendOrigin) throw new PetFinancialConfigurationError();
  }
  const allowlist = new Set(input.rolloutLocalIds ?? []);
  if (![...allowlist].every(id=>validId(id)&&history&&historicalScopeIncludesLocal(history,id))) throw new PetFinancialConfigurationError();
  const enabled = Boolean(history&&frontendOrigin&&input.cipher) && input.admissionEnabled === true && input.executionEnabled === true;
  const includesLocal = (id:number) => input.availability ? validId(id) : !!history && historicalScopeIncludesLocal(history,id);
  const permits = (reader:Reader, localId: number) => enabled && includesLocal(localId)
    && (input.availability ? readCommercialAccess(reader,localId,input.availability) : allowlist.has(localId));

  function deposit(row: DepositPolicyRow) {
    if (row.pet_deposit_enabled === 0) return { required: false, amount: null } as const;
    if (row.pet_deposit_enabled !== 1 || !row.pet_deposit_amount || !validCommercialAmount(row.pet_deposit_amount)) {
      throw new BookingOperationError(409, 'PET_DEPOSIT_NOT_READY');
    }
    return { required: true, amount: row.pet_deposit_amount } as const;
  }

  async function integration(reader: Reader, localId: number) {
    try {
      if(!history)throw new PetFinancialConfigurationError();
      const metadata = await readLocalOAuthMetadata(reader, localId, history);
      const receiver = metadata.receiver;
      const permitted=await permits(reader,localId);
      let usable=false;
      if (receiver && metadata.metadataAvailable && permitted && input.cipher) {
        try {
          const scope=input.oauthScope;
          const [rows]=await reader.query<RowDataPacket[]>(`SELECT a.credentials_ciphertext FROM mp_oauth_bindings b
            JOIN mp_oauth_accounts a ON a.id=b.account_id AND a.application_id=b.application_id AND a.environment=b.environment
            JOIN locales l ON l.id=b.local_id
            WHERE b.id=? AND b.local_id=? AND b.account_id=? AND b.application_id=? AND b.environment=? AND b.disconnected_at IS NULL
              AND a.seller_id=? AND a.credential_state='ready' AND a.expires_at>UTC_TIMESTAMP(3)
              ${scope?'AND l.slug=? AND l.business_type=\'PET_GROOMING\' AND l.activo=1':''}
              AND NOT EXISTS (SELECT 1 FROM mp_oauth_bindings other WHERE other.account_id=a.id AND other.local_id<>b.local_id)`,
          [receiver.bindingId,localId,receiver.accountId,history.applicationId,history.environment,scope?.sellerId??receiver.sellerId,
            ...(scope?[scope.slug]:[])]);
          if(rows.length===1) {
            if(scope||input.availability)await assertExclusiveOAuthSeller(reader,{localId,
              applicationId:history.applicationId,environment:history.environment},receiver.sellerId,false);
            const pair=JSON.parse(input.cipher.decrypt(rows[0].credentials_ciphertext,accountAAD(history,receiver.sellerId))) as Record<string,unknown>;
            usable=typeof pair?.accessToken==='string'&&pair.accessToken.length>0&&pair.accessToken.length<=8192
              &&!/[\s\x00-\x1f\x7f]/.test(pair.accessToken);
          }
        } catch {/* Linked but unusable; don't expose decryption or exclusivity details. */}
      }
      const serviceAvailable = permitted && usable;
      const readiness: NonNullable<PetDepositSettings['depositReadiness']> = serviceAvailable ? 'ready'
        : !metadata.linked ? 'not_linked' : !metadata.metadataAvailable || (permitted && !usable) ? 'credential_unavailable' : 'integration_unavailable';
      const credentialStatus=metadata.accountInReview && (input.oauthScope||input.availability) ? 'reconnect_required'
        : metadata.metadataAvailable && permitted && !usable ? 'unknown_or_review' : metadata.credentialStatus;
      return { mpConfigured: metadata.linked, readiness, serviceAvailable, receiver: serviceAvailable ? receiver : null,
        connection: !metadata.linked ? 'not_linked' as const : credentialStatus === 'reconnect_required'
          ? 'reconnect_required' as const : 'linked' as const, credentialStatus };
    } catch {
      return { mpConfigured: false, readiness: 'integration_unavailable' as const, serviceAvailable: false, receiver: null,
        connection: 'unknown' as const, credentialStatus: 'unknown_or_review' as const };
    }
  }

  return Object.freeze({history, frontendOrigin, includesLocal, permits, deposit, integration});
}

export function validCommercialAmount(amount: string) {
  return /^(?:0|[1-9]\d{0,7})\.\d{2}$/.test(amount) && amount !== '0.00';
}

export type CommercialPolicy = ReturnType<typeof createCommercialPolicy>;
export interface CommercialBooking {
  readonly policy: CommercialPolicy;
  dispatchNew(localId: number, operationId: string): Promise<{status: string}>;
}
