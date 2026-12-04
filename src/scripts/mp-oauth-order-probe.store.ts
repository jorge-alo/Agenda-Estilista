/** Independent experiment adapter. Never imports the server, runtime, provider or dotenv. */
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { CredentialCipher } from '../features/mercadopago/oauth/credentialCipher';
import { createMpOAuthStore } from '../features/mercadopago/oauth/oauth.store';
import { hasRequiredOAuthScopes } from '../features/mercadopago/oauth/oauth.scopes';
import { validMpId, type OAuthContext } from '../features/mercadopago/oauth/oauth.types';
import { orderPayloadHash } from '../features/pet/payments/orders.gateway';

export const PROBE_SCOPE = Object.freeze({ localId: 14576, bindingId: 920, sellerId: '3879746772',
  sourceOperation: 'cf039c9b-c8fc-42ef-8875-f5a561bda5fc', sourceOrder: 'ORDTST01M8S4ZKFKP2TJGC2R9H482YD8' });
export interface ProbeAccess {
  applicationId: string; revision: number; expiresAt: string; sourcePayload: string;
  authorization(): string;
}

/** SELECT-only facade. Retains the store's short shared locks; no write SQL or refresh API is exposed. */
export function selectOnlyDatabase(db: Pick<Pool, 'getConnection'>): Pick<Pool, 'getConnection'> {
  return { getConnection: async () => {
    const connection = await db.getConnection();
    return new Proxy(connection, { get(target, property) {
      if (property === 'query') return (sql: unknown, values?: Parameters<PoolConnection['query']>[1]) => {
        if (typeof sql !== 'string' || !/^\s*SELECT\b/i.test(sql) || sql.includes(';')) throw new Error('PROBE_READ_ONLY');
        return target.query(sql, values);
      };
      if (['execute', 'prepare', 'changeUser'].includes(String(property))) return () => { throw new Error('PROBE_READ_ONLY'); };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    } }) as PoolConnection;
  } };
}

/** Scoped metadata selects only. Token decryption/usable-state checks remain in the existing store. */
export async function readProbeAccess(db: Pick<Pool, 'getConnection'>, cipher: CredentialCipher,
  applicationId: string): Promise<ProbeAccess> {
  if (!validMpId(applicationId)) throw new Error('PROBE_APPLICATION_INVALID');
  const readonly = selectOnlyDatabase(db), connection = await readonly.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.query<RowDataPacket[]>(`SELECT b.connected_by,a.credential_revision,a.scopes,o.order_payload_hash,
      o.order_payload AS source_payload FROM mp_oauth_bindings b
      JOIN mp_oauth_accounts a ON a.id=b.account_id AND a.application_id=b.application_id AND a.environment=b.environment
      JOIN pet_booking_operations o ON o.binding_id=b.id AND o.local_id=b.local_id AND o.account_id=a.id
        AND o.application_id=b.application_id AND o.environment=b.environment AND o.seller_id=a.seller_id
      WHERE b.id=? AND b.local_id=? AND b.application_id=? AND b.environment='production'
        AND a.seller_id=? AND b.disconnected_at IS NULL AND a.credential_state='ready'
        AND a.expires_at>TIMESTAMPADD(MINUTE,20,UTC_TIMESTAMP(3)) AND o.id=? AND o.order_id=? FOR SHARE`,
    [PROBE_SCOPE.bindingId, PROBE_SCOPE.localId, applicationId, PROBE_SCOPE.sellerId,
      PROBE_SCOPE.sourceOperation, PROBE_SCOPE.sourceOrder]);
    if (rows.length !== 1 || !hasRequiredOAuthScopes(String(rows[0].scopes).split(' '))
      || typeof rows[0].source_payload !== 'string' || !Buffer.isBuffer(rows[0].order_payload_hash)
      || !orderPayloadHash(rows[0].source_payload).equals(rows[0].order_payload_hash)) throw new Error('PROBE_SOURCE_UNAVAILABLE');
    const context: OAuthContext = { localId: PROBE_SCOPE.localId, userId: rows[0].connected_by as number, applicationId, environment: 'production' };
    const sourcePayload = rows[0].source_payload, revision = rows[0].credential_revision as number;
    // Keep source/binding/account shared locks until the store's separate SELECT-only transaction returns.
    const access = await createMpOAuthStore(readonly, cipher).readUsableAccess(context, 300);
    if (!access || access.credentialRevision !== revision || !access.accessToken
      || /[\s\x00-\x1f\x7f]/.test(access.accessToken)) throw new Error('PROBE_ACCESS_UNAVAILABLE');
    const token = access.accessToken;
    return { applicationId, revision, expiresAt: access.expiresAt, sourcePayload,
      authorization: () => `Bearer ${token}` };
  } finally { try { await connection.rollback(); } finally { connection.release(); } }
}
