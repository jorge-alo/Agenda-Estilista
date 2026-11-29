import { validMpId, type ExchangedOAuthGrant, type MpEnvironment, type OAuthExchangeDiagnostic,type OAuthTokenResult } from './oauth.types';
import { isLocalSandboxCallback,MP_OAUTH_REDIRECT_URI } from './oauth.redirect';
import { hasRequiredOAuthScopes,isOAuthScopeToken,REQUIRED_OAUTH_SCOPES } from './oauth.scopes';
export { MP_OAUTH_REDIRECT_URI } from './oauth.redirect';

const TOKEN_ENDPOINT = 'https://api.mercadopago.com/oauth/token';
const SELLER_ENDPOINT = 'https://api.mercadolibre.com/users/me';
const MAX_RESPONSE_BYTES = 32768;

export class MpOAuthProviderError extends Error {
  constructor(readonly rejected = false,readonly diagnostic?:OAuthExchangeDiagnostic) { super('MP_OAUTH_PROVIDER_UNAVAILABLE'); this.name = 'MpOAuthProviderError'; }
}

export interface ExchangeCodeInput {
  clientId: string;
  clientSecret: string;
  code: string;
  state: string;
  codeVerifier: string;
  redirectUri: string;
  environment: MpEnvironment;
}

export interface MpOAuthProvider {
  exchangeAuthorizationCode(input: ExchangeCodeInput, retain?: (result: OAuthTokenResult) => Promise<void>,
    receiveSubject?: (sellerId: string) => Promise<void>,
    diagnose?: (code:OAuthExchangeDiagnostic)=>Promise<void>): Promise<ExchangedOAuthGrant>;
  refreshCredentials?(input: { clientId: string; clientSecret: string; environment: MpEnvironment;
    sellerId: string; refreshToken: string }, retain: (result: OAuthTokenResult) => Promise<void>): Promise<ExchangedOAuthGrant>;
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(new MpOAuthProviderError());
    signal.addEventListener('abort', aborted, { once: true });
    operation.then(value => { signal.removeEventListener('abort', aborted); resolve(value); },
      error => { signal.removeEventListener('abort', aborted); reject(error); });
    if (signal.aborted) aborted();
  });
}

async function readJson(response: Response, signal: AbortSignal): Promise<Record<string, unknown>> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const length = response.headers.get('content-length');
    if (length && (!/^\d+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) throw new MpOAuthProviderError();
    if (!response.body) throw new MpOAuthProviderError();
    reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        throw new MpOAuthProviderError();
      }
      chunks.push(value);
    }
    const text = Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8');
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new MpOAuthProviderError();
    return parsed as Record<string, unknown>;
  } catch { throw new MpOAuthProviderError(); }
  finally {
    // Cancel without awaiting an uncooperative remote stream; release any pending read as well.
    if (reader) { void reader.cancel().catch(() => undefined); reader.releaseLock(); }
    else if (response.body) void response.body.cancel().catch(() => undefined);
  }
}

async function requestJson(fetchImpl: typeof fetch, url: string, init: RequestInit, timeoutMs: number): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await abortable(fetchImpl(url, { ...init, signal: controller.signal, redirect: 'error' }), controller.signal);
    if (!response.ok) {
      if (url === TOKEN_ENDPOINT && [400,401].includes(response.status)) {
        const error = await readJson(response, controller.signal);
        if (error.error === 'invalid_grant' || error.error === 'invalid_token') throw new MpOAuthProviderError(true);
      }
      if (response.body) void response.body.cancel().catch(() => undefined);
      throw new MpOAuthProviderError();
    }
    return await readJson(response, controller.signal);
  } catch (error: unknown) { throw error instanceof MpOAuthProviderError ? error : new MpOAuthProviderError(); }
  finally { clearTimeout(timer); }
}

async function reportExchangeDiagnostic(callback:((code:OAuthExchangeDiagnostic)=>Promise<void>)|undefined,
  code:OAuthExchangeDiagnostic):Promise<void>{
  try{await callback?.(code);}catch{/* A diagnostic write never changes the provider error or OAuth outcome. */}
}

