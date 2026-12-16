import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { OAuthUnlinkObligationsError, type OAuthContext, type OAuthUnlinkObligation, type OAuthUnlinkReason } from '../../mercadopago/oauth/oauth.types';
import { provesAppliedCredit, provesAppliedUnpaid } from './orders.evidence';
import { amountInCents, financialEvidenceObject } from './orders.gateway';

interface ObligationRow extends RowDataPacket {
  id: string; turno_id: number; account_id: number; binding_id: number; seller_id: string; external_reference: string;
  turn_state: string | null; coherent_turn: number | null; currency: string; amount: string;
  create_admitted_at: unknown; credential_revision_used: number | null; cancel_idempotency_key: string | null;
  order_id: string | null; checkout_state: string; checkout_url: string | null; cancellation_reason: string | null;
  payment_state: string; accredited_amount: string; refunded_amount: string; financial_evidence: unknown;
  provider_status: string | null; provider_status_detail: string | null; provider_updated_at: string | null;
  verified_at: unknown; paid_at: unknown; next_reconcile_at: unknown; claim_id: string | null;
  requires_review: number; review_reason: string | null; last_error_code: string | null; mutation_started: number;
}

type Verdict = 'never_sent' | 'unpaid' | 'paid' | OAuthUnlinkReason;
const scope = 'o.local_id=? AND o.application_id=? AND o.environment=? AND o.deposit_required=1';

/** Called under local X, before any OAuth gate/account lock. Inventory is not a queue/filter of resolved rows. */
export async function lockUnlinkObligations(connection: PoolConnection, ctx: OAuthContext) {
  const values = [ctx.localId, ctx.applicationId, ctx.environment];
  await connection.query(`SELECT t.id FROM pet_booking_operations o
    JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id WHERE ${scope}
    ORDER BY t.id FOR SHARE OF t`, values);
  const [rows] = await connection.query<ObligationRow[]>(`SELECT o.id,o.turno_id,o.account_id,o.binding_id,o.seller_id,o.external_reference,
    t.estado AS turn_state,(t.mascota_id IS NOT NULL AND t.estilista_id IS NULL AND t.pet_deposit_expires_at=o.expires_at) AS coherent_turn,
    o.amount,o.currency,o.create_admitted_at,o.credential_revision_used,o.cancel_idempotency_key,o.order_id,
    o.checkout_state,o.checkout_url,o.cancellation_reason,o.payment_state,o.accredited_amount,o.refunded_amount,
    o.financial_evidence,o.provider_status,o.provider_status_detail,
    DATE_FORMAT(o.provider_updated_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS provider_updated_at,
    o.verified_at,o.paid_at,o.next_reconcile_at,o.claim_id,o.requires_review,o.review_reason,o.last_error_code,
    (o.create_admitted_at IS NULL AND EXISTS (SELECT 1 FROM pet_financial_attempt_events e
      WHERE e.local_id=o.local_id AND e.operation_id=o.id AND e.kind IN ('create','cancel'))) AS mutation_started
    FROM pet_booking_operations o LEFT JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
    WHERE ${scope} ORDER BY o.id FOR SHARE OF o`, values);
  return rows;
}

function proofRoot(row: ObligationRow) {
  const root = financialEvidenceObject(row.financial_evidence);
  const order = financialEvidenceObject(root?.order);
  if (!root || !order || order.status !== row.provider_status || order.status_detail !== row.provider_status_detail) return null;
  if (row.provider_updated_at === null ? order.updated_at !== null :
    typeof order.updated_at !== 'string' || Date.parse(order.updated_at) !== Date.parse(row.provider_updated_at)) return null;
  return root;
}

