import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { authorizeFinancialOrigin } from '../../mercadopago/oauth/oauth.financial-authority';
import type { FinancialCredential, FinancialCredentialResolver } from './credentials';
import { orderPayloadHash, OrdersGatewayError, boundedOrderObservation, financialEvidenceObject, initialNavigationHistoryAllows,
  isAwaitingPayerObservation,isProductionPilotOrderPayload,withInitialNavigation,
  type InitialNavigationHistory,type OrderSnapshot, type OrdersGateway } from './orders.gateway';
import type { FinancialAttempt,FinancialDiagnostics } from './financial.diagnostics';
import type { PilotPaymentMethod,ProductionPilotContract } from './financial.policy';
import { assertProductionPilotDispatch, productionPilotCreationAllowed } from './productionPilot.admission';

type Database = Pick<Pool, 'query' | 'getConnection'>;
type DispatchResult = { status: 'disabled' | 'not_admitted' | 'already_admitted' | 'ready' | 'uncertain'; code?: string };
export interface ProductionCreationPreflight {
  readonly method:PilotPaymentMethod;
  readonly allowAccountMoneyCatalogueAbsence?:boolean;
  read(credential:FinancialCredential,method:PilotPaymentMethod,amount:string,attempt:FinancialAttempt,allowAbsence?:boolean):Promise<void>;
}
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

