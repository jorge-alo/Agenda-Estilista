import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { authorizeFinancialOrigin } from '../../mercadopago/oauth/oauth.financial-authority';
import type { FinancialCredential, FinancialCredentialResolver } from './credentials';
import { orderPayloadHash, OrdersGatewayError, financialEvidenceObject, checkoutAlreadyBlocked,
  isAwaitingPayerObservation,isCommercialOrderPayload,isProductionPilotOrderPayload,withInitialNavigation,
  type InitialNavigationHistory,type OrderSnapshot, type OrdersGateway } from './orders.gateway';
import type { FinancialDiagnostics } from './financial.diagnostics';
import type { ProductionPilotContract } from './financial.policy';
import { assertProductionPilotDispatch, productionPilotCreationAllowed } from './productionPilot.admission';
import { safeCheckoutUrl } from './receipt';
import { inspectEvidence, retainEvidence } from './orders.evidence';
import { preserveJournalRetryAfter, preserveLateRetryAfter, prioritizeReconcile, reconcileFailureClock } from './orders.schedule';

type Database = Pick<Pool, 'query' | 'getConnection'>;
type DispatchResult = { status: 'disabled' | 'not_admitted' | 'already_admitted' | 'ready' | 'uncertain'; code?: string };
export type CommercialDispatchAuthority = (reader: Pick<Database,'query'>, localId: number, operationId: string,
  phase: 'prepared'|'sending'|'historical', credential?: FinancialCredential) => Promise<boolean>;
interface Operation extends RowDataPacket,InitialNavigationHistory {
  turno_id: number; amount: string; external_reference: string; mp_idempotency_key: string;
  order_payload: string; order_payload_hash: Buffer; account_id: number; binding_id: number; seller_id: string;
  application_id: string; environment: string; create_admitted_at: unknown; order_id: string | null;
  claim_id: string | null; checkout_state: string; requires_review: number; live: number;
}
async function locked<T>(db: Database, localId: number, operationId: string,
  action: (connection: PoolConnection, row: Operation) => Promise<T>): Promise<T> {
  const connection = await db.getConnection();
  try {
    await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await connection.beginTransaction();
    const [locals] = await connection.query<RowDataPacket[]>(
      "SELECT id FROM locales WHERE id=? AND business_type='PET_GROOMING' FOR UPDATE", [localId]);
    if (locals.length !== 1) throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
    const [refs] = await connection.query<RowDataPacket[]>(
      'SELECT turno_id FROM pet_booking_operations WHERE id=? AND local_id=?', [operationId, localId]);
    if (refs.length !== 1) throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
    await connection.query('SELECT id FROM turnos WHERE id=? AND local_id=? FOR UPDATE', [refs[0].turno_id, localId]);
    const [rows] = await connection.query<Operation[]>(`SELECT o.*,0 AS live FROM pet_booking_operations o
      WHERE o.id=? AND o.local_id=? AND o.deposit_required=1 FOR UPDATE`, [operationId, localId]);
    if (rows.length !== 1) throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
    const result = await action(connection, rows[0]);
    await connection.commit();
    return result;
  } catch (error) { try { await connection.rollback(); } catch { /* No raw DB error escapes. */ }
    throw error instanceof OrdersGatewayError ? error : new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
  } finally { connection.release(); }
}
function matches(row: Operation, credential: FinancialCredential) {
  return row.account_id === credential.accountId && row.binding_id === credential.bindingId
    && row.seller_id === credential.sellerId && row.application_id === credential.applicationId && row.environment === credential.environment;
}
function commercialPayload(row: Pick<Operation,'external_reference'|'amount'|'order_payload'|'order_payload_hash'>) {
  return isCommercialOrderPayload({ externalReference:row.external_reference,amount:row.amount,
    payload:row.order_payload,payloadHash:row.order_payload_hash });
}

