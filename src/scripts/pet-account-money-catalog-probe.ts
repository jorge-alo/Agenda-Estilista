/**
 * One-off, read-only account_money catalogue probe for the production pilot.
 *
 * Importing this module performs no I/O and loads no dotenv. It only runs when invoked
 * directly, reuses the existing OAuth store read path (no refresh, no financial operation,
 * no quota), applies the B2 preflight criteria to the fixed /v1/payment_methods catalogue,
 * and prints a sanitized summary. It never writes to the database or creates an Order.
 */
import { createPool, type Pool, type PoolConnection, type RowDataPacket } from 'mysql2/promise';
import { credentialCipherFromEnvironment, type CredentialCipher } from '../features/mercadopago/oauth/credentialCipher';
import { createMpOAuthStore } from '../features/mercadopago/oauth/oauth.store';
import { hasRequiredOAuthScopes } from '../features/mercadopago/oauth/oauth.scopes';
import { validId, validMpId } from '../features/mercadopago/oauth/oauth.types';
import { isPilotPaymentMethod } from '../features/pet/payments/financial.policy';
import { amountInCents, ORDERS_MAX_BYTES, ORDERS_TIMEOUT_MS } from '../features/pet/payments/orders.gateway';

const CATALOGUE_URL = 'https://api.mercadopago.com/v1/payment_methods';
const FINANCIAL_GATES = ['PET_FINANCIAL_LOCAL_EXECUTION_ENABLED', 'PET_FINANCIAL_LOCAL_QUERY_ENABLED',
  'PET_FINANCIAL_RECONCILIATION_ENABLED', 'PET_FINANCIAL_PILOT_CREATION_ENABLED'] as const;
const SCOPE_SQL = `SELECT b.id AS binding_id, b.local_id, b.account_id, b.application_id, b.environment,
  b.connected_by, a.seller_id, a.credential_revision, a.scopes, a.credential_state,
  DATE_FORMAT(a.expires_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS expires_at,
  l.slug, l.business_type
 FROM mp_oauth_bindings b
 JOIN mp_oauth_accounts a ON a.id=b.account_id AND a.application_id=b.application_id AND a.environment=b.environment
 JOIN locales l ON l.id=b.local_id
 WHERE b.id=? AND b.local_id=? AND b.application_id=? AND b.environment='production'
   AND a.seller_id=? AND b.disconnected_at IS NULL AND a.credential_state='ready'
 FOR SHARE`;

export class ProbeError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'ProbeError'; }
}

export type AccountMoneyMethod = Readonly<{ id: 'account_money'; type: 'account_money' }>;

export interface ProbeEnvironment {
  localId: number;
  bindingId: number;
  sellerId: string;
  applicationId: string;
  amount: string;
  method: AccountMoneyMethod;
  db: { host: string; port: number; user: string; name: string; password: string };
}

export interface PersistedScopeRow extends RowDataPacket {
  binding_id: number;
  local_id: number;
  account_id: number;
  application_id: string;
  environment: string;
  seller_id: string;
  credential_revision: number;
  scopes: string;
  credential_state: string;
  expires_at: string;
  connected_by: number;
  slug: string;
  business_type: string;
}

export type CatalogueConclusion = 'catalogue_signal_ok' | 'not_verified_absent' | 'not_verified_ambiguous'
  | 'not_verified_inactive' | 'not_verified_type' | 'not_verified_limits';

export interface CatalogueSummary {
  accountMoneyPresent: boolean;
  accountMoneyCount: number;
  status: string | null;
  paymentTypeId: string | null;
  minAllowedAmount: string | null;
  maxAllowedAmount: string | null;
  processingModes: string[] | null;
  additionalInfoNeeded: string[] | null;
  amountWithinLimits: boolean;
  conclusion: CatalogueConclusion;
}

function configuredId(value: string | undefined): number {
  const id = Number(value);
  if (value === undefined || !validId(id) || String(id) !== value) throw new ProbeError('PROBE_CONFIG_INVALID');
  return id;
}

