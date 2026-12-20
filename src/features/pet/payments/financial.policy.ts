import { localOAuthDatabaseConfigured,resolveMpOAuthRuntimeConfig } from '../../mercadopago/oauth/oauth.config';
import { credentialCipherFromEnvironment } from '../../mercadopago/oauth/credentialCipher';
import { validId, validMpId, type MpEnvironment } from '../../mercadopago/oauth/oauth.types';
import { inspectLocalFinancialConfiguration } from './financial.configuration';
import { isPetRolloutLocal, resolvePetRolloutLocalId } from '../shared/rolloutScope';
import type { OrderAuthorityGates } from './orders.authority';

type Environment = Readonly<Record<string, string | undefined>>;
export type PetBookingMode = 'pilot_compatible' | 'required';
export function resolvePetBookingMode(env: Environment): PetBookingMode {
  const mode = env.PET_BOOKING_MODE ?? 'pilot_compatible';
  if (mode !== 'pilot_compatible' && mode !== 'required') throw new PetFinancialConfigurationError();
  return mode;
}
export interface FinancialOperationScope {
  readonly applicationId: string;
  readonly environment: MpEnvironment;
  readonly historicalRecovery?: true;
  readonly local?: Readonly<{ localId: number; bindingId: number; sellerId: string }>;
  readonly pilot?: Readonly<{ clienteId: number; slug: 'pelu2'; amount: string }>;
}
export interface HistoricalRecoveryScope extends FinancialOperationScope {
  readonly historicalRecovery: true;
  readonly recoveryLocalId?: number;
  readonly authorityGates?: OrderAuthorityGates;
  readonly local?: never;
  readonly pilot?: never;
}
/** No environment profile enables this capability. It is composed explicitly by trusted callers. */
export function historicalRecoveryScope(applicationId: string, environment: MpEnvironment): HistoricalRecoveryScope {
  if (!validMpId(applicationId) || !['test','production'].includes(environment)) throw new PetFinancialConfigurationError();
  return Object.freeze({ applicationId, environment, historicalRecovery: true });
}
export function isHistoricalRecoveryScope(scope: FinancialOperationScope | undefined): scope is HistoricalRecoveryScope {
  return scope?.historicalRecovery === true && !scope.local && !scope.pilot
    && validMpId(scope.applicationId) && ['test','production'].includes(scope.environment)
    && (!('recoveryLocalId' in scope) || validId(scope.recoveryLocalId));
}
export function localHistoricalRecoveryScope(applicationId: string, environment: MpEnvironment, localId: number) {
  if (!validId(localId)) throw new PetFinancialConfigurationError();
  return Object.freeze({ ...historicalRecoveryScope(applicationId, environment), recoveryLocalId: localId });
}
export function sharedOrderRecoveryScope(history: HistoricalRecoveryScope, gates: OrderAuthorityGates): HistoricalRecoveryScope {
  if (!isHistoricalRecoveryScope(history) || history.recoveryLocalId !== undefined) throw new PetFinancialConfigurationError();
  return Object.freeze({...history,authorityGates:Object.freeze({...gates})});
}
export function historicalScopeIncludesLocal(scope: HistoricalRecoveryScope, localId: unknown): boolean {
  return validId(localId) && isHistoricalRecoveryScope(scope)
    && (scope.recoveryLocalId === undefined || scope.recoveryLocalId === localId);
}
/** Local history does not require a usable or exclusive credential. Free rows have no provider tuple. */
export function bookingHistoryFilter(scope: HistoricalRecoveryScope | undefined, alias: 'o' | ''='o', includeFree=false) {
  if (!scope) return {sql:'1=1',values:[] as (string|number)[]};
  if (!isHistoricalRecoveryScope(scope)) return {sql:'1=0',values:[] as (string|number)[]};
  const p=alias?`${alias}.`:'';
  const provider=`${p}application_id=? AND ${p}environment=?`;
  const rows=includeFree?`(${p}deposit_required=0 OR (${provider}))`:provider;
  return scope.recoveryLocalId === undefined ? {sql:rows,values:[scope.applicationId,scope.environment]}
    : {sql:`${rows} AND ${p}local_id=?`,values:[scope.applicationId,scope.environment,scope.recoveryLocalId]};
}
export interface ProductionPilotContract {
  readonly localId: number; readonly clienteId: number; readonly bindingId: number;
  readonly sellerId: string; readonly applicationId: string; readonly slug: 'pelu2';
  readonly amount: string; readonly startsAt: string; readonly endsAt: string; readonly operationLimit: number;
  readonly review421EvidenceSha256?: string;
}
export interface PilotBookingContext { localId: number; clienteId: number; slug: string }
export type PilotPaymentType='credit_card'|'debit_card'|'account_money';
export type PilotPaymentMethod=Readonly<{id:string;type:'credit_card'|'debit_card'}>
  |Readonly<{id:'account_money';type:'account_money'}>;
