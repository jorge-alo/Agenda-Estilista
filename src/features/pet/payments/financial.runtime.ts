import type { Pool, RowDataPacket } from 'mysql2/promise';
import { credentialCipherFromEnvironment, type CredentialCipher } from '../../mercadopago/oauth/credentialCipher';
import { resolveMpOAuthRuntimeConfig } from '../../mercadopago/oauth/oauth.config';
import { createMpOAuthProvider } from '../../mercadopago/oauth/oauth.provider';
import { validId } from '../../mercadopago/oauth/oauth.types';
import { commercialAccessRejection, createFinancialCredentialResolver, type FinancialCredential } from './credentials';
import { assertExclusiveOAuthSeller, type CommercialOAuthScope } from '../../mercadopago/oauth/oauth.rollout';
import { impactForAccount } from '../../mercadopago/oauth/oauth.store';
import { createPetOrderDispatcher } from './orders.dispatch';
import { createOrdersGateway, OrdersGatewayError } from './orders.gateway';
import { createPetOrderReconciler } from './orders.reconcile';
import { financialScopeFilter, matchesFinancialScope, resolvePetFinancialPolicy, PetFinancialConfigurationError, isHistoricalRecoveryScope, type FinancialOperationScope, type HistoricalRecoveryScope } from './financial.policy';
import { isPetRolloutLocal, resolvePetRolloutLocalId } from '../shared/rolloutScope';
import { createFinancialDiagnostics } from './financial.diagnostics';
import { createOrderInspection,localFinancialQueryAuthorized,type InspectionResult } from './orders.inspection';
import { productionPilotCreationAllowed } from './productionPilot.admission';
import type { FinancialOAuthContext } from '../../mercadopago/oauth/oauth.types';
import type { MpOAuthRuntimeConfig } from '../../mercadopago/oauth/oauth.service';
import { ORDER_CONTRACT_COLUMNS, orderAuthorityGates, permitsOrderAuthority, type PersistedOrderContract } from './orders.authority';

type Database = Pick<Pool, 'query' | 'getConnection'>;
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function operationAuthorization(db: Database, scope: FinancialOperationScope, env: Readonly<Record<string,string|undefined>>) {
  const filter = financialScopeFilter(scope);
  const columns=scope.pilot?'o.id,l.id AS rollout_id,l.slug,l.business_type':'o.id';
  const exclusive=scope.pilot
    ? 'AND NOT EXISTS(SELECT 1 FROM mp_oauth_bindings shared WHERE shared.account_id=o.account_id AND shared.local_id<>o.local_id)'
    : '';
  return async (localId: number, operationId: string): Promise<boolean> => {
    if (!validId(localId) || !OPERATION_ID.test(operationId) || (scope.local && localId !== scope.local.localId)) return false;
    try {
      // No active-binding predicate: reconciliation retains the ORIGINAL receiver after unlink.
      // No token/envelope/scopes are selected here. Existing OAuth authority still validates usability.
      const [rows] = await db.query<RowDataPacket[]>(`SELECT ${columns} FROM pet_booking_operations o
        JOIN locales l ON l.id=o.local_id AND l.business_type='PET_GROOMING'
        JOIN mp_oauth_bindings b ON b.id=o.binding_id AND b.local_id=o.local_id AND b.account_id=o.account_id
          AND b.application_id=o.application_id AND b.environment=o.environment
        JOIN mp_oauth_accounts a ON a.id=o.account_id AND a.application_id=o.application_id
          AND a.environment=o.environment AND a.seller_id=o.seller_id
        WHERE o.id=? AND o.local_id=? AND o.deposit_required=1 AND ${filter.sql}
          ${exclusive}`,
      [operationId, localId, ...filter.values]);
      return rows.length === 1 && (!scope.pilot || isPetRolloutLocal({ id:rows[0].rollout_id as number,
        slug:rows[0].slug as string,business_type:rows[0].business_type as string },env));
    } catch { return false; }
  };
}

