import type { PoolConnection } from 'mysql2/promise';
import { oauthMetadataScope, readLocalOAuthMetadata } from '../../mercadopago/oauth/oauth.metadata';
import { BookingOperationError } from './bookingOperation';
import { isProductionPilotParticipant, resolveProductionPilotContract, matchesFinancialScope, resolvePetBookingMode,
  resolvePetFinancialPolicy, type PetBookingMode, type PilotBookingContext } from './financial.policy';
import type { PetDepositSettings } from './settings.types';
import { isPetRolloutLocal } from '../shared/rolloutScope';
import type { RowDataPacket } from 'mysql2/promise';
import { productionPilotQuotaAvailable } from './productionPilot.quota';

type Environment = Readonly<Record<string, string | undefined>>;
export interface DepositPolicyRow { pet_deposit_enabled: number; pet_deposit_amount: string | null }

export function publicBookingMode(env: Environment = process.env, context?:PilotBookingContext, row?:DepositPolicyRow): PetBookingMode {
  if(!context||!isPetRolloutLocal({id:context.localId,slug:context.slug,business_type:'PET_GROOMING'},env))return 'pilot_compatible';
  try {
    if(env.PET_FINANCIAL_PROFILE==='production_pilot'){
      // This rollout must never turn a process-global required flag into a change for other customers.
      if(!isProductionPilotParticipant(env,context))return 'pilot_compatible';
      if(row?.pet_deposit_enabled===0)return 'pilot_compatible';
      resolveProductionPilotContract(env);
      return 'required';
    }
    return resolvePetBookingMode(env);
  }
  catch { throw new BookingOperationError(409, 'PET_DEPOSIT_NOT_READY'); }
}
export function assertPublicBookingKey(key: string | undefined,idempotencyRequired:boolean): void {
  if (!key && idempotencyRequired) throw new BookingOperationError(400, 'PET_BOOKING_CLIENT_OUTDATED');
}

/** The shared operational predicate. Metadata-only, including inside the creation transaction. */
export async function readDepositIntegration(reader: Pick<PoolConnection, 'query'>, localId: number, env: Environment = process.env,
  context?:PilotBookingContext) {
  const scope = oauthMetadataScope(env);
  const link = scope ? await readLocalOAuthMetadata(reader, localId, scope) : null;
  let readiness: NonNullable<PetDepositSettings['depositReadiness']> = !scope ? 'integration_unavailable' : !link?.linked ? 'not_linked'
    : !link.metadataAvailable ? 'credential_unavailable' : 'integration_unavailable';
  let payloadProfile: 'local_test'|'production_pilot'|null = null;
  let serviceAvailable = false;
  if (link?.metadataAvailable && link.receiver) {
    try {
      const policy = resolvePetFinancialPolicy(env);
      // Pilot readiness is buyer-specific; settings have no buyer context.
      if(policy.profile==='production_pilot'&&policy.creationEnabled
        &&context&&context.localId===localId&&isProductionPilotParticipant(env,context)
        &&matchesFinancialScope(policy.scope,{local_id:localId,
          application_id:link.receiver.applicationId,environment:link.receiver.environment,binding_id:link.receiver.bindingId,
          seller_id:link.receiver.sellerId,cliente_original_id:context.clienteId,amount:policy.pilot.amount})){
        const [eligible]=await reader.query<RowDataPacket[]>(`SELECT id FROM locales l WHERE l.id=? AND l.slug=?
          AND l.business_type='PET_GROOMING' AND l.pet_deposit_enabled=1 AND l.pet_deposit_amount=?
          AND NOT EXISTS(SELECT 1 FROM mp_oauth_bindings shared WHERE shared.account_id=? AND shared.local_id<>l.id)
          AND UTC_TIMESTAMP(3)>=CAST(? AS DATETIME(3)) AND UTC_TIMESTAMP(3)<CAST(? AS DATETIME(3))`,
        [localId,policy.pilot.slug,policy.pilot.amount,link.receiver.accountId,
          policy.pilot.startsAt.replace('T',' ').replace('Z',''),policy.pilot.endsAt.replace('T',' ').replace('Z','')]);
        if(eligible.length===1&&await productionPilotQuotaAvailable(reader,localId,policy.pilot.operationLimit,undefined,policy.pilot)){
          readiness='ready';payloadProfile='production_pilot';serviceAvailable=true;
        }
      }
      if (resolvePetBookingMode(env) === 'required' && policy.profile === 'local_test' && policy.creationEnabled
        && matchesFinancialScope(policy.scope, { local_id: localId, application_id: link.receiver.applicationId,
          environment: link.receiver.environment, binding_id: link.receiver.bindingId, seller_id: link.receiver.sellerId })) {
        readiness = 'ready';
        payloadProfile = 'local_test';
        serviceAvailable = true;
      }
    } catch { /* Invalid/missing operational configuration never admits money. */ }
  }
  return { mpConfigured: link?.linked ?? false, readiness, receiver: link?.receiver ?? null, payloadProfile,
    serviceAvailable, connection: !scope || !link ? 'unknown' as const : !link.linked
      ? 'not_linked' as const : link.credentialStatus === 'reconnect_required' ? 'reconnect_required' as const : 'linked' as const,
    credentialStatus: link?.credentialStatus ?? 'unknown_or_review' as const };
}

export function effectiveDeposit(mode: PetBookingMode, row: DepositPolicyRow,context?:PilotBookingContext,env:Environment=process.env) {
  if (mode === 'pilot_compatible' || row.pet_deposit_enabled === 0) return { required: false, amount: null } as const;
  if(isProductionPilotParticipant(env,context)){
    try{return {required:true,amount:resolveProductionPilotContract(env).amount} as const;}
    catch{throw new BookingOperationError(409,'PET_DEPOSIT_NOT_READY');}
  }
  if (![0, 1].includes(row.pet_deposit_enabled)) throw new BookingOperationError(400, 'PET_DEPOSIT_INVALID_CONFIG');
  const required = row.pet_deposit_enabled === 1;
  if (required && (typeof row.pet_deposit_amount !== 'string' || !/^(?:0|[1-9]\d{0,7})\.\d{2}$/.test(row.pet_deposit_amount)
    || row.pet_deposit_amount === '0.00')) throw new BookingOperationError(400, 'PET_DEPOSIT_INVALID_CONFIG');
  return { required, amount: required ? row.pet_deposit_amount : null };
}

export function resolvePublicBookingPolicy(row:DepositPolicyRow,context:PilotBookingContext,env:Environment=process.env) {
  const mode=publicBookingMode(env,context,row);
  return {idempotencyRequired:mode==='required',deposit:effectiveDeposit(mode,row,context,env)};
}