/** No runtime registration: pilot_compatible stays unchanged. Only explicit injected readiness can admit. */
export function createPetOrderDispatcher(db: Database, resolver: FinancialCredentialResolver, gateway: OrdersGateway,
  creationReady: () => boolean = () => false,diagnostics?:FinancialDiagnostics,pilot?:ProductionPilotContract,preflight?:ProductionCreationPreflight) {
  const creationPilot=pilot?Object.freeze({...pilot}):undefined;
  const selectedPreflight=preflight?Object.freeze({...preflight,method:Object.freeze({...preflight.method})}):undefined;
  async function rejectPrepared(localId:number,id:string):Promise<boolean>{
    if(!selectedPreflight||!creationPilot||localId!==creationPilot.localId)return false;
    return locked(db,localId,id,async(connection,row)=>{
      if(row.create_admitted_at!==null||row.checkout_state!=='prepared'||row.application_id!==creationPilot.applicationId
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
    let preflight:{attempt:FinancialAttempt;payloadHash:Buffer}|undefined;
    try {
      const [existing] = await db.query<RowDataPacket[]>(`SELECT o.create_admitted_at FROM pet_booking_operations o
        JOIN locales l ON l.id=o.local_id WHERE o.id=? AND o.local_id=? AND o.deposit_required=1
        AND l.business_type='PET_GROOMING'`, [operationId, localId]);
      if (existing.length !== 1) return { status: 'not_admitted' };
      if (existing[0].create_admitted_at !== null) return { status: 'already_admitted' };
      if(creationPilot&&!await productionPilotCreationAllowed(db,creationPilot,localId,operationId,'creation_credentials'))return {status:'not_admitted'};
      if(!creationReady())return {status:'not_admitted'};
      const resolved = await resolver.resolveForCreation(localId, operationId);
      if (!resolved.available) {await rejectPrepared(localId,operationId);return { status: 'not_admitted', code: resolved.code };}
      credential = resolved.credential;
      if(selectedPreflight){
        if(!creationPilot||!diagnostics)throw new OrdersGatewayError('PET_ORDER_DIAGNOSTIC_UNAVAILABLE');
        preflight=await locked(db,localId,operationId,async(connection,row)=>{
          if(!creationReady()||!matches(row,credential)||!isProductionPilotOrderPayload({externalReference:row.external_reference,
            amount:row.amount,payload:row.order_payload,payloadHash:row.order_payload_hash}))throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
          await assertProductionPilotDispatch(connection,creationPilot,localId,operationId);
          const [pins]=await connection.query<RowDataPacket[]>(`SELECT facts,payload_hash FROM pet_financial_attempt_events
            WHERE local_id=? AND operation_id=? AND kind='get' AND phase='started'
              AND JSON_UNQUOTE(JSON_EXTRACT(facts,'$.stage'))='payment_method_selection' LIMIT 2`,[localId,operationId]);
          const pin=pins.length===1?financialEvidenceObject(pins[0].facts):null;
          if(!pin||pin.selectedMethodId!==selectedPreflight.method.id||pin.selectedMethodType!==selectedPreflight.method.type
            ||!Buffer.isBuffer(pins[0].payload_hash)||!pins[0].payload_hash.equals(row.order_payload_hash))throw new OrdersGatewayError('PET_ORDER_INVALID_PAYLOAD');
          const attempt=await diagnostics.start(credential,'get',{reader:connection,facts:{stage:'payment_methods',
            selectedMethodId:selectedPreflight.method.id,selectedMethodType:selectedPreflight.method.type}});
          return {attempt,payloadHash:Buffer.from(row.order_payload_hash)};
        });
        if(!creationReady())throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
        await selectedPreflight.read(credential,selectedPreflight.method,creationPilot.amount,preflight.attempt,
          selectedPreflight.allowAccountMoneyCatalogueAbsence);
      }
      admitted = await locked(db, localId, operationId, async (connection, row) => {
        if (!creationReady() || !matches(row, credential) || credential.localId !== localId || credential.operationId !== operationId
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
        if(creationPilot)await assertProductionPilotDispatch(connection,creationPilot,localId,operationId);
        if(selectedPreflight){
          if(!preflight||!preflight.payloadHash.equals(row.order_payload_hash))throw new OrdersGatewayError('PET_ORDER_DIAGNOSTIC_UNAVAILABLE');
          const [events]=await connection.query<RowDataPacket[]>(`SELECT facts,payload_hash,credential_revision FROM pet_financial_attempt_events
            WHERE attempt_id=? AND local_id=? AND operation_id=? AND kind='get' AND phase='result'`,[preflight.attempt.id,localId,operationId]);
          const result=events.length===1?financialEvidenceObject(events[0].facts):null;
          const strict=result?.methodActive===true&&result.amountWithinLimits===true
            &&result.catalogueConclusion===undefined&&result.catalogueDecision===undefined;
          const experimental=selectedPreflight.allowAccountMoneyCatalogueAbsence===true&&selectedPreflight.method.type==='account_money'
            &&credential.environment==='production'&&row.amount==='100.00'
            &&result?.httpStatus===200&&result.catalogueConclusion==='not_verified_absent'
            &&result.catalogueDecision==='experimental_absence_allowed'&&result.methodActive===undefined&&result.amountWithinLimits===undefined;
          if(!result||result.stage!=='payment_methods'||result.outcome!=='parsed'||(!strict&&!experimental)
            ||result.selectedMethodId!==selectedPreflight.method.id||result.selectedMethodType!==selectedPreflight.method.type
            ||events[0].credential_revision!==credential.credentialRevision||!Buffer.isBuffer(events[0].payload_hash)
             ||!events[0].payload_hash.equals(preflight.payloadHash))throw new OrdersGatewayError('PET_ORDER_DIAGNOSTIC_UNAVAILABLE');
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
      const ready = await associate(db, localId, operationId, credential, claimId, result,creationPilot);
      if(result.diagnosticAttemptId)await diagnostics?.association(credential,result.diagnosticAttemptId,'associated').catch(()=>undefined);
      return { status: ready ? 'ready' : 'uncertain' };
    } catch (error) {
      if(received?.diagnosticAttemptId)await diagnostics?.association(credential,received.diagnosticAttemptId,'association_failed').catch(()=>undefined);
      const safe = error instanceof OrdersGatewayError ? error : new OrdersGatewayError('PET_ORDER_UNAVAILABLE');
      try {
        await locked(db, localId, operationId, async (connection, row) => {
          if (!matches(row, credential)) return;
          const b1=isB1Operation(row);
          const evidence=b1?withInitialNavigation(JSON.stringify({...financialEvidenceObject(row.financial_evidence),
            ...(received?{lastObservation:JSON.parse(boundedOrderObservation(received)) as unknown}:{})}),false,row.financial_evidence):null;
          if(row.claim_id!==claimId){
            if(b1)await connection.query(`UPDATE pet_booking_operations SET financial_evidence=CAST(? AS JSON),checkout_url=NULL,
              checkout_state='rejected',next_reconcile_at=UTC_TIMESTAMP(3),
              reconcile_generation=reconcile_generation+1,version=version+1,updated_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,
            [evidence,operationId,localId]);
            return;
          }
          await connection.query(`UPDATE pet_booking_operations SET
            checkout_state=${b1?"'rejected'":"IF(checkout_state='dispatched','uncertain',checkout_state)"},
            claim_id=NULL,claim_action=NULL,claim_expires_at=NULL,last_error_code=?,
            next_reconcile_at=TIMESTAMPADD(MICROSECOND,?,UTC_TIMESTAMP(3)),reconcile_generation=reconcile_generation+1,
            updated_at=UTC_TIMESTAMP(3),version=version+1
            ${b1?",financial_evidence=CAST(? AS JSON),checkout_url=NULL":''} WHERE id=? AND local_id=? AND claim_id=?`,
            [safe.code, Math.max(15000, safe.retryAfterMs ?? 0) * 1000,...(b1?[evidence]:[]),operationId,localId,claimId]);
        });
      } catch { /* Persisted admission/due survive; no second POST, no raw errors or secrets. */ }
      return { status: 'uncertain', code: safe.code };
    }
  } };
}

function isB1Operation(row:Operation):boolean{
  const marker=financialEvidenceObject(row.financial_evidence)?.initialNavigation;
  return row.environment==='production'&&(marker==='blocked'||marker==='awaiting_payer'||isProductionPilotOrderPayload({
    externalReference:row.external_reference,amount:row.amount,payload:row.order_payload,payloadHash:row.order_payload_hash}));
}

async function associate(db: Database, localId: number, operationId: string, credential: FinancialCredential,
  claimId: string, result: OrderSnapshot,pilot?:ProductionPilotContract): Promise<boolean> {
  return locked(db, localId, operationId, async (connection, row) => {
    if (!matches(row, credential) || !row.create_admitted_at || result.externalReference !== row.external_reference
      || result.applicationId !== row.application_id || result.sellerId !== row.seller_id
      || (row.order_id !== null && row.order_id !== result.id)) throw new OrdersGatewayError('PET_ORDER_IDENTITY_MISMATCH');
    const [time] = await connection.query<RowDataPacket[]>(`SELECT (t.estado='pendiente_pago' AND o.expires_at>UTC_TIMESTAMP(3)
      AND t.pet_deposit_expires_at=o.expires_at AND o.requires_review=0) AS live
      FROM pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
      WHERE o.id=? AND o.local_id=?`, [operationId, localId]);
    const b1=isB1Operation(row),allowed=Boolean(pilot)&&isProductionPilotOrderPayload({externalReference:row.external_reference,
      amount:row.amount,payload:row.order_payload,payloadHash:row.order_payload_hash})&&isAwaitingPayerObservation(result)&&initialNavigationHistoryAllows(row);
    const evidence=b1?withInitialNavigation(allowed?boundedOrderObservation(result):JSON.stringify({
      ...financialEvidenceObject(row.financial_evidence),lastObservation:JSON.parse(boundedOrderObservation(result)) as unknown}),allowed,row.financial_evidence):null;
    const ready = time[0]?.live === 1 && result.checkoutUrl !== null && ['dispatched','uncertain','ready'].includes(row.checkout_state)
      &&(!b1||allowed);
    await connection.query(`UPDATE pet_booking_operations SET order_id=COALESCE(order_id,?),
      checkout_url=IF(?,?,NULL),checkout_state=IF(?,'ready',IF(?,'rejected',checkout_state)),
      provider_status=COALESCE(provider_status,?),provider_status_detail=COALESCE(provider_status_detail,?),
      claim_action=IF(claim_id=?,NULL,claim_action),claim_expires_at=IF(claim_id=?,NULL,claim_expires_at),
      claim_id=IF(claim_id=?,NULL,claim_id),next_reconcile_at=LEAST(COALESCE(next_reconcile_at,UTC_TIMESTAMP(3)),UTC_TIMESTAMP(3)),
      reconcile_generation=reconcile_generation+1,updated_at=UTC_TIMESTAMP(3),version=version+1
      ${b1?',financial_evidence=CAST(? AS JSON)':''}
      WHERE id=? AND local_id=?`, [result.id,ready,result.checkoutUrl,ready,b1,result.status,result.statusDetail,
      claimId,claimId,claimId,...(b1?[evidence]:[]),operationId,localId]);
    // No payment evidence, money or booking state is inferred from a creation response.
    return ready;
  });
}