interface ParsedScopes { scopes:string[]; diagnostic?:OAuthExchangeDiagnostic }
function parseScopes(value: unknown, present:boolean): ParsedScopes {
  // Missing/malformed permissions must fail validation AFTER retaining a structurally complete
  // rotating pair. An empty list is never accepted by validate(), but remains recoverable in 3C.
  if(!present)return{scopes:[],diagnostic:'scope_absent'};
  if(typeof value!=='string')return{scopes:[],diagnostic:'scope_not_string'};
  if(value.length>2048)return{scopes:[],diagnostic:'scope_too_long'};
  if(!/[^ ]/.test(value))return{scopes:[],diagnostic:'scope_empty'};
  // RFC scope = scope-token *( SP scope-token ); controls/Unicode whitespace are not separators.
  const scopes = [...new Set(value.split(' '))].sort();
  if(scopes.length>32)return{scopes:[],diagnostic:'scope_too_many'};
  if(!scopes.every(isOAuthScopeToken))return{scopes:[],diagnostic:'scope_malformed'};
  return{scopes};
}

function parseSellerId(value: unknown): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (validMpId(value)) return value;
  throw new MpOAuthProviderError();
}

function isOpaqueProviderToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 8192
    && !/[\s\x00-\x1f\x7f]/.test(value);
}

function tokenResponseDiagnostic(token:Record<string,unknown>):OAuthExchangeDiagnostic|null{
  if(typeof token.token_type!=='string'||token.token_type.length!==6||token.token_type.toLowerCase()!=='bearer')return'token_type_invalid';
  if(!isOpaqueProviderToken(token.access_token))return'access_token_invalid';
  if(!isOpaqueProviderToken(token.refresh_token))return'refresh_token_invalid';
  if(!Number.isInteger(token.expires_in)||(token.expires_in as number)<1||(token.expires_in as number)>31622400)return'expires_in_invalid';
  if(token.live_mode!==undefined&&typeof token.live_mode!=='boolean')return'live_mode_invalid';
  return null;
}