/** Shared composition only: no listener, scheduler, public admission, import-time I/O or activation. */
export function createPetFinancialRuntime(input: {
  db: Database; env: Readonly<Record<string, string | undefined>>; fetchImpl?: typeof fetch;
}) {
  // Snapshot configuration so caller mutation cannot widen a running policy.
  const env = { ...input.env }, policy = resolvePetFinancialPolicy(env);
  if (policy.profile === 'disabled') return null;
  if (!policy.scope.local || (policy.profile==='production_pilot'
    && policy.scope.local.localId !== resolvePetRolloutLocalId(env))) throw new PetFinancialConfigurationError();
  const rolloutEnv=policy.profile==='production_pilot'?env:undefined;
  const inspectLocalOperation=async(operationId:string):Promise<InspectionResult>=>{
    if(!localFinancialQueryAuthorized(env)||policy.profile!=='local_test'||!policy.scope.local)return {status:'disabled'};
    const scope=policy.scope,authorize=operationAuthorization(input.db,scope,env);
    const config=resolveMpOAuthRuntimeConfig(env),cipher=credentialCipherFromEnvironment(env);
    const resolver=createFinancialCredentialResolver(input.db,cipher,config,{
      exchangeAuthorizationCode:async()=>{throw new Error('PET_INSPECTION_REFRESH_FORBIDDEN');},
    },()=>false,authorize,rolloutEnv);
    const transport:typeof fetch=async(url,init)=>{
      // Independent hard barrier even if a caller accidentally reaches a mutation method later.
      if(init?.method!=='GET'||new URL(String(url)).origin!=='https://api.mercadopago.com')throw new Error('PET_INSPECTION_METHOD_FORBIDDEN');
      return (input.fetchImpl??fetch)(url,init);
    };
    const gateway=createOrdersGateway(transport,5000,async credential=>{
      if(!await authorize(credential.localId,credential.operationId))throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
    },createFinancialDiagnostics(input.db));
    return createOrderInspection({db:input.db,scope,resolver,gateway})(scope.local!.localId,operationId);
  };
  if (!policy.executionEnabled) {
    const dispatcher: ReturnType<typeof createPetOrderDispatcher> = {dispatchCreation:async () => ({status:'disabled'})};
    const reconciler = {runCycle:async (_afterLocalId=0) => ({locals:0,processed:0,deferred:0,failures:0,nextLocalId:0}),
      runOperation:async (_localId:number,_operationId:string) => ({status:'disabled' as const})};
    return {dispatcher,reconciler,reconcileLocalOperation:async (_operationId:string) => ({status:'disabled' as const}),inspectLocalOperation};
  }
  const scope = policy.scope;
  const config = resolveMpOAuthRuntimeConfig(env), cipher = credentialCipherFromEnvironment(env);
  const transport = input.fetchImpl ?? fetch;
  const scopedAuthorization = operationAuthorization(input.db, scope, env);
  const authorizeRecovery = async (localId:number,operationId:string) => policy.executionEnabled && scopedAuthorization(localId,operationId);
  const creationReady = () => policy.creationEnabled;
  const authorizeCreation = async(localId:number,operationId:string,phase:'creation_credentials'|'creation_dispatch')=>{
    if(!creationReady())return false;
    try{return policy.profile==='production_pilot'
      ? await productionPilotCreationAllowed(input.db,policy.pilot,localId,operationId,phase)
      : await scopedAuthorization(localId,operationId);}catch{return false;}
  };
  const authorizePrepared=(localId:number,operationId:string)=>authorizeCreation(localId,operationId,'creation_credentials');
  const provider = (authorize:(localId:number,operationId:string)=>Promise<boolean>) => (localId: number, operationId: string) => createMpOAuthProvider(async (url, init) => {
    // A per-operation transport also guards /users/me after refresh retention; no shared mutable context.
    if (!await authorize(localId, operationId)) throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
    return transport(url, init);
  }, 5000, { redirectUri: config.redirectUri, sandboxOnly: config.localSandbox });
  // Refresh and /users/me retain the authority of their own purpose, never a shared mutable phase.
  const recoveryResolver=createFinancialCredentialResolver(input.db,cipher,config,provider(authorizeRecovery),()=>false,authorizeRecovery,rolloutEnv);
  const creationResolver=createFinancialCredentialResolver(input.db,cipher,config,provider(authorizePrepared),creationReady,authorizePrepared,rolloutEnv);
  const resolver={resolveForCreation:creationResolver.resolveForCreation,resolveForReconciliation:recoveryResolver.resolveForReconciliation,
    resolveForInspection:recoveryResolver.resolveForInspection};
  async function check(credential: FinancialCredential) {
    if ((credential.purpose === 'creation' && !creationReady())
       || !matchesFinancialScope({applicationId:scope.applicationId,environment:scope.environment,local:scope.local}, {
       local_id: credential.localId, application_id: credential.applicationId,
      environment: credential.environment, binding_id: credential.bindingId, seller_id: credential.sellerId })
       || !(credential.purpose==='creation'
         ? await authorizeCreation(credential.localId,credential.operationId,'creation_dispatch')
         : await authorizeRecovery(credential.localId,credential.operationId))) throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
  }
  const diagnostics=createFinancialDiagnostics(input.db);
  const gateway = createOrdersGateway(transport, 5000, check, diagnostics,
    { allowLocalTestPayload: policy.profile === 'local_test' && policy.creationEnabled,
      ...(policy.profile==='production_pilot'?{payloadProfile:'production_pilot' as const}:{}) });
  const dispatcher = createPetOrderDispatcher(input.db, resolver, gateway, creationReady,diagnostics,
    policy.profile==='production_pilot'?policy.pilot:undefined);
  // Existing exposure must remain recoverable with creation OFF; recovery must never create a prepared Order.
  const recoveryDispatcher=policy.profile==='production_pilot'
    ? {dispatchCreation:async()=>({status:'disabled'})}:dispatcher;
  const reconciler = createPetOrderReconciler({ db: input.db, resolver, gateway, dispatcher:recoveryDispatcher, scope,diagnostics,rolloutEnv });
  // Do not expose credentials, the unguarded gateway or a readiness override.
  const reconcileLocalOperation = async (operationId:string) => {
    if(policy.profile!=='local_test'||!scope.local)return {status:'disabled' as const};
    return reconciler.runOperation(scope.local.localId,operationId);
  };
  return { dispatcher, reconciler, reconcileLocalOperation,inspectLocalOperation };
}

