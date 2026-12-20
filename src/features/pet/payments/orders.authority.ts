import type { FinancialOperationScope, HistoricalRecoveryScope } from './financial.policy';
import { isCommercialOrderPayload, isHistoricalOrderPayload } from './orders.gateway';

export type OrderAuthority = 'historical' | 'commercial';
export type OrderAuthorityGates = Readonly<Record<OrderAuthority, boolean>>;
export interface PersistedOrderContract {
  external_reference: string;
  amount: string;
  order_payload: string;
  order_payload_hash: Buffer;
}
export const ORDER_CONTRACT_COLUMNS = 'external_reference,amount,order_payload,order_payload_hash';

export function exclusiveOrderAuthority(historical: boolean, commercial: boolean): OrderAuthority | null {
  return historical === commercial ? null : historical ? 'historical' : 'commercial';
}

/** Compare the original stored bytes and hash against the known builders. No live policy or reserialization of stored data. */
export function resolveOrderAuthority(row: PersistedOrderContract): OrderAuthority | null {
  const expected = {externalReference:row.external_reference,amount:row.amount,
    payload:row.order_payload,payloadHash:row.order_payload_hash};
  return exclusiveOrderAuthority(isHistoricalOrderPayload(expected),isCommercialOrderPayload(expected));
}

export function orderAuthorityGates(scope: FinancialOperationScope | undefined): OrderAuthorityGates | undefined {
  return scope?.historicalRecovery ? (scope as HistoricalRecoveryScope).authorityGates : undefined;
}

export function permitsOrderAuthority(scope: FinancialOperationScope | undefined, row: PersistedOrderContract): boolean {
  const gates = orderAuthorityGates(scope);
  if (!gates) return true;
  const authority = resolveOrderAuthority(row);
  return authority !== null && gates[authority];
}
