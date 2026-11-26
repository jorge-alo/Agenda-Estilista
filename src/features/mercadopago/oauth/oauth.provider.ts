import { validMpId, type ExchangedOAuthGrant, type MpEnvironment, type OAuthTokenResult } from './oauth.types';

export const MP_OAUTH_REDIRECT_URI = 'https://agenda-estilista-production.up.railway.app/api/mercadopago/oauth/callback';
const TOKEN_ENDPOINT = 'https://api.mercadopago.com/oauth/token';
const SELLER_ENDPOINT = 'https://api.mercadolibre.com/users/me';
const MAX_RESPONSE_BYTES = 32768;

export class MpOAuthProviderError extends Error {
  constructor(readonly rejected = false) { super('MP_OAUTH_PROVIDER_UNAVAILABLE'); this.name = 'MpOAuthProviderError'; }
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
    receiveSubject?: (sellerId: string) => Promise<void>): Promise<ExchangedOAuthGrant>;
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

function parseScopes(value: unknown): string[] {
  // Missing/malformed permissions must fail validation AFTER retaining a structurally complete
  // rotating pair. An empty list is never accepted by validate(), but remains recoverable in 3C.
  if (typeof value !== 'string' || value.length > 2048) return [];
  const scopes = [...new Set(value.split(/\s+/).filter(Boolean))].sort();
  if (scopes.length > 32 || !scopes.every(scope => /^[a-z][a-z0-9_:.-]{0,63}$/.test(scope))) return [];
  return scopes;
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

export function createMpOAuthProvider(fetchImpl: typeof fetch = fetch, timeoutMs = 5000): MpOAuthProvider {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) throw new MpOAuthProviderError();
  function parseToken(token: Record<string, unknown>, environment: MpEnvironment): OAuthTokenResult {
    if (token.token_type !== 'bearer' || !isOpaqueProviderToken(token.access_token)
      || !isOpaqueProviderToken(token.refresh_token) || !Number.isInteger(token.expires_in)
      || (token.expires_in as number) < 1 || (token.expires_in as number) > 31622400
      || (token.live_mode !== undefined && typeof token.live_mode !== 'boolean')) {
      throw new MpOAuthProviderError();
    }
    return { sellerId: parseSellerId(token.user_id), scopes: parseScopes(token.scope), accessToken: token.access_token,
      refreshToken: token.refresh_token, expiresInSeconds: token.expires_in as number,
      // Absence is not proof of test mode. Config + test_token select the intended environment.
      // A present contradictory value is retained first, then rejected by validate().
      environment: token.live_mode === undefined ? environment : token.live_mode ? 'production' : 'test' };
  }
  async function validate(result: OAuthTokenResult, environment: MpEnvironment, sellerId?: string): Promise<ExchangedOAuthGrant> {
    if (result.environment !== environment || (sellerId !== undefined && result.sellerId !== sellerId)
      || !['offline_access','read','write'].every(scope => result.scopes.includes(scope))) throw new MpOAuthProviderError();
    const identity = await requestJson(fetchImpl, SELLER_ENDPOINT, {
      method: 'GET', headers: { Accept: 'application/json', Authorization: `Bearer ${result.accessToken}` },
    }, timeoutMs);
    if (parseSellerId(identity.id) !== result.sellerId) throw new MpOAuthProviderError();
    return { sellerId: result.sellerId, accessToken: result.accessToken, refreshToken: result.refreshToken,
      scopes: result.scopes, expiresInSeconds: result.expiresInSeconds };
  }
  return {
    async exchangeAuthorizationCode(input, retain, receiveSubject): Promise<ExchangedOAuthGrant> {
      if (!input.clientId || !input.clientSecret || !input.code || !input.state || !input.codeVerifier
        || input.redirectUri !== MP_OAUTH_REDIRECT_URI) throw new MpOAuthProviderError();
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
      const result = parseToken(token, input.environment);
      if (retain) await retain(result);
      return validate(result, input.environment);
    },
    async refreshCredentials(input, retain): Promise<ExchangedOAuthGrant> {
      if (!validMpId(input.clientId) || !validMpId(input.sellerId) || !input.clientSecret
        || !isOpaqueProviderToken(input.refreshToken)) throw new MpOAuthProviderError();
      const token = await requestJson(fetchImpl, TOKEN_ENDPOINT, {
        method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: input.clientId, client_secret: input.clientSecret,
          grant_type: 'refresh_token', refresh_token: input.refreshToken,
          test_token: input.environment === 'test' ? 'true' : 'false' }),
      }, timeoutMs);
      const result = parseToken(token, input.environment);
      await retain(result); // Retain BEFORE identity/scopes/environment checks: the rotating pair may already exist.
      return validate(result, input.environment, input.sellerId);
    },
  };
}
