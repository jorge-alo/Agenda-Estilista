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
import { accountMoneyExperimentBlocker, isPilotPaymentMethod, resolvePetFinancialPolicy, resolvePilotPaymentMethod } from '../features/pet/payments/financial.policy';
import { amountInCents, evaluatePaymentCatalogue, isExperimentalCatalogueRead, ORDERS_TIMEOUT_MS,
  PAYMENT_METHODS_URL, readBoundedGatewayJson } from '../features/pet/payments/orders.gateway';

const FINANCIAL_GATES = ['PET_FINANCIAL_LOCAL_EXECUTION_ENABLED', 'PET_FINANCIAL_LOCAL_QUERY_ENABLED',
  'PET_FINANCIAL_RECONCILIATION_ENABLED', 'PET_FINANCIAL_PILOT_CREATION_ENABLED'] as const;
const SCOPE_SQL = `SELECT b.id AS binding_id, b.local_id, b.account_id, b.application_id, b.environment,
  b.connected_by, a.seller_id, a.credential_revision, a.scopes, a.credential_state,
  DATE_FORMAT(a.expires_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS expires_at,
   l.slug, l.business_type, l.pet_deposit_enabled,
   DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%dT%H:%i:%s.%fZ') AS db_utc,
   EXISTS(SELECT 1 FROM mp_oauth_bindings other_binding WHERE other_binding.account_id=a.id
     AND other_binding.local_id<>b.local_id) AS shared_binding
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
  diagnostic?:ReturnType<typeof resolveDiagnosticEligibility>;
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
  pet_deposit_enabled?:number;
  db_utc?:string;
  shared_binding?:number;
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
export function resolveProbeEnvironment(env: Readonly<Record<string, string | undefined>>,diagnostic=false): ProbeEnvironment {
  for (const gate of FINANCIAL_GATES) {
    if(diagnostic&&gate==='PET_FINANCIAL_RECONCILIATION_ENABLED')continue;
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
  const eligibility=diagnostic?resolveDiagnosticEligibility(env):undefined;

  const host = env.DB_HOST, port = env.DB_PORT, user = env.DB_USER, name = env.DB_NAME, password = env.DB_PASSWORD;
  if (!host || !port || !/^[0-9]+$/.test(port) || !user || !name || password === undefined) {
    throw new ProbeError('PROBE_CONFIG_INVALID');
  }
  const portNumber = Number(port);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) throw new ProbeError('PROBE_CONFIG_INVALID');

  return { localId, bindingId, sellerId: env.PET_FINANCIAL_PILOT_SELLER_ID, applicationId: env.MP_DEPOSITS_CLIENT_ID,
    amount, method, diagnostic:eligibility, db: { host, port: portNumber, user, name, password } };
}

function resolveDiagnosticEligibility(env:Readonly<Record<string,string|undefined>>){
  try{
    const policy=resolvePetFinancialPolicy(env);
    if(policy.profile!=='production_pilot'||policy.creationEnabled)throw new Error();
    const method=resolvePilotPaymentMethod(env);
    return {reconciliationEnabled:policy.executionEnabled,
      effectiveExceptionEnabled:policy.allowAccountMoneyCatalogueAbsence,
      effectiveBlocker:'creation_off' as const,
      configuredExceptionBlocker:accountMoneyExperimentBlocker(env,policy.pilot,method),
      startsAt:policy.pilot.startsAt,endsAt:policy.pilot.endsAt};
  }catch{throw new ProbeError('PROBE_CONFIG_INVALID');}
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
  if(cfg.diagnostic&&row.pet_deposit_enabled!==0)throw new ProbeError('PROBE_DEPOSITS_NOT_OFF');
  if(cfg.diagnostic&&row.shared_binding!==0)throw new ProbeError('PROBE_SHARED_BINDING');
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

/** Legacy presence summary; the diagnostic mode reports the shared strict decision instead. */
export function summarizeAccountMoney(catalogue: unknown, method: AccountMoneyMethod, amount: string): CatalogueSummary {
  const assessment=evaluatePaymentCatalogue(catalogue,method,amount,false,undefined,undefined);
  const count=assessment.selectedCount;
  if(!Array.isArray(catalogue)||count===null)throw new ProbeError('PROBE_CATALOGUE_INVALID');
  const empty: Omit<CatalogueSummary, 'conclusion'> = {
    accountMoneyPresent: count > 0, accountMoneyCount: count,
    status: null, paymentTypeId: null, minAllowedAmount: null, maxAllowedAmount: null,
    processingModes: null, additionalInfoNeeded: null, amountWithinLimits: false,
  };
  if (count !== 1) {
    return { ...empty, conclusion: count === 0 ? 'not_verified_absent' : 'not_verified_ambiguous' };
  }
  const row = catalogue.find(row=>row&&typeof row==='object'&&!Array.isArray(row)&&row.id===method.id) as Record<string,unknown>;
  const status = typeof row.status === 'string' ? row.status : null;
  const paymentTypeId = typeof row.payment_type_id === 'string' ? row.payment_type_id : null;
  const amountWithinLimits=assessment.amountWithinLimits===true;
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
async function readScopeAndToken(cfg: ProbeEnvironment, cipher: CredentialCipher) {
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
    if (current.account_id!==persisted.account_id||current.credential_revision !== access.credentialRevision || current.expires_at !== access.expiresAt) {
      throw new ProbeError('PROBE_REVISION_CHANGED');
    }
    const dbClock=Date.parse(current.db_utc??'');
    if(cfg.diagnostic&&!Number.isFinite(dbClock))throw new ProbeError('PROBE_CLOCK_INVALID');
    return {token:access.accessToken,windowOpen:cfg.diagnostic
      ?dbClock>=Date.parse(cfg.diagnostic.startsAt)&&dbClock<Date.parse(cfg.diagnostic.endsAt):null};
  } finally {
    await pool.end().catch(() => undefined);
  }
}

async function fetchCatalogue(token:string,strictUtf8:boolean,fetchImpl:typeof fetch=fetch){
  const controller = new AbortController();
  let timer:ReturnType<typeof setTimeout>|undefined;
  const timeout=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{
    reject(new ProbeError('PROBE_TIMEOUT'));controller.abort();
  },ORDERS_TIMEOUT_MS);});
  const limited=<T>(promise:Promise<T>)=>Promise.race([promise,timeout]);
  const facts:Record<string,unknown>={};
  let status:number|null=null,contentType:string|null=null;
  try {
    const response=await limited(fetchImpl(PAYMENT_METHODS_URL,{method:'GET',redirect:'error',credentials:'omit',cache:'no-store',
      signal:controller.signal,headers:{Accept:'application/json',Authorization:`Bearer ${token}`}}));
    status=response.status;
    contentType=response.headers.get('content-type')?.split(';')[0]??'unknown';
    const catalogue=await readBoundedGatewayJson(response,strictUtf8,facts,limited,()=>new ProbeError('PROBE_HTTP_ERROR'));
    if (!response.ok) throw new ProbeError('PROBE_HTTP_ERROR');
    return {status,contentType,bodyBytes:typeof facts.bodyBytes==='number'?facts.bodyBytes:0,catalogue,error:null};
  } catch (error) {
    const legacyCode=controller.signal.aborted?'PROBE_TIMEOUT':facts.outcome==='body_limit'?'PROBE_BODY_LIMIT':
      facts.bodyRule==='body_missing'?'PROBE_BODY_UNAVAILABLE':status!==null&&status>=200&&status<300&&facts.outcome==='invalid_json'
        ?'PROBE_INVALID_JSON':'PROBE_HTTP_ERROR';
    return {status,contentType,bodyBytes:typeof facts.bodyBytes==='number'?facts.bodyBytes:0,error:legacyCode,
      rule:controller.signal.aborted?'timeout':status!==null&&(status<200||status>=300)?'http_error':
        typeof facts.bodyRule==='string'?facts.bodyRule:error instanceof ProbeError?'http_error':'transport_or_read_error'};
  } finally {
    clearTimeout(timer);
  }
}

/** Diagnostic-only what-if: no gateway authority, journal or financial operation. */
export async function inspectCatalogue(token:string,cfg:Pick<ProbeEnvironment,'method'|'amount'>,fetchImpl?:typeof fetch){
  const mode=isExperimentalCatalogueRead(true,cfg.method,cfg.amount,'production');
  const response=await fetchCatalogue(token,mode,fetchImpl);
  const contentType=response.contentType;
  const metadata={httpStatus:response.status,bodyBytes:response.bodyBytes,
    contentType:contentType==='application/json'?'application/json':contentType==='unknown'||contentType===null?'unknown':'other'};
  if(response.error!==null)return {...metadata,decision:'rejected',issue:{rule:response.rule}};
  return {...metadata,...evaluatePaymentCatalogue(response.catalogue,cfg.method,cfg.amount,mode,response.status,contentType,true)};
}

async function main(): Promise<void> {
  const args=process.argv.slice(2);
  const diagnostic=args.length===1&&args[0]==='--diagnose-preflight';
  if(args.length&&!diagnostic)throw new ProbeError('PROBE_CONFIG_INVALID');
  const cfg = resolveProbeEnvironment(process.env,diagnostic);
  let cipher: CredentialCipher;
  try { cipher = credentialCipherFromEnvironment(process.env); } catch { throw new ProbeError('PROBE_CONFIG_INVALID'); }
  const {token,windowOpen}=await readScopeAndToken(cfg,cipher);
  if(cfg.diagnostic){
    const {startsAt,endsAt,...eligibility}=cfg.diagnostic;
    process.stdout.write(JSON.stringify({eligibility:{...eligibility,windowOpen,depositsOff:true,oauthScopeVerified:true},
      catalogueWhatIf:await inspectCatalogue(token,cfg)},null,2)+'\n');
    return;
  }
  const {status,catalogue,error}=await fetchCatalogue(token,false);
  if(error!==null)throw new ProbeError(error);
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
