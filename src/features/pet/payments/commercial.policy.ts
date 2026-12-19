import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { readLocalOAuthMetadata } from '../../mercadopago/oauth/oauth.metadata';
import { validId } from '../../mercadopago/oauth/oauth.types';
import { historicalScopeIncludesLocal, isHistoricalRecoveryScope, PetFinancialConfigurationError, type HistoricalRecoveryScope } from './financial.policy';
import { BookingOperationError } from './bookingOperation';
import type { DepositPolicyRow } from './booking.policy';
import type { PetDepositSettings } from './settings.types';

type Reader = Pick<PoolConnection, 'query'>;
export function createCommercialPolicy(input: {
  history: HistoricalRecoveryScope; frontendOrigin: string;
  admissionEnabled?: boolean; executionEnabled?: boolean; rolloutLocalIds?: readonly number[];
}) {
  if (!isHistoricalRecoveryScope(input.history)) throw new PetFinancialConfigurationError();
  const history = Object.freeze({...input.history});
  let origin: URL;
  try { origin = new URL(input.frontendOrigin); } catch { throw new PetFinancialConfigurationError(); }
  if (origin.protocol !== 'https:' || origin.origin !== input.frontendOrigin) throw new PetFinancialConfigurationError();
  const allowlist = new Set(input.rolloutLocalIds ?? []);
  if (![...allowlist].every(id=>validId(id)&&historicalScopeIncludesLocal(history,id))) throw new PetFinancialConfigurationError();
  const enabled = input.admissionEnabled === true && input.executionEnabled === true;
  const permits = (localId: number) => enabled && allowlist.has(localId);

  function deposit(row: DepositPolicyRow) {
    if (row.pet_deposit_enabled === 0) return { required: false, amount: null } as const;
    if (row.pet_deposit_enabled !== 1 || !row.pet_deposit_amount || !validCommercialAmount(row.pet_deposit_amount)) {
      throw new BookingOperationError(409, 'PET_DEPOSIT_NOT_READY');
    }
    return { required: true, amount: row.pet_deposit_amount } as const;
  }

  async function integration(reader: Reader, localId: number) {
    try {
      const metadata = await readLocalOAuthMetadata(reader, localId, history);
      const receiver = metadata.receiver;
      const [exclusive] = receiver ? await reader.query<RowDataPacket[]>(`SELECT id FROM mp_oauth_bindings
        WHERE id=? AND local_id=? AND account_id=? AND application_id=? AND environment=? AND disconnected_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM mp_oauth_bindings other WHERE other.account_id=? AND other.local_id<>?)`,
      [receiver.bindingId,localId,receiver.accountId,history.applicationId,history.environment,receiver.accountId,localId]) : [[]];
      const serviceAvailable = permits(localId) && metadata.metadataAvailable && exclusive.length === 1;
      const readiness: NonNullable<PetDepositSettings['depositReadiness']> = serviceAvailable ? 'ready'
        : !metadata.linked ? 'not_linked' : !metadata.metadataAvailable || exclusive.length !== 1 ? 'credential_unavailable' : 'integration_unavailable';
      return { mpConfigured: metadata.linked, readiness, serviceAvailable, receiver: serviceAvailable ? receiver : null,
        connection: !metadata.linked ? 'not_linked' as const : metadata.credentialStatus === 'reconnect_required'
          ? 'reconnect_required' as const : 'linked' as const, credentialStatus: metadata.credentialStatus };
    } catch {
      return { mpConfigured: false, readiness: 'integration_unavailable' as const, serviceAvailable: false, receiver: null,
        connection: 'unknown' as const, credentialStatus: 'unknown_or_review' as const };
    }
  }

  return Object.freeze({history, frontendOrigin: origin.origin, permits, deposit, integration});
}

export function validCommercialAmount(amount: string) {
  return /^(?:0|[1-9]\d{0,7})\.\d{2}$/.test(amount) && amount !== '0.00';
}

export type CommercialPolicy = ReturnType<typeof createCommercialPolicy>;
export interface CommercialBooking {
  readonly policy: CommercialPolicy;
  dispatchNew(localId: number, operationId: string): Promise<{status: string}>;
}