export function isPilotPaymentType(value:unknown):value is PilotPaymentType{
  return value==='credit_card'||value==='debit_card'||value==='account_money';
}
/** Exact account-money pair; never alias another wallet or disguise balance as a card. */
export function isPilotPaymentMethod(value:unknown):value is PilotPaymentMethod{
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const row=value as Record<string,unknown>;
  if(typeof row.id!=='string'||!/^[a-z0-9_]{1,64}$/.test(row.id)||!isPilotPaymentType(row.type))return false;
  return row.type==='account_money'?row.id==='account_money':row.id!=='account_money';
}
export function resolvePilotPaymentMethod(env:Environment):PilotPaymentMethod{
  const method={id:env.PET_FINANCIAL_PILOT_PAYMENT_METHOD_ID,type:env.PET_FINANCIAL_PILOT_PAYMENT_TYPE_ID};
  if(!isPilotPaymentMethod(method))throw new PetFinancialConfigurationError();
  return Object.freeze(method);
}
export function isAccountMoneyExperimentCohort(pilot:ProductionPilotContract):boolean{
  return pilot.localId===8&&pilot.clienteId===15&&pilot.bindingId===1&&pilot.slug==='pelu2'&&pilot.amount==='100.00';
}
export function accountMoneyExperimentBlocker(env:Environment,pilot:ProductionPilotContract,method:PilotPaymentMethod|null){
  if(env.PET_FINANCIAL_PILOT_ALLOW_ACCOUNT_MONEY_CATALOG_ABSENCE!=='true')return 'flag_not_true';
  if(method?.type!=='account_money')return 'method_not_account_money';
  if(!isAccountMoneyExperimentCohort(pilot))return 'cohort_mismatch';
  return null;
}
export type PetFinancialPolicy = Readonly<{ profile: 'disabled'; executionEnabled: false; creationEnabled: false }>
  | Readonly<{ profile: 'local_test'; executionEnabled: boolean; creationEnabled: boolean; scope: FinancialOperationScope }>
  | Readonly<{ profile: 'production_pilot'; executionEnabled: boolean; creationEnabled: boolean;
      scope: FinancialOperationScope; pilot: ProductionPilotContract; predeploy: 'operator_authorization_required' }>
  | Readonly<{ profile: 'reconciliation'; executionEnabled: true; creationEnabled: false; scope: FinancialOperationScope }>;

export class PetFinancialConfigurationError extends Error {
  constructor() { super('PET_FINANCIAL_CONFIGURATION_UNAVAILABLE'); }
}

function configuredId(value: string | undefined): number {
  if (!value || !/^[1-9][0-9]*$/.test(value) || !validId(Number(value))) throw new PetFinancialConfigurationError();
  return Number(value);
}

export function validPilotOperationLimit(value:unknown):value is number{
  return typeof value==='number'&&Number.isSafeInteger(value)&&value>0;
}
/** Creation-only budget. Never infer unlimited, replenish history, or block recovery with bad metadata. */
function resolvePilotOperationLimit(env:Environment):number{
  if(env.PET_FINANCIAL_PILOT_CREATION_ENABLED!=='true')return 1;
  const value=env.PET_FINANCIAL_PILOT_MAX_OPERATIONS;
  if(value===undefined)return 1;
  if(value.length>16||!/^[1-9][0-9]*$/.test(value)||!validPilotOperationLimit(Number(value)))throw new PetFinancialConfigurationError();
  return Number(value);
}

/** IDs are operator-supplied metadata, never inferred from OAuth test fixtures or a request body. */
export function resolveProductionPilotContract(env: Environment): ProductionPilotContract {
  const applicationId=env.MP_DEPOSITS_CLIENT_ID,sellerId=env.PET_FINANCIAL_PILOT_SELLER_ID;
  const amount=env.PET_FINANCIAL_PILOT_AMOUNT,startsAt=env.PET_FINANCIAL_PILOT_STARTS_AT,endsAt=env.PET_FINANCIAL_PILOT_ENDS_AT;
  const instant=(value:string|undefined):value is string=>typeof value==='string'
    && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value;
  if(env.PET_FINANCIAL_PROFILE!=='production_pilot'||env.NODE_ENV!=='production'
    ||(env.MP_DEPOSITS_LOCAL_SANDBOX!==undefined&&env.MP_DEPOSITS_LOCAL_SANDBOX!=='false')
    ||env.MP_DEPOSITS_ENVIRONMENT!=='production'||resolvePetBookingMode(env)!=='pilot_compatible'
    ||!validMpId(applicationId)||!validMpId(sellerId)||!amount||!/^(0|[1-9]\d{0,7})\.\d{2}$/.test(amount)||amount==='0.00'
    ||!instant(startsAt)||!instant(endsAt)||endsAt<=startsAt)throw new PetFinancialConfigurationError();
  const localId=resolvePetRolloutLocalId(env);
  if(localId===null)throw new PetFinancialConfigurationError();
  const pin=env.PET_FINANCIAL_PILOT_REVIEW_421_EVIDENCE_SHA256;
  return Object.freeze({localId,
    clienteId:configuredId(env.PET_FINANCIAL_PILOT_CLIENT_ID),bindingId:configuredId(env.PET_FINANCIAL_PILOT_BINDING_ID),
    sellerId,applicationId,slug:'pelu2',amount,startsAt,endsAt,operationLimit:resolvePilotOperationLimit(env),
    ...(pin?.length===64&&/^[0-9a-f]{64}$/.test(pin)?{review421EvidenceSha256:pin}:{})});
}