/** All relevant financial gates must be OFF and the pilot scope must be explicitly configured. */
export function resolveProbeEnvironment(env: Readonly<Record<string, string | undefined>>): ProbeEnvironment {
  for (const gate of FINANCIAL_GATES) {
    if (env[gate] !== undefined && env[gate] !== 'false') throw new ProbeError('PROBE_GATE_ENABLED');
  }
  if (env.PET_FINANCIAL_PROFILE === 'local_test') throw new ProbeError('PROBE_GATE_ENABLED');
  if (env.PET_FINANCIAL_PROFILE !== undefined && !['disabled', 'production_pilot'].includes(env.PET_FINANCIAL_PROFILE)) {
    throw new ProbeError('PROBE_CONFIG_INVALID');
  }
  if (env.NODE_ENV !== 'production') throw new ProbeError('PROBE_CONFIG_INVALID');
  if (env.MP_DEPOSITS_ENVIRONMENT !== 'production') throw new ProbeError('PROBE_APP_ENV_MISMATCH');
  if (env.MP_DEPOSITS_LOCAL_SANDBOX !== undefined && env.MP_DEPOSITS_LOCAL_SANDBOX !== 'false') {
    throw new ProbeError('PROBE_CONFIG_INVALID');
  }
  if (!validMpId(env.MP_DEPOSITS_CLIENT_ID)) throw new ProbeError('PROBE_APP_ENV_MISMATCH');

  const localId = configuredId(env.PET_FINANCIAL_PILOT_LOCAL_ID);
  const bindingId = configuredId(env.PET_FINANCIAL_PILOT_BINDING_ID);
  if (!validMpId(env.PET_FINANCIAL_PILOT_SELLER_ID)) throw new ProbeError('PROBE_SELLER_MISMATCH');

  const amount = env.PET_FINANCIAL_PILOT_AMOUNT;
  if (typeof amount !== 'string' || !/^(0|[1-9][0-9]{0,7})\.[0-9]{2}$/.test(amount)) throw new ProbeError('PROBE_CONFIG_INVALID');
  let amountCents: bigint;
  try { amountCents = amountInCents(amount); } catch { throw new ProbeError('PROBE_CONFIG_INVALID'); }
  if (amountCents <= 0n) throw new ProbeError('PROBE_CONFIG_INVALID');

  // This probe targets account_money specifically; a configured different method is a mismatch.
  const configuredMethod = { id: env.PET_FINANCIAL_PILOT_PAYMENT_METHOD_ID, type: env.PET_FINANCIAL_PILOT_PAYMENT_TYPE_ID };
  if (configuredMethod.id !== undefined || configuredMethod.type !== undefined) {
    if (!isPilotPaymentMethod(configuredMethod) || configuredMethod.id !== 'account_money'
      || configuredMethod.type !== 'account_money') throw new ProbeError('PROBE_CONFIG_INVALID');
  }
  const method: AccountMoneyMethod = Object.freeze({ id: 'account_money', type: 'account_money' });

  const host = env.DB_HOST, port = env.DB_PORT, user = env.DB_USER, name = env.DB_NAME, password = env.DB_PASSWORD;
  if (!host || !port || !/^[0-9]+$/.test(port) || !user || !name || password === undefined) {
    throw new ProbeError('PROBE_CONFIG_INVALID');
  }
  const portNumber = Number(port);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) throw new ProbeError('PROBE_CONFIG_INVALID');

  return { localId, bindingId, sellerId: env.PET_FINANCIAL_PILOT_SELLER_ID, applicationId: env.MP_DEPOSITS_CLIENT_ID,
    amount, method, db: { host, port: portNumber, user, name, password } };
}

/** Defense in depth over the SQL filter: the persisted row must match every configured identity exactly. */
export function validatePersistedScope(row: PersistedScopeRow, cfg: ProbeEnvironment): void {
  if (row.binding_id !== cfg.bindingId) throw new ProbeError('PROBE_BINDING_MISMATCH');
  if (row.local_id !== cfg.localId || row.slug !== 'pelu2' || row.business_type !== 'PET_GROOMING') {
    throw new ProbeError('PROBE_LOCAL_MISMATCH');
  }
  if (row.application_id !== cfg.applicationId || row.environment !== 'production') throw new ProbeError('PROBE_APP_ENV_MISMATCH');
  if (row.seller_id !== cfg.sellerId) throw new ProbeError('PROBE_SELLER_MISMATCH');
  if (!validId(row.account_id) || !validId(row.credential_revision) || row.credential_state !== 'ready'
    || typeof row.expires_at !== 'string' || !row.expires_at.length
    || !hasRequiredOAuthScopes(String(row.scopes).split(' '))) throw new ProbeError('PROBE_CREDENTIAL_UNAVAILABLE');
  if (!validId(row.connected_by)) throw new ProbeError('PROBE_SCOPE_MISMATCH');
}