/** 3A historical authority, independent of new admissions. */
export function createPetHistoricalRecoveryRuntime(input: {
  db: Database; scope: HistoricalRecoveryScope; executionEnabled?: boolean;
  config: MpOAuthRuntimeConfig; cipher: CredentialCipher; fetchImpl: typeof fetch;
  oauthScope?:CommercialOAuthScope;
}) {
  if (input.executionEnabled !== true) return null;
  const {db,cipher,fetchImpl,oauthScope}=input;
  const config=Object.freeze({...input.config});
  const scope=Object.freeze({...input.scope});
  if (!isHistoricalRecoveryScope(scope) || scope.applicationId!==config.clientId || scope.environment!==config.environment
    || (oauthScope&&(scope.recoveryLocalId!==oauthScope.localId||scope.applicationId!==oauthScope.applicationId||scope.environment!==oauthScope.environment))) {
    throw new PetFinancialConfigurationError();
  }
  const filter=financialScopeFilter(scope);
  const classified=Boolean(orderAuthorityGates(scope));
  async function authorized(reader: Pick<Database,'query'>, localId:number, operationId:string,
    remote:boolean, credential?:FinancialCredential) {
    if (!validId(localId) || !OPERATION_ID.test(operationId)) return false;
    const [rows]=await reader.query<(RowDataPacket & PersistedOrderContract)[]>(`SELECT o.id${classified?`,${ORDER_CONTRACT_COLUMNS}`:''} FROM pet_booking_operations o
      WHERE o.id=? AND o.local_id=? AND ${filter.sql}
      ${oauthScope?`AND o.seller_id=? AND EXISTS(SELECT 1 FROM locales l WHERE l.id=o.local_id AND l.slug=?)`:''}
      ${remote?"AND o.claim_action IN ('get','search','cancel') AND o.claim_expires_at>UTC_TIMESTAMP(3)":''}
      ${credential?'AND o.account_id=? AND o.binding_id=? AND o.seller_id=?':''}
       ${credential&&(oauthScope||classified)?`AND EXISTS(SELECT 1 FROM mp_oauth_accounts a WHERE a.id=o.account_id
        AND a.application_id=o.application_id AND a.environment=o.environment AND a.credential_revision=?
        AND a.credential_state='ready' AND a.expires_at>UTC_TIMESTAMP(3)
        AND NOT EXISTS(SELECT 1 FROM mp_oauth_operations o WHERE ${impactForAccount}))`:''}`,
      [operationId,localId,...filter.values,...(oauthScope?[oauthScope.sellerId,oauthScope.slug]:[]),
         ...(credential?[credential.accountId,credential.bindingId,credential.sellerId]:[]),...(credential&&(oauthScope||classified)?[credential.credentialRevision]:[])]);
    return rows.length===1&&permitsOrderAuthority(scope,rows[0]);
  }
  const authorize=(localId:number,operationId:string)=>authorized(db,localId,operationId,true);
  const provider=(localId:number,operationId:string)=>createMpOAuthProvider(async (url,init)=>{
    if (!await authorize(localId,operationId)) throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
    return fetchImpl(url,init);
  },5000,{redirectUri:config.redirectUri,sandboxOnly:config.localSandbox});
  const resolver=createFinancialCredentialResolver(db,cipher,config,provider,()=>false,authorize,undefined,
     (connection,context:FinancialOAuthContext)=>authorized(connection,context.localId,context.financialOperationId,false),oauthScope);
  const diagnostics=createFinancialDiagnostics(db);
  const gateway=createOrdersGateway(fetchImpl,5000,async credential=>{
    if(credential.purpose!=='reconciliation'||credential.applicationId!==scope.applicationId||credential.environment!==scope.environment
      ||!await authorized(db,credential.localId,credential.operationId,true,credential))throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
    if(oauthScope)await assertExclusiveOAuthSeller(db,oauthScope,credential.sellerId,false).catch(()=>{
      throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
    });
   },diagnostics,{onAccessRejected:oauthScope||classified?commercialAccessRejection(db,oauthScope??scope):undefined});
  const reconciler=createPetOrderReconciler({db,scope,resolver,gateway,diagnostics,
    dispatcher:{dispatchCreation:async()=>({status:'disabled'})}});
  return {scope,reconciler};
}