/** Narrow contextual selection; no feature flag supplied by the customer and no global required mode. */
export function isProductionPilotParticipant(env: Environment, context: PilotBookingContext | undefined): boolean {
  return env.PET_FINANCIAL_PROFILE==='production_pilot'&&!!context
    && isPetRolloutLocal({id:context.localId,slug:context.slug,business_type:'PET_GROOMING'},env)
    && String(context.clienteId)===env.PET_FINANCIAL_PILOT_CLIENT_ID;
}

/** Technical capability only. Gates default OFF; production activation still requires operator authorization. */
export function resolvePetFinancialPolicy(env: Environment): PetFinancialPolicy {
  const profile = env.PET_FINANCIAL_PROFILE ?? (env.PET_FINANCIAL_RECONCILIATION_ENABLED === 'true' ? 'reconciliation' : 'disabled');
  const execution = env.PET_FINANCIAL_LOCAL_EXECUTION_ENABLED;
  if ((execution !== undefined && !['true','false'].includes(execution)) || (execution === 'true' && profile !== 'local_test')) {
    throw new PetFinancialConfigurationError();
  }
  if (profile === 'disabled') {
    if (env.PET_FINANCIAL_RECONCILIATION_ENABLED === 'true') throw new PetFinancialConfigurationError();
    return Object.freeze({ profile, executionEnabled: false, creationEnabled: false });
  }
  if(profile==='production_pilot'){
    const pilot=resolveProductionPilotContract(env),reconciliation=env.PET_FINANCIAL_RECONCILIATION_ENABLED;
    const creation=env.PET_FINANCIAL_PILOT_CREATION_ENABLED;
    if((reconciliation!==undefined&&!['true','false'].includes(reconciliation))
      ||(creation!==undefined&&!['false','true'].includes(creation))||(creation==='true'&&reconciliation!=='true'))throw new PetFinancialConfigurationError();
    if(creation==='true'){
      try{resolveMpOAuthRuntimeConfig(env);credentialCipherFromEnvironment(env);}catch{throw new PetFinancialConfigurationError();}
    }
    return Object.freeze({profile,executionEnabled:reconciliation==='true',creationEnabled:creation==='true',
      predeploy:'operator_authorization_required',pilot,
      scope:Object.freeze({applicationId:pilot.applicationId,environment:'production' as const,
        local:Object.freeze({localId:pilot.localId,bindingId:pilot.bindingId,sellerId:pilot.sellerId}),
        pilot:Object.freeze({clienteId:pilot.clienteId,slug:pilot.slug,amount:pilot.amount})})});
  }
  const applicationId = env.MP_DEPOSITS_CLIENT_ID, environment = env.MP_DEPOSITS_ENVIRONMENT;
  if (!validMpId(applicationId) || (environment !== 'production' && environment !== 'test')) throw new PetFinancialConfigurationError();
  if (profile === 'local_test') {
    const sellerId = env.PET_FINANCIAL_LOCAL_SELLER_ID;
    if (env.MP_DEPOSITS_LOCAL_SANDBOX !== 'true' || !localOAuthDatabaseConfigured(env)
      || environment !== 'production' || (env.PET_FINANCIAL_RECONCILIATION_ENABLED !== undefined && env.PET_FINANCIAL_RECONCILIATION_ENABLED !== 'false')
      || !validMpId(sellerId)) {
      throw new PetFinancialConfigurationError();
    }
    const local = Object.freeze({ localId: configuredId(env.PET_FINANCIAL_LOCAL_ID),
      bindingId: configuredId(env.PET_FINANCIAL_LOCAL_BINDING_ID), sellerId });
    const configuration = inspectLocalFinancialConfiguration(env);
    if (execution === 'true' && !configuration.configurationReady) throw new PetFinancialConfigurationError();
    return Object.freeze({ profile, executionEnabled: configuration.executionAuthorized, creationEnabled: configuration.creationAuthorized,
      scope: Object.freeze({ applicationId, environment, local }) });
  }
  // No generic app/environment-only production worker: it would widen this single-local rollout.
  throw new PetFinancialConfigurationError();
}