function classify(row: ObligationRow): Verdict {
  if (row.coherent_turn !== 1 || row.external_reference !== row.id || row.currency !== 'ARS') return 'financial_result_unverified';
  if (row.requires_review !== 0 || row.review_reason !== null || ['disputed','refunded'].includes(row.payment_state)) return 'financial_review';
  if (row.payment_state === 'processing') return 'payment_in_progress';
  if (row.checkout_url !== null || row.checkout_state === 'prepared') return 'checkout_open';
  if (row.claim_id !== null) return 'financial_result_unverified';
  const expected = amountInCents(row.amount), credited = amountInCents(row.accredited_amount);
  if (amountInCents(row.refunded_amount) !== 0n) return 'financial_review';
  if (expected <= 0n) return 'financial_result_unverified';
  if (row.create_admitted_at === null) {
    return row.turn_state === 'cancelado' && ['admin','expired'].includes(row.cancellation_reason ?? '')
      && row.checkout_state === 'rejected' && row.order_id === null && row.mutation_started === 0
      && row.credential_revision_used === null && row.cancel_idempotency_key === null
      && row.payment_state === 'none' && credited === 0n && row.financial_evidence === null
      && row.provider_status === null && row.provider_status_detail === null && row.provider_updated_at === null
      && row.verified_at === null && row.paid_at === null
      && (row.last_error_code === null || row.last_error_code === 'PET_INTEGRATION_UNAVAILABLE') ? 'never_sent' : 'financial_result_unverified';
  }
  if (!row.order_id || row.verified_at === null || row.next_reconcile_at !== null || row.last_error_code !== null
    || !['dispatched','uncertain','ready','rejected'].includes(row.checkout_state)) return 'financial_result_unverified';
  const root = proofRoot(row);
  if (!root) return 'financial_result_unverified';
  if (row.payment_state === 'closed_unpaid' && row.turn_state === 'cancelado' && credited === 0n && row.paid_at === null
    && provesAppliedUnpaid(root,row.amount,row.order_id)) return 'unpaid';
  if (row.payment_state === 'paid' && credited === expected && row.paid_at !== null && row.cancellation_reason === null
    && row.cancel_idempotency_key === null && provesAppliedCredit(root,row.amount,row.order_id)) {
    // Credit may be proved without these lists; unlink additionally needs explicit absence of incidents.
    const presence = financialEvidenceObject(root.evidencePresence);
    if (!['refunds','chargebacks'].every(key =>
      presence?.[key] === true && Array.isArray(root[key]) && root[key].length === 0)) return 'financial_result_unverified';
    return row.turn_state === 'completado' ? 'paid' : 'service_not_completed';
  }
  return 'financial_result_unverified';
}

/** Verify historical receiver identity after acquiring the OAuth gate. Never return the receiver or secrets. */
export async function assertUnlinkObligationsClosed(connection: PoolConnection, ctx: OAuthContext, rows: ObligationRow[],
  canRecoverPaid: (accountId: number, sellerId: string) => Promise<boolean>) {
  const limit = 20;
  const obligations: OAuthUnlinkObligation[] = [];
  const receivers = new Map<string, boolean>();
  const recovery = new Map<number, boolean>();
  for (const row of rows) {
    // A broken receiver join is a blocker, rather than a missing obligation. Cache only a full tuple.
    const key = `${row.binding_id}:${row.account_id}:${row.seller_id}`;
    if (!receivers.has(key)) {
      const [matches] = await connection.query<RowDataPacket[]>(`SELECT b.id FROM mp_oauth_bindings b
      JOIN mp_oauth_accounts a ON a.id=b.account_id AND a.application_id=b.application_id AND a.environment=b.environment
      WHERE b.id=? AND b.local_id=? AND b.application_id=? AND b.environment=? AND a.id=? AND a.seller_id=?
        AND NOT EXISTS (SELECT 1 FROM mp_oauth_bindings foreign_binding WHERE foreign_binding.account_id=a.id AND foreign_binding.local_id<>b.local_id)
      FOR SHARE OF b,a`, [row.binding_id,ctx.localId,ctx.applicationId,ctx.environment,row.account_id,row.seller_id]);
      receivers.set(key,matches.length === 1);
    }
    let verdict: Verdict = receivers.get(key) ? classify(row) : 'historical_receiver_unavailable';
    if (verdict === 'paid') {
      if (!recovery.has(row.account_id)) recovery.set(row.account_id,await canRecoverPaid(row.account_id,row.seller_id));
      if (!recovery.get(row.account_id)) verdict = 'historical_receiver_unavailable';
    }
    if (verdict !== 'never_sent' && verdict !== 'unpaid' && verdict !== 'paid') {
      if (obligations.length === limit) throw new OAuthUnlinkObligationsError(obligations,true);
      obligations.push({operationId:row.id,turnoId:row.turno_id,reason:verdict});
    }
  }
  if (obligations.length) throw new OAuthUnlinkObligationsError(obligations,false);
}