export interface MpOAuthProviderPolicy{redirectUri?:string;sandboxOnly?:boolean}
export function createMpOAuthProvider(fetchImpl: typeof fetch = fetch, timeoutMs = 5000,policy:MpOAuthProviderPolicy={}): MpOAuthProvider {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) throw new MpOAuthProviderError();
  const redirectUri=policy.redirectUri??MP_OAUTH_REDIRECT_URI,sandboxOnly=policy.sandboxOnly===true;
  if(sandboxOnly?!isLocalSandboxCallback(redirectUri):redirectUri!==MP_OAUTH_REDIRECT_URI)throw new MpOAuthProviderError();
  function parseToken(token: Record<string, unknown>, environment: MpEnvironment): {result:OAuthTokenResult;scopeDiagnostic?:OAuthExchangeDiagnostic} {
    const diagnostic=tokenResponseDiagnostic(token);
    if(diagnostic)throw new MpOAuthProviderError(false,diagnostic);
    const parsedScopes=parseScopes(token.scope,Object.prototype.hasOwnProperty.call(token,'scope'));
    return { result:{ sellerId: parseSellerId(token.user_id), scopes: parsedScopes.scopes, accessToken: token.access_token as string,
      refreshToken: token.refresh_token as string, expiresInSeconds: token.expires_in as number,
      // Absence is not proof of test mode. Config + test_token select the intended environment.
      // A present contradictory value is retained first, then rejected by validate().
      environment: token.live_mode === undefined ? environment : token.live_mode ? 'production' : 'test' },
      scopeDiagnostic:parsedScopes.diagnostic };
  }
  async function validate(result: OAuthTokenResult, environment: MpEnvironment, sellerId?: string,
    diagnose?: (code:OAuthExchangeDiagnostic)=>Promise<void>,scopeDiagnostic?:OAuthExchangeDiagnostic): Promise<ExchangedOAuthGrant> {
    if(result.environment!==environment){
      await reportExchangeDiagnostic(diagnose,'environment_mismatch');throw new MpOAuthProviderError();
    }
    if(sellerId!==undefined&&result.sellerId!==sellerId){
      await reportExchangeDiagnostic(diagnose,'seller_id_mismatch');throw new MpOAuthProviderError();
    }
    if(!hasRequiredOAuthScopes(result.scopes)){
      const unsupported=result.scopes.some(scope=>!REQUIRED_OAUTH_SCOPES.includes(scope));
      await reportExchangeDiagnostic(diagnose,scopeDiagnostic??(unsupported?'scope_unsupported':'required_scope_missing'));
      throw new MpOAuthProviderError();
    }
    let identity:Record<string,unknown>;
    try{identity=await requestJson(fetchImpl,SELLER_ENDPOINT,{method:'GET',
      headers:{Accept:'application/json',Authorization:`Bearer ${result.accessToken}`}},timeoutMs);}
    catch{await reportExchangeDiagnostic(diagnose,'identity_lookup_failed');throw new MpOAuthProviderError();}
    let identityId:string;
    try{identityId=parseSellerId(identity.id);}catch{await reportExchangeDiagnostic(diagnose,'identity_id_invalid');throw new MpOAuthProviderError();}
    if(identityId!==result.sellerId){await reportExchangeDiagnostic(diagnose,'identity_seller_mismatch');throw new MpOAuthProviderError();}
    if(sandboxOnly&&identity.site_id!=='MLA'){await reportExchangeDiagnostic(diagnose,'sandbox_site_mismatch');throw new MpOAuthProviderError();}
    if(sandboxOnly&&(!Array.isArray(identity.tags)||!identity.tags.includes('test_user'))){
      await reportExchangeDiagnostic(diagnose,'sandbox_test_user_missing');throw new MpOAuthProviderError();
    }
    return { sellerId: result.sellerId, accessToken: result.accessToken, refreshToken: result.refreshToken,
      scopes: result.scopes, expiresInSeconds: result.expiresInSeconds };
  }
  return {
    async exchangeAuthorizationCode(input, retain, receiveSubject,diagnose): Promise<ExchangedOAuthGrant> {
      if (!input.clientId || !input.clientSecret || !input.code || !input.state || !input.codeVerifier
        || input.redirectUri !== redirectUri || (sandboxOnly&&input.environment!=='production')) throw new MpOAuthProviderError();
      const token = await requestJson(fetchImpl, TOKEN_ENDPOINT, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: input.clientId,
          client_secret: input.clientSecret,
          grant_type: 'authorization_code',
          code: input.code,
          code_verifier: input.codeVerifier,
          redirect_uri: input.redirectUri,
          state: input.state,
          test_token: input.environment === 'test' ? 'true' : 'false',
        }),
      }, timeoutMs);
      if (!validMpId(input.clientId)) throw new MpOAuthProviderError();
      // Subject evidence survives rejection of ANY other field. This is not identity verification
      // and never makes an incomplete/malformed token response eligible for activation.
      const sellerId = parseSellerId(token.user_id);
      if (receiveSubject) await receiveSubject(sellerId);
      let parsed:{result:OAuthTokenResult;scopeDiagnostic?:OAuthExchangeDiagnostic};
      try{parsed=parseToken(token,input.environment);}catch(error){
        if(error instanceof MpOAuthProviderError&&error.diagnostic)await reportExchangeDiagnostic(diagnose,error.diagnostic);
        throw error;
      }
      const result=parsed.result;
      if(retain)try{await retain(result);}catch(error){await reportExchangeDiagnostic(diagnose,'retention_failed');throw error;}
      return validate(result,input.environment,undefined,diagnose,parsed.scopeDiagnostic);
    },
    async refreshCredentials(input, retain): Promise<ExchangedOAuthGrant> {
      if (!validMpId(input.clientId) || !validMpId(input.sellerId) || !input.clientSecret
        || !isOpaqueProviderToken(input.refreshToken)||(sandboxOnly&&input.environment!=='production')) throw new MpOAuthProviderError();
      const token = await requestJson(fetchImpl, TOKEN_ENDPOINT, {
        method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: input.clientId, client_secret: input.clientSecret,
          grant_type: 'refresh_token', refresh_token: input.refreshToken,
          test_token: input.environment === 'test' ? 'true' : 'false' }),
      }, timeoutMs);
      const {result} = parseToken(token, input.environment);
      await retain(result); // Retain BEFORE identity/scopes/environment checks: the rotating pair may already exist.
      return validate(result, input.environment, input.sellerId);
    },
  };
}