export type FinancialOperationPhase = 'reconciliation' | 'creation_credentials' | 'creation_dispatch';
/** Recovery stays admitted-only by default. Creation phases never widen discovery/claims/webhooks. */
export function financialScopeFilter(scope: FinancialOperationScope | undefined, alias: '' | 'o' = 'o',
  phase: FinancialOperationPhase = 'reconciliation') {
  if (!['reconciliation','creation_credentials','creation_dispatch'].includes(phase)) throw new PetFinancialConfigurationError();
  const prefix = alias ? `${alias}.` : '';
  if (!scope) return { sql: '1=1', values: [] as (string | number)[] };
  if (scope.historicalRecovery) {
    if (!isHistoricalRecoveryScope(scope) || phase !== 'reconciliation') return { sql: '1=0', values: [] };
    // Correlate to the operation even in consumers that previously filtered an unaliased table.
    const op = alias || 'pet_booking_operations';
    const history=bookingHistoryFilter(scope,alias);
    return { values: history.values, sql: `
      ${history.sql} AND ${op}.create_admitted_at IS NOT NULL
      AND ${op}.checkout_state IN ('dispatched','ready','uncertain','rejected') AND ${op}.deposit_required=1
      AND ${op}.currency='ARS' AND ${op}.amount>0 AND ${op}.external_reference=${op}.id
      AND EXISTS (SELECT 1 FROM locales hl JOIN turnos ht ON ht.local_id=hl.id
        WHERE hl.id=${op}.local_id AND hl.business_type='PET_GROOMING' AND ht.id=${op}.turno_id
          AND ht.mascota_id IS NOT NULL AND ht.estilista_id IS NULL AND ht.pet_deposit_expires_at=${op}.expires_at)
      AND EXISTS (SELECT 1 FROM mp_oauth_bindings hb JOIN mp_oauth_accounts ha ON ha.id=hb.account_id
        AND ha.application_id=hb.application_id AND ha.environment=hb.environment
        WHERE hb.id=${op}.binding_id AND hb.local_id=${op}.local_id AND ha.id=${op}.account_id
          AND ha.application_id=${op}.application_id AND ha.environment=${op}.environment AND ha.seller_id=${op}.seller_id
          AND NOT EXISTS (SELECT 1 FROM mp_oauth_bindings shared WHERE shared.account_id=ha.id AND shared.local_id<>hb.local_id))` };
  }
  const values: (string | number)[] = [scope.applicationId, scope.environment];
  let sql = `${prefix}application_id=? AND ${prefix}environment=?`;
  if (scope.local) {
    sql += ` AND ${prefix}local_id=? AND ${prefix}binding_id=? AND ${prefix}seller_id=?`;
    values.push(scope.local.localId, scope.local.bindingId, scope.local.sellerId);
  }
  if(scope.pilot){
    const admission=phase==='creation_credentials'
      ? `${prefix}create_admitted_at IS NULL AND ${prefix}checkout_state='prepared' AND ${prefix}claim_id IS NULL`
      : phase==='creation_dispatch'
        ? `${prefix}create_admitted_at IS NOT NULL AND ${prefix}checkout_state='dispatched'
          AND ${prefix}claim_id IS NOT NULL AND ${prefix}claim_action='create' AND ${prefix}claim_expires_at>UTC_TIMESTAMP(3)`
        : `${prefix}create_admitted_at IS NOT NULL`;
    sql+=` AND ${prefix}cliente_original_id=? AND ${prefix}amount=? AND ${prefix}currency='ARS'
       AND ${admission}
      AND ${prefix}local_id IN (SELECT id FROM locales WHERE slug=? AND business_type='PET_GROOMING')`;
    values.push(scope.pilot.clienteId,scope.pilot.amount,scope.pilot.slug);
  }
  return { sql, values };
}

export function matchesFinancialScope(scope: FinancialOperationScope, row: {
  local_id: number; application_id: string; environment: string; binding_id: number; seller_id: string;
  cliente_original_id?: number; amount?: string;
}): boolean {
  return row.application_id === scope.applicationId && row.environment === scope.environment
    && (!scope.historicalRecovery || (isHistoricalRecoveryScope(scope) && historicalScopeIncludesLocal(scope,row.local_id)))
    && (!scope.local || (row.local_id === scope.local.localId && row.binding_id === scope.local.bindingId
       && row.seller_id === scope.local.sellerId))
    && (!scope.pilot||(row.cliente_original_id===scope.pilot.clienteId&&row.amount===scope.pilot.amount));
}
