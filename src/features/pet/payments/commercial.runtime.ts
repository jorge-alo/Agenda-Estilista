import type { RowDataPacket } from 'mysql2/promise';
import { Router } from 'express';
import { pool as db } from '../../../config/db';
import { authMiddleware } from '../../../middlewares/auth.middleware';
import { requirePetBusiness } from '../../../middlewares/requirePetBusiness';
import type { CredentialCipher } from '../../mercadopago/oauth/credentialCipher';
import type { MpOAuthRuntimeConfig } from '../../mercadopago/oauth/oauth.service';
import { impactForAccount } from '../../mercadopago/oauth/oauth.store';
import { assertExclusiveOAuthSeller, type CommercialOAuthScope } from '../../mercadopago/oauth/oauth.rollout';
import { createCommercialPublicBookingRouter } from '../publicBooking/publicBooking.routes';
import { createPetDepositSettingsRouter } from './settings.routes';
import { createCommercialPolicy, type CommercialBooking } from './commercial.policy';
import { financialScopeFilter, historicalRecoveryScope, PetFinancialConfigurationError, type HistoricalRecoveryScope } from './financial.policy';
import { commercialAccessRejection, createFinancialCredentialResolver } from './credentials';
import { createFinancialDiagnostics } from './financial.diagnostics';
import { createPetOrderDispatcher, type CommercialDispatchAuthority } from './orders.dispatch';
import { buildCommercialOrderPayload, createOrdersGateway, orderPayloadHash, OrdersGatewayError } from './orders.gateway';
import { ORDER_CONTRACT_COLUMNS, resolveOrderAuthority, type PersistedOrderContract } from './orders.authority';
import type { PetCommercialAvailability } from '../shared/commercialAvailability';

