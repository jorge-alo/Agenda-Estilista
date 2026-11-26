import { validMpId, type ExchangedOAuthGrant, type MpEnvironment } from './oauth.types';

export const MP_OAUTH_REDIRECT_URI = 'https://agenda-estilista-production.up.railway.app/api/mercadopago/oauth/callback';
const TOKEN_ENDPOINT = 'https://api.mercadopago.com/oauth/token';
const SELLER_ENDPOINT = 'https://api.mercadolibre.com/users/me';
const MAX_RESPONSE_BYTES = 32768;

export class MpOAuthProviderError extends Error {
  constructor() { super('MP_OAUTH_PROVIDER_UNAVAILABLE'); this.name = 'MpOAuthProviderError'; }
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
  exchangeAuthorizationCode(input: ExchangeCodeInput): Promise<ExchangedOAuthGrant>;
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
  }
}

async function requestJson(fetchImpl: typeof fetch, url: string, init: RequestInit, timeoutMs: number): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await abortable(fetchImpl(url, { ...init, signal: controller.signal, redirect: 'error' }), controller.signal);
    if (!response.ok) {
      if (response.body) void response.body.cancel().catch(() => undefined);
      throw new MpOAuthProviderError();
    }
    return await readJson(response, controller.signal);
  } catch { throw new MpOAuthProviderError(); }
  finally { clearTimeout(timer); }
}

function parseScopes(value: unknown): string[] {
  if (typeof value !== 'string' || value.length > 2048) throw new MpOAuthProviderError();
  const scopes = [...new Set(value.split(/\s+/).filter(Boolean))].sort();
  if (!['offline_access', 'read', 'write'].every(required => scopes.includes(required))) throw new MpOAuthProviderError();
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
  return {
    async exchangeAuthorizationCode(input): Promise<ExchangedOAuthGrant> {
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
      if (token.token_type !== 'bearer' || !isOpaqueProviderToken(token.access_token)
        || !isOpaqueProviderToken(token.refresh_token) || !Number.isInteger(token.expires_in)
        || (token.expires_in as number) < 1 || (token.expires_in as number) > 31622400
        || typeof token.live_mode !== 'boolean' || token.live_mode !== (input.environment === 'production')) {
        throw new MpOAuthProviderError();
      }
      const sellerId = parseSellerId(token.user_id);
      const scopes = parseScopes(token.scope);
      if (!validMpId(input.clientId)) throw new MpOAuthProviderError();

      const identity = await requestJson(fetchImpl, SELLER_ENDPOINT, {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: `Bearer ${token.access_token}` },
      }, timeoutMs);
      if (parseSellerId(identity.id) !== sellerId) throw new MpOAuthProviderError();

      return { sellerId, accessToken: token.access_token, refreshToken: token.refresh_token,
        scopes, expiresInSeconds: token.expires_in as number };
    },
  };
}