function displayAmount(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) return String(value);
  return null;
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) return null;
  return value.slice(0, 10) as string[];
}

/** Same decimal rule as the B2 preflight; missing or invalid limits never imply unlimited. */
function limitCents(value: unknown): bigint {
  const text = typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER
    ? String(value) : value;
  if (typeof text !== 'string' || !/^(0|[1-9][0-9]{0,15})(\.[0-9]{1,2})?$/.test(text)) throw new Error('INVALID_LIMIT');
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
}

/** Mirrors the B2 preflight criteria in orders.gateway.ts:353-377 without writing diagnostics or Orders. */
export function summarizeAccountMoney(catalogue: unknown, method: AccountMoneyMethod, amount: string): CatalogueSummary {
  if (!Array.isArray(catalogue) || catalogue.length > 1000) throw new ProbeError('PROBE_CATALOGUE_INVALID');
  const selected = catalogue.filter(row => row && typeof row === 'object' && !Array.isArray(row)
    && (row as Record<string, unknown>).id === method.id);
  const empty: Omit<CatalogueSummary, 'conclusion'> = {
    accountMoneyPresent: selected.length > 0, accountMoneyCount: selected.length,
    status: null, paymentTypeId: null, minAllowedAmount: null, maxAllowedAmount: null,
    processingModes: null, additionalInfoNeeded: null, amountWithinLimits: false,
  };
  if (selected.length !== 1) {
    return { ...empty, conclusion: selected.length === 0 ? 'not_verified_absent' : 'not_verified_ambiguous' };
  }
  const row = selected[0] as Record<string, unknown>;
  const status = typeof row.status === 'string' ? row.status : null;
  const paymentTypeId = typeof row.payment_type_id === 'string' ? row.payment_type_id : null;
  let amountWithinLimits = false;
  try {
    const min = limitCents(row.min_allowed_amount), max = limitCents(row.max_allowed_amount), wanted = amountInCents(amount);
    amountWithinLimits = min <= max && wanted >= min && wanted <= max;
  } catch { /* invalid/missing limits never imply unlimited */ }
  const conclusion: CatalogueConclusion = paymentTypeId !== method.type ? 'not_verified_type'
    : status !== 'active' ? 'not_verified_inactive'
      : !amountWithinLimits ? 'not_verified_limits' : 'catalogue_signal_ok';
  return { accountMoneyPresent: true, accountMoneyCount: 1, status, paymentTypeId,
    minAllowedAmount: displayAmount(row.min_allowed_amount), maxAllowedAmount: displayAmount(row.max_allowed_amount),
    processingModes: stringArray(row.processing_modes), additionalInfoNeeded: stringArray(row.additional_info_needed),
    amountWithinLimits, conclusion };
}