/** No runtime registration: pilot_compatible stays unchanged. Only explicit injected readiness can admit. */
export function createPetOrderDispatcher(db: Database, resolver: FinancialCredentialResolver, gateway: OrdersGateway,
  creationReady: () => boolean = () => false,diagnostics?:FinancialDiagnostics,pilot?:ProductionPilotContract,
  commercial?:CommercialDispatchAuthority) {
  if (pilot && commercial) throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
  const creationPilot=pilot?Object.freeze({...pilot}):undefined;
  async function rejectPrepared(localId:number,id:string):Promise<boolean>{
    if(!creationPilot||localId!==creationPilot.localId)return false;
    return locked(db,localId,id,async(connection,row)=>{
      if(commercialPayload(row)||row.create_admitted_at!==null||row.checkout_state!=='prepared'||row.application_id!==creationPilot.applicationId
        ||row.environment!=='production'||row.binding_id!==creationPilot.bindingId||row.seller_id!==creationPilot.sellerId
        ||row.cliente_original_id!==creationPilot.clienteId||row.amount!==creationPilot.amount||row.order_id!==null||row.claim_id!==null
        ||row.requires_review!==0||row.payment_state!=='none'||row.accredited_amount!=='0.00'||row.refunded_amount!=='0.00'
        ||row.financial_evidence!==null)return false;
      await connection.query(`UPDATE pet_booking_operations SET checkout_state='rejected',checkout_url=NULL,
        last_error_code='PET_INTEGRATION_UNAVAILABLE',next_reconcile_at=NULL,updated_at=UTC_TIMESTAMP(3),version=version+1
        WHERE id=? AND local_id=? AND create_admitted_at IS NULL`,[id,localId]);return true;
    });
  }
  return { async dispatchCreation(localId: number, operationId: string): Promise<DispatchResult> {
    if (!creationReady()) return { status: 'disabled' };
    let credential: FinancialCredential;
    const claimId = randomUUID();
    let admitted: Operation;
    let received:OrderSnapshot|undefined;
    try {
      const [existing] = await db.query<Operation[]>(`SELECT o.create_admitted_at,o.external_reference,o.amount,o.order_payload,o.order_payload_hash FROM pet_booking_operations o
        JOIN locales l ON l.id=o.local_id WHERE o.id=? AND o.local_id=? AND o.deposit_required=1
        AND l.business_type='PET_GROOMING'`, [operationId, localId]);
      if (existing.length !== 1) return { status: 'not_admitted' };
      if (existing[0].create_admitted_at !== null) return { status: 'already_admitted' };
      if (commercialPayload(existing[0]) !== Boolean(commercial)) return { status: 'not_admitted' };
      if (commercial && !await commercial(db,localId,operationId,'prepared')) return { status: 'not_admitted' };
      if(creationPilot&&!await productionPilotCreationAllowed(db,creationPilot,localId,operationId,'creation_credentials'))return {status:'not_admitted'};
      if(!creationReady())return {status:'not_admitted'};
      const resolved = commercial ? await resolver.resolveForCreation(localId,operationId,false)
        : await resolver.resolveForCreation(localId, operationId);
      if (!resolved.available) {await rejectPrepared(localId,operationId);return { status: 'not_admitted', code: resolved.code };}
      credential = resolved.credential;
      admitted = await locked(db, localId, operationId, async (connection, row) => {
        if (!creationReady() || commercialPayload(row)!==Boolean(commercial) || !matches(row, credential) || credential.localId !== localId || credential.operationId !== operationId
          || credential.purpose !== 'creation' || row.create_admitted_at !== null || row.order_id !== null
          || row.claim_id !== null || row.checkout_state !== 'prepared' || row.requires_review !== 0
          || !Buffer.isBuffer(row.order_payload_hash) || !orderPayloadHash(row.order_payload).equals(row.order_payload_hash)) {
          throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
        }
        await authorizeFinancialOrigin(connection, { principal: 'pet_financial_operation', userId: null, localId,
          financialOperationId: operationId, purpose: 'creation', applicationId: credential.applicationId, environment: credential.environment });
        // Preserve OAuth op -> account lock order; no global gate for an unrelated ready seller.
        const [impact] = await connection.query<RowDataPacket[]>(`SELECT id FROM mp_oauth_operations
          WHERE application_id=? AND environment=? AND impact_scope='seller' AND affected_seller_id=? FOR SHARE`,
          [credential.applicationId, credential.environment, credential.sellerId]);
        if (impact.length) throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
        const [account] = await connection.query<RowDataPacket[]>(`SELECT a.credential_revision,
          DATE_FORMAT(a.expires_at,'%Y-%m-%d %H:%i:%s.%f') AS expires,a.scopes FROM mp_oauth_accounts a
          JOIN mp_oauth_bindings b ON b.account_id=a.id AND b.application_id=a.application_id AND b.environment=a.environment
          WHERE a.id=? AND b.id=? AND b.local_id=? AND a.application_id=? AND a.environment=? AND a.seller_id=?
            AND a.credential_state='ready' AND b.disconnected_at IS NULL FOR SHARE`,
          [credential.accountId, credential.bindingId, localId, credential.applicationId, credential.environment, credential.sellerId]);
        if (account.length !== 1 || account[0].credential_revision !== credential.credentialRevision
          || !['read','write','offline_access'].every(scope => String(account[0].scopes).split(' ').includes(scope))) {
          throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
        }
        if(creationPilot){
          if(!isProductionPilotOrderPayload({externalReference:row.external_reference,amount:row.amount,
            payload:row.order_payload,payloadHash:row.order_payload_hash}))throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
          await assertProductionPilotDispatch(connection,creationPilot,localId,operationId);
        }
        if(commercial&&!await commercial(connection,localId,operationId,'prepared',credential)){
          throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
        }
        // Re-read DB clock after every lock/guard. Never admit known-expired hold/credential.
        if (!creationReady()) throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
        const [updated] = await connection.query<ResultSetHeader>(`UPDATE pet_booking_operations SET
          create_admitted_at=UTC_TIMESTAMP(3),checkout_state='dispatched',credential_revision_used=?,claim_id=?,
          claim_action='create',claim_expires_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)),last_attempt_at=UTC_TIMESTAMP(3),
          next_reconcile_at=TIMESTAMPADD(SECOND,10,UTC_TIMESTAMP(3)),reconcile_generation=reconcile_generation+1,
          updated_at=UTC_TIMESTAMP(3),version=version+1 WHERE id=? AND local_id=? AND create_admitted_at IS NULL
          AND expires_at>UTC_TIMESTAMP(3) AND CAST(? AS DATETIME(3))>UTC_TIMESTAMP(3)`,
          [credential.credentialRevision, claimId, operationId, localId, account[0].expires]);
        if (updated.affectedRows !== 1) throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
        return row;
      });
    } catch {
      try{if(await rejectPrepared(localId,operationId))return {status:'not_admitted',code:'PET_ORDER_UNAVAILABLE'};}catch{/* Durable operation remains. */}
      return { status: 'uncertain', code: 'PET_ORDER_UNAVAILABLE' };
    }
    // A lost commit ACK above never reaches HTTP. No cleanup can erase the admission marker.
    try {
      if (!creationReady()) throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
      const [send] = await db.query<RowDataPacket[]>(`SELECT o.id FROM pet_booking_operations o
        JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id WHERE o.id=? AND o.local_id=?
        AND o.claim_id=? AND o.claim_action='create' AND o.claim_expires_at>UTC_TIMESTAMP(3)
        AND o.expires_at>UTC_TIMESTAMP(3) AND t.estado='pendiente_pago'`, [operationId, localId, claimId]);
      if (send.length !== 1) throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
      if(creationPilot&&!await productionPilotCreationAllowed(db,creationPilot,localId,operationId,'creation_dispatch',claimId)){
        throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
      }
      if(!creationReady())throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
      const result = await gateway.create(credential, { externalReference: admitted.external_reference, amount: admitted.amount,
        payload: admitted.order_payload, payloadHash: admitted.order_payload_hash }, admitted.mp_idempotency_key);
      received=result;
      const ready = await associate(db, localId, operationId, credential, claimId, result,creationPilot,commercial);
      if(result.diagnosticAttemptId)await diagnostics?.association(credential,result.diagnosticAttemptId,'associated').catch(()=>undefined);
      return { status: ready ? 'ready' : 'uncertain' };
    } catch (error) {
      if(received?.diagnosticAttemptId)await diagnostics?.association(credential,received.diagnosticAttemptId,'association_failed').catch(()=>undefined);
      const safe = error instanceof OrdersGatewayError ? error : new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
      let code=safe.code;
      try {
        await locked(db, localId, operationId, async (connection, row) => {
          if (!matches(row, credential)) return;
          if (commercial && !await commercial(connection,localId,operationId,'historical',credential)) return;
          const lostClaim=row.claim_id!==claimId;
          if(lostClaim)await preserveLateRetryAfter(connection,localId,operationId,safe.retryAfterMs??0,
            'create',credential.credentialRevision);
          await preserveJournalRetryAfter(connection,localId,operationId,lostClaim&&row.claim_id!==null,lostClaim);
          if(received&&row.order_id!==null&&received.id!==row.order_id)code='PET_ORDER_IDENTITY_MISMATCH';
          // Only an already-associated B1 response can contribute facts after association rollback.
          if(code!=='PET_ORDER_IDENTITY_MISMATCH'&&received?.id===row.order_id&&isB1Operation(row)){
            const inspected=inspectEvidence(row,received),block=!isAwaitingPayerObservation(received);
            if(block||inspected.hasNewFacts){
              const evidence=retainEvidence(inspected);
              await connection.query(`UPDATE pet_booking_operations SET financial_evidence=CAST(? AS JSON),
                checkout_url=IF(?,NULL,checkout_url),checkout_state=IF(?,'rejected',checkout_state),
                next_reconcile_at=${prioritizeReconcile},reconcile_generation=reconcile_generation+1,
                version=version+1,updated_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,
                [block?withInitialNavigation(evidence,true):evidence,block,block,operationId,localId]);
            }
          }
          if(row.claim_id!==claimId)return;
          await connection.query(`UPDATE pet_booking_operations SET
            checkout_state=IF(order_id IS NULL AND checkout_state='dispatched','uncertain',checkout_state),
             claim_id=NULL,claim_action=NULL,claim_expires_at=NULL,
             next_reconcile_at=GREATEST(${prioritizeReconcile},TIMESTAMPADD(MICROSECOND,?,${reconcileFailureClock})),
             last_attempt_at=${reconcileFailureClock},last_error_code=?,reconcile_generation=reconcile_generation+1,
            updated_at=UTC_TIMESTAMP(3),version=version+1
            WHERE id=? AND local_id=? AND claim_id=?`,
             [Math.max(15000, safe.retryAfterMs ?? 0) * 1000,code,operationId,localId,claimId]);
        });
      } catch { /* Persisted admission/due survive; no second POST, no raw errors or secrets. */ }
      return { status: 'uncertain', code };
    }
  } };
}

function isB1Operation(row:Operation):boolean{
  const marker=financialEvidenceObject(row.financial_evidence)?.initialNavigation;
  return row.environment==='production'&&(marker==='blocked'||marker==='awaiting_payer'||isProductionPilotOrderPayload({
    externalReference:row.external_reference,amount:row.amount,payload:row.order_payload,payloadHash:row.order_payload_hash}));
}

async function associate(db: Database, localId: number, operationId: string, credential: FinancialCredential,
  claimId: string, result: OrderSnapshot,pilot?:ProductionPilotContract,commercial?:CommercialDispatchAuthority): Promise<boolean> {
  return locked(db, localId, operationId, async (connection, row) => {
    if (!matches(row, credential) || !row.create_admitted_at || result.externalReference !== row.external_reference
      || result.applicationId !== row.application_id || result.sellerId !== row.seller_id
      || (row.order_id !== null && row.order_id !== result.id)) throw new OrdersGatewayError('PET_ORDER_IDENTITY_MISMATCH');
    if (commercial && !await commercial(connection,localId,operationId,'historical',credential)) {
      throw new OrdersGatewayError('PET_ORDER_IDENTITY_MISMATCH');
    }
    await preserveJournalRetryAfter(connection,localId,operationId);
    const [time] = await connection.query<RowDataPacket[]>(`SELECT (t.estado='pendiente_pago' AND o.expires_at>UTC_TIMESTAMP(3)
      AND t.pet_deposit_expires_at=o.expires_at AND o.requires_review=0 AND o.cancellation_reason IS NULL) AS live
      FROM pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
      WHERE o.id=? AND o.local_id=?`, [operationId, localId]);
    const b1=isB1Operation(row),blocked=b1&&(checkoutAlreadyBlocked(row)||!isAwaitingPayerObservation(result));
    if(row.claim_id!==claimId&&(commercial||(b1&&isAwaitingPayerObservation(result)))){
      // Identity only: a late CREATE cannot publish, replace or erase the link.
      if(row.order_id===null)await connection.query(blocked?`UPDATE pet_booking_operations SET order_id=?,
        updated_at=UTC_TIMESTAMP(3),version=version+1 WHERE id=? AND local_id=?`:`UPDATE pet_booking_operations SET order_id=?,next_reconcile_at=${prioritizeReconcile},
        reconcile_generation=reconcile_generation+1,updated_at=UTC_TIMESTAMP(3),version=version+1 WHERE id=? AND local_id=?`,[result.id,operationId,localId]);
      return false;
    }
    const inspected=b1?inspectEvidence(row,result):null;
    const evidence=inspected?withInitialNavigation(retainEvidence(inspected),blocked):null;
    const url=result.checkoutUrl??(b1&&row.order_id===result.id?safeCheckoutUrl(row.checkout_url):null);
    const ready = time[0]?.live === 1 && url !== null && ['dispatched','uncertain','ready'].includes(row.checkout_state)
       && (!commercial || isAwaitingPayerObservation(result))
      &&(!b1||(!blocked&&Boolean(pilot)&&isProductionPilotOrderPayload({externalReference:row.external_reference,
        amount:row.amount,payload:row.order_payload,payloadHash:row.order_payload_hash})));
    await connection.query(`UPDATE pet_booking_operations SET order_id=COALESCE(order_id,?),
      checkout_url=IF(?,?,IF(?,NULL,checkout_url)),checkout_state=COALESCE(?,checkout_state),
      provider_status=COALESCE(provider_status,?),provider_status_detail=COALESCE(provider_status_detail,?),
      claim_action=IF(claim_id=?,NULL,claim_action),claim_expires_at=IF(claim_id=?,NULL,claim_expires_at),
       claim_id=IF(claim_id=?,NULL,claim_id),next_reconcile_at=${prioritizeReconcile},
      reconcile_generation=reconcile_generation+1,updated_at=UTC_TIMESTAMP(3),version=version+1
      ${evidence!==null?',financial_evidence=CAST(? AS JSON)':''}
      WHERE id=? AND local_id=?`, [result.id,ready,url,blocked||!b1,ready?'ready':blocked?'rejected':b1&&row.checkout_state==='dispatched'?'uncertain':null,result.status,result.statusDetail,
      claimId,claimId,claimId,...(evidence!==null?[evidence]:[]),operationId,localId]);
    // A creation response can retain facts, but cannot apply money or change the booking state.
    return ready;
  });
}