/** Explicit composition only. Neither bootstrap nor an environment profile selects it. */
export function createPetCommercialRuntime(input: {
  config: MpOAuthRuntimeConfig; cipher: CredentialCipher; fetchImpl: typeof fetch;
  history?: HistoricalRecoveryScope;
  admissionEnabled?: boolean; executionEnabled?: boolean; rolloutLocalIds?: readonly number[];
  oauthScope?:CommercialOAuthScope;
  availability?:PetCommercialAvailability;
}) {
  const {cipher,fetchImpl,oauthScope} = input;
  const config = Object.freeze({...input.config});
  const history = input.history ?? historicalRecoveryScope(config.clientId,config.environment);
  if (history.applicationId!==config.clientId || history.environment!==config.environment) throw new PetFinancialConfigurationError();
  const policy = createCommercialPolicy({...input, history, frontendOrigin:config.frontendUrl});
  const historical = financialScopeFilter(history);
  const authorize: CommercialDispatchAuthority = async (reader,localId,id,phase,credential) => {
    if (credential && (credential.localId!==localId || credential.operationId!==id || credential.purpose!=='creation'
      || credential.applicationId!==history.applicationId || credential.environment!==history.environment)) return false;
    const identity = credential ? ' AND o.account_id=? AND o.binding_id=? AND o.seller_id=?' : '';
    const values = credential ? [credential.accountId,credential.bindingId,credential.sellerId] : [];
    if (phase==='historical') {
      const [rows] = await reader.query<(RowDataPacket & PersistedOrderContract)[]>(`SELECT o.id,${ORDER_CONTRACT_COLUMNS} FROM pet_booking_operations o
        WHERE o.id=? AND o.local_id=? AND ${historical.sql}${identity}`,[id,localId,...historical.values,...values]);
      return rows.length===1&&resolveOrderAuthority(rows[0])==='commercial';
    }
    if (!await policy.permits(reader,localId)) return false;
    const [rows] = await reader.query<RowDataPacket[]>(`SELECT l.slug,o.amount,o.seller_id,o.order_payload,o.order_payload_hash
      FROM pet_booking_operations o JOIN locales l ON l.id=o.local_id
      JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
      JOIN mp_oauth_bindings b ON b.id=o.binding_id AND b.local_id=o.local_id AND b.account_id=o.account_id
        AND b.application_id=o.application_id AND b.environment=o.environment AND b.disconnected_at IS NULL
      JOIN mp_oauth_accounts a ON a.id=b.account_id AND a.application_id=b.application_id AND a.environment=b.environment
        AND a.seller_id=o.seller_id
      WHERE o.id=? AND o.local_id=? AND o.application_id=? AND o.environment=? AND o.deposit_required=1
        AND o.currency='ARS' AND o.external_reference=o.id AND o.expires_at>UTC_TIMESTAMP(3)
        AND l.business_type='PET_GROOMING' AND l.activo=1 AND l.pet_deposit_enabled=1 AND l.pet_deposit_amount=o.amount
        ${oauthScope?'AND l.slug=? AND a.seller_id=?':''}
        AND a.credential_state='ready' AND a.expires_at>UTC_TIMESTAMP(3)
        AND LOCATE(' read ',CONCAT(' ',a.scopes,' '))>0 AND LOCATE(' write ',CONCAT(' ',a.scopes,' '))>0
        AND LOCATE(' offline_access ',CONCAT(' ',a.scopes,' '))>0
        AND NOT EXISTS (SELECT 1 FROM mp_oauth_bindings other WHERE other.account_id=a.id AND other.local_id<>b.local_id)
        AND NOT EXISTS (SELECT 1 FROM mp_oauth_operations o WHERE ${impactForAccount})
        AND t.estado='pendiente_pago' AND t.mascota_id IS NOT NULL AND t.estilista_id IS NULL
        AND t.pet_deposit_expires_at=o.expires_at AND o.cancellation_reason IS NULL AND o.order_id IS NULL
        AND o.requires_review=0 AND o.payment_state='none' AND o.financial_evidence IS NULL
        AND ${phase==='prepared'?"o.create_admitted_at IS NULL AND o.checkout_state='prepared' AND o.claim_id IS NULL"
          :"o.create_admitted_at IS NOT NULL AND o.checkout_state='dispatched' AND o.claim_action='create' AND o.claim_id IS NOT NULL AND o.claim_expires_at>UTC_TIMESTAMP(3)"}
        ${identity}${credential?' AND a.credential_revision=?':''}${phase==='sending'?' AND o.credential_revision_used=?':''}`,
    [id,localId,history.applicationId,history.environment,...(oauthScope?[oauthScope.slug,oauthScope.sellerId]:[]),...values,...(credential?[credential.credentialRevision]:[]),
      ...(phase==='sending'?[credential?.credentialRevision??-1]:[])]);
    if (rows.length!==1) return false;
    const row=rows[0];
    try {
      if(oauthScope||input.availability)await assertExclusiveOAuthSeller(reader,{localId,
        applicationId:history.applicationId,environment:history.environment},row.seller_id,false);
      const payload=buildCommercialOrderPayload({operationId:id,amount:row.amount,slug:row.slug,frontendOrigin:config.frontendUrl});
      return row.order_payload===payload&&Buffer.isBuffer(row.order_payload_hash)&&row.order_payload_hash.equals(orderPayloadHash(payload));
    } catch { return false; }
  };
  const resolver = createFinancialCredentialResolver(db,cipher,config,{
    exchangeAuthorizationCode: async () => { throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE'); },
  },()=>true,(localId,id)=>authorize(db,localId,id,'prepared'),undefined,undefined,oauthScope);
  const diagnostics = createFinancialDiagnostics(db);
  const gateway = createOrdersGateway(fetchImpl,5000,async credential=>{
    if (!await authorize(db,credential.localId,credential.operationId,'sending',credential)) {
      throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
    }
  },diagnostics,{payloadProfile:'commercial',onAccessRejected:oauthScope||input.availability?commercialAccessRejection(db,oauthScope??history):undefined});
  const dispatcher = createPetOrderDispatcher(db,resolver,gateway,()=>true,diagnostics,undefined,authorize);
  const commercial: CommercialBooking = Object.freeze({policy, dispatchNew:async(localId:number,id:string)=>
    await policy.permits(db,localId) ? dispatcher.dispatchCreation(localId,id) : {status:'disabled'}});
  const settingsRouter=Router();
  settingsRouter.use('/payments/settings',authMiddleware,requirePetBusiness);
  settingsRouter.use(createPetDepositSettingsRouter(policy));
  return { commercial, publicBookingRouter:createCommercialPublicBookingRouter(commercial), settingsRouter };
}