/** SELECT-only facade: no write SQL, no execute/prepare, no connection change can cross this boundary. */
function selectOnlyDatabase(db: Pick<Pool, 'getConnection'>): Pick<Pool, 'getConnection'> {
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

async function readUsableAccess(readonly: Pick<Pool, 'getConnection'>, cipher: CredentialCipher,
  cfg: ProbeEnvironment, userId: number) {
  try {
    return await createMpOAuthStore(readonly, cipher).readUsableAccess(
      { localId: cfg.localId, userId, applicationId: cfg.applicationId, environment: 'production' }, 300);
  } catch { throw new ProbeError('PROBE_CREDENTIAL_UNAVAILABLE'); }
}

async function readExactScope(readonly: Pick<Pool, 'getConnection'>, cfg: ProbeEnvironment): Promise<PersistedScopeRow> {
  const connection = await readonly.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.query<PersistedScopeRow[]>(SCOPE_SQL,
      [cfg.bindingId, cfg.localId, cfg.applicationId, cfg.sellerId]);
    if (rows.length !== 1) throw new ProbeError('PROBE_SCOPE_MISMATCH');
    const row = rows[0]!;
    validatePersistedScope(row, cfg);
    await connection.commit();
    return row;
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally { connection.release(); }
}

/** Reads exact persisted identity and a fresh token; the pool is closed before any HTTP call. */
async function readScopeAndToken(cfg: ProbeEnvironment, cipher: CredentialCipher): Promise<string> {
  const pool = createPool({ host: cfg.db.host, port: cfg.db.port, user: cfg.db.user, password: cfg.db.password,
    database: cfg.db.name, connectionLimit: 1, connectTimeout: 5000, multipleStatements: false, timezone: 'Z' });
  try {
    const readonly = selectOnlyDatabase(pool);
    const persisted = await readExactScope(readonly, cfg);
    const access = await readUsableAccess(readonly, cipher, cfg, persisted.connected_by);
    if (!access || typeof access.accessToken !== 'string' || !access.accessToken) throw new ProbeError('PROBE_TOKEN_NOT_FRESH');
    if (access.accessToken.length > 8192 || /[\s\x00-\x1f\x7f]/.test(access.accessToken)) {
      throw new ProbeError('PROBE_CREDENTIAL_UNAVAILABLE');
    }
    if (access.credentialRevision !== persisted.credential_revision || access.expiresAt !== persisted.expires_at) {
      throw new ProbeError('PROBE_REVISION_CHANGED');
    }
    const current = await readExactScope(readonly, cfg);
    if (current.credential_revision !== access.credentialRevision || current.expires_at !== access.expiresAt) {
      throw new ProbeError('PROBE_REVISION_CHANGED');
    }
    return access.accessToken;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

async function fetchCatalogue(token: string): Promise<{ status: number; catalogue: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ORDERS_TIMEOUT_MS);
  let response: Response | undefined, reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    response = await fetch(CATALOGUE_URL, { method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store',
      signal: controller.signal, headers: { Accept: 'application/json', Authorization: `Bearer ${token}` } });
    const length = response.headers.get('content-length');
    if (length && (!/^\d+$/.test(length) || Number(length) > ORDERS_MAX_BYTES)) throw new ProbeError('PROBE_BODY_LIMIT');
    if (!response.body) throw new ProbeError('PROBE_BODY_UNAVAILABLE');
    reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let bytes = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > ORDERS_MAX_BYTES) throw new ProbeError('PROBE_BODY_LIMIT');
      chunks.push(Buffer.from(part.value));
    }
    if (!response.ok) throw new ProbeError('PROBE_HTTP_ERROR');
    let parsed: unknown;
    try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ProbeError('PROBE_INVALID_JSON'); }
    return { status: response.status, catalogue: parsed };
  } catch (error) {
    if (error instanceof ProbeError) throw error;
    if (controller.signal.aborted) throw new ProbeError('PROBE_TIMEOUT');
    throw new ProbeError('PROBE_HTTP_ERROR');
  } finally {
    clearTimeout(timer);
    if (reader) { void reader.cancel().catch(() => undefined); reader.releaseLock(); }
    else if (response?.body) void response.body.cancel().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const cfg = resolveProbeEnvironment(process.env);
  let cipher: CredentialCipher;
  try { cipher = credentialCipherFromEnvironment(process.env); } catch { throw new ProbeError('PROBE_CONFIG_INVALID'); }
  const token = await readScopeAndToken(cfg, cipher);
  const { status, catalogue } = await fetchCatalogue(token);
  const summary = summarizeAccountMoney(catalogue, cfg.method, cfg.amount);
  process.stdout.write(JSON.stringify({
    source: 'railway_inherited_env',
    localId: cfg.localId,
    bindingId: cfg.bindingId,
    sellerMatchesExpected: true,
    applicationId: cfg.applicationId,
    environment: 'production',
    gatesOff: true,
    tokenRefreshed: false,
    httpStatus: status,
    pilotAmount: cfg.amount,
    accountMoney: {
      present: summary.accountMoneyPresent,
      count: summary.accountMoneyCount,
      status: summary.status,
      paymentTypeId: summary.paymentTypeId,
      minAllowedAmount: summary.minAllowedAmount,
      maxAllowedAmount: summary.maxAllowedAmount,
      processingModes: summary.processingModes,
      additionalInfoNeeded: summary.additionalInfoNeeded,
      amountWithinLimits: summary.amountWithinLimits,
    },
    conclusion: summary.conclusion,
  }, null, 2) + '\n');
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    process.stderr.write(JSON.stringify({ error: error instanceof ProbeError ? error.code : 'PROBE_UNAVAILABLE' }) + '\n');
    process.exitCode = 1;
  });
}
