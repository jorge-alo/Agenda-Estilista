import { createHash } from 'node:crypto';
import { CredentialCipher, credentialCipherFromEnvironment } from './credentialCipher';
import { MP_OAUTH_REDIRECT_URI, createMpOAuthProvider, MpOAuthProviderError, type MpOAuthProvider } from './oauth.provider';
import { createMpOAuthStore } from './oauth.store';
import { MpOAuthError, validId, validMpId, type MpEnvironment, type OAuthContext } from './oauth.types';

export class MpOAuthConfigurationError extends Error {
  constructor() { super('MP_OAUTH_CONFIGURATION_UNAVAILABLE'); this.name = 'MpOAuthConfigurationError'; }
}

export interface MpOAuthRuntimeConfig {
  clientId: string;
  clientSecret: string;
  environment: MpEnvironment;
  frontendUrl: string;
}

export interface MpOAuthStore {
  createAttempt(ctx: OAuthContext, redirectUri: string): Promise<{
    attemptId: number; state: string; codeChallenge: string; codeChallengeMethod: 'S256'; expiresAt: string;
  }>;
  claimCallback(applicationId: string, environment: MpEnvironment, state: string): ReturnType<ReturnType<typeof createMpOAuthStore>['claimCallback']>;
  rejectCallback(applicationId: string, environment: MpEnvironment, state: string, status?: 'denied' | 'failed'):
    ReturnType<ReturnType<typeof createMpOAuthStore>['rejectCallback']>;
  stageCallbackGrant(ctx: OAuthContext, attemptId: number, grant: Parameters<ReturnType<typeof createMpOAuthStore>['stageCallbackGrant']>[2]):
    ReturnType<ReturnType<typeof createMpOAuthStore>['stageCallbackGrant']>;
  failCallback(ctx: OAuthContext, attemptId: number): ReturnType<ReturnType<typeof createMpOAuthStore>['failCallback']>;
  getOAuthStatus(ctx: OAuthContext, attemptId?: number): ReturnType<ReturnType<typeof createMpOAuthStore>['getOAuthStatus']>;
  confirmCallback(ctx: OAuthContext, attemptId: number): ReturnType<ReturnType<typeof createMpOAuthStore>['confirmCallback']>;
  disconnectCurrentBinding(ctx: OAuthContext): ReturnType<ReturnType<typeof createMpOAuthStore>['disconnectCurrentBinding']>;
  retainAuthorizationResult?: ReturnType<typeof createMpOAuthStore>['retainAuthorizationResult'];
  receiveAuthorizationSubject?: ReturnType<typeof createMpOAuthStore>['receiveAuthorizationSubject'];
  verifyAuthorizationResult?: ReturnType<typeof createMpOAuthStore>['verifyAuthorizationResult'];
  prepareRefresh: ReturnType<typeof createMpOAuthStore>['prepareRefresh'];
  dispatchRefresh: ReturnType<typeof createMpOAuthStore>['dispatchRefresh'];
  retainRefreshResult: ReturnType<typeof createMpOAuthStore>['retainRefreshResult'];
  verifyRefreshResult: ReturnType<typeof createMpOAuthStore>['verifyRefreshResult'];
  commitRefresh: ReturnType<typeof createMpOAuthStore>['commitRefresh'];
  failRefresh: ReturnType<typeof createMpOAuthStore>['failRefresh'];
  rejectRefresh: ReturnType<typeof createMpOAuthStore>['rejectRefresh'];
  readUsableAccess: ReturnType<typeof createMpOAuthStore>['readUsableAccess'];
}

export function resolveMpOAuthRuntimeConfig(env: Readonly<Record<string, string | undefined>>): MpOAuthRuntimeConfig {
  try {
    const clientId = env.MP_DEPOSITS_CLIENT_ID;
    const clientSecret = env.MP_DEPOSITS_CLIENT_SECRET;
    const environment = env.MP_DEPOSITS_ENVIRONMENT;
    const frontendUrl = env.FRONTEND_URL;
    if (!validMpId(clientId) || typeof clientSecret !== 'string' || clientSecret.trim() !== clientSecret
      || clientSecret.length < 1 || clientSecret.length > 4096 || /[\s\x00-\x1f\x7f]/.test(clientSecret)
      || (environment !== 'test' && environment !== 'production') || !frontendUrl || frontendUrl.length > 2048) {
      throw new MpOAuthConfigurationError();
    }
    const parsed = new URL(frontendUrl);
    const production = env.NODE_ENV === 'production';
    if ((production ? parsed.protocol !== 'https:' : !['http:', 'https:'].includes(parsed.protocol))
      || parsed.username || parsed.password || parsed.search || parsed.hash) throw new MpOAuthConfigurationError();
    return { clientId, clientSecret, environment, frontendUrl: parsed.origin };
  } catch { throw new MpOAuthConfigurationError(); }
}

export function createMpOAuthService(config: MpOAuthRuntimeConfig, store: MpOAuthStore,
  provider: MpOAuthProvider = createMpOAuthProvider()) {
  const redirectUri = MP_OAUTH_REDIRECT_URI;

  async function refresh(ctx: OAuthContext): Promise<{ status: 'ready' | 'renewed' }> {
    if (!provider.refreshCredentials) throw new MpOAuthConfigurationError();
    const prepared = await store.prepareRefresh(ctx);
    if (prepared.status === 'ready') return { status: 'ready' };
    try {
      const dispatch = await store.dispatchRefresh(ctx, prepared.operationId);
      const result = await provider.refreshCredentials({ clientId: config.clientId, clientSecret: config.clientSecret,
        environment: config.environment, sellerId: dispatch.sellerId, refreshToken: dispatch.refreshToken },
      retained => store.retainRefreshResult(ctx, prepared.operationId, retained));
      await store.verifyRefreshResult(ctx, prepared.operationId, result);
      await store.commitRefresh(ctx, prepared.operationId);
      return { status: 'renewed' };
    } catch (error: unknown) {
      if (error instanceof MpOAuthProviderError && error.rejected) {
        await store.rejectRefresh(ctx, prepared.operationId);
        throw new MpOAuthError('RECONNECT_REQUIRED');
      }
      await store.failRefresh(ctx, prepared.operationId);
      throw error instanceof MpOAuthError ? error : new MpOAuthError('EXCHANGE_REVIEW_REQUIRED');
    }
  }

  function returnUrl(result: 'confirmation' | 'denied' | 'blocked' | 'error', attemptId?: number): string {
    const url = new URL('/admin', config.frontendUrl);
    url.searchParams.set('tab', 'configuracion');
    url.searchParams.set('mp_oauth', result);
    if (attemptId !== undefined && validId(attemptId)) url.searchParams.set('attempt_id', String(attemptId));
    return url.toString();
  }

  return {
    refresh,
    // Internal consumer only. No gateway/financial caller is wired in 3B.
    async getUsableAccess(ctx: OAuthContext) {
      const existing = await store.readUsableAccess(ctx, 300);
      if (existing) return existing;
      await refresh(ctx);
      const renewed = await store.readUsableAccess(ctx, 0);
      if (!renewed) throw new MpOAuthError('CREDENTIAL_UNAVAILABLE');
      return renewed;
    },
    context: { applicationId: config.clientId, environment: config.environment },
    async start(ctx: OAuthContext): Promise<{ authorizationUrl: string }> {
      const attempt = await store.createAttempt(ctx, redirectUri);
      const url = new URL('https://auth.mercadopago.com.ar/authorization');
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', config.clientId);
      url.searchParams.set('platform_id', 'mp');
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('state', attempt.state);
      url.searchParams.set('code_challenge', attempt.codeChallenge);
      url.searchParams.set('code_challenge_method', attempt.codeChallengeMethod);
      return { authorizationUrl: url.toString() };
    },

    async callback(input: { code?: string; state?: string; providerError?: string }): Promise<{ redirectUrl: string }> {
      const state = typeof input.state === 'string' && input.state.length <= 128 ? input.state : undefined;
      if (!state) return { redirectUrl: returnUrl('error') };
      if (input.providerError !== undefined) {
        try {
          const rejected = await store.rejectCallback(config.clientId, config.environment, state,
            input.providerError === 'access_denied' ? 'denied' : 'failed');
          return { redirectUrl: returnUrl(input.providerError === 'access_denied' ? 'denied' : 'error', rejected.attemptId) };
        } catch { return { redirectUrl: returnUrl('error') }; }
      }
      if (typeof input.code !== 'string' || !input.code.length || input.code.length > 4096
        || /[\s\x00-\x1f\x7f]/.test(input.code)) {
        try {
          const rejected = await store.rejectCallback(config.clientId, config.environment, state, 'failed');
          return { redirectUrl: returnUrl('error', rejected.attemptId) };
        } catch { return { redirectUrl: returnUrl('error') }; }
      }

      let claim: Awaited<ReturnType<MpOAuthStore['claimCallback']>> | undefined;
      try {
        claim = await store.claimCallback(config.clientId, config.environment, state);
        const grant = await provider.exchangeAuthorizationCode({ clientId: config.clientId,
          clientSecret: config.clientSecret, code: input.code, state,
          codeVerifier: claim.codeVerifier, redirectUri: claim.redirectUri, environment: config.environment },
        store.retainAuthorizationResult ? retained => store.retainAuthorizationResult!(claim!.context, claim!.attemptId, retained) : undefined,
        store.receiveAuthorizationSubject ? sellerId => store.receiveAuthorizationSubject!(claim!.context, claim!.attemptId, sellerId) : undefined);
        await store.verifyAuthorizationResult?.(claim.context, claim.attemptId, grant);
        await store.stageCallbackGrant(claim.context, claim.attemptId, grant);
        return { redirectUrl: returnUrl('confirmation', claim.attemptId) };
      } catch (error: unknown) {
        if (claim) await store.failCallback(claim.context, claim.attemptId);
        if (error instanceof MpOAuthError && ['LEGACY_REQUIRES_REVIEW', 'SELLER_CHANGE_UNAVAILABLE'].includes(error.code)) {
          return { redirectUrl: returnUrl('blocked', claim?.attemptId) };
        }
        return { redirectUrl: returnUrl('error', claim?.attemptId) };
      }
    },

    status(ctx: OAuthContext, attemptId?: number) {
      return store.getOAuthStatus(ctx, attemptId);
    },

    confirm(ctx: OAuthContext, attemptId: number) {
      return store.confirmCallback(ctx, attemptId);
    },

    disconnect(ctx: OAuthContext) {
      return store.disconnectCurrentBinding(ctx);
    },
  };
}

export interface MpOAuthRuntime {
  service: ReturnType<typeof createMpOAuthService>;
  cipher: CredentialCipher;
}

export function createMpOAuthRuntime(pool: Parameters<typeof createMpOAuthStore>[0],
  env: Readonly<Record<string, string | undefined>>, fetchImpl: typeof fetch = fetch): MpOAuthRuntime {
  const config = resolveMpOAuthRuntimeConfig(env);
  const cipher = credentialCipherFromEnvironment(env);
  const store = createMpOAuthStore(pool, cipher);
  const provider = createMpOAuthProvider(fetchImpl);
  return { service: createMpOAuthService(config, store, provider), cipher };
}

// Exported for safe code/verifier comparisons in focused security tests only.
export function pkceS256(verifier: string): string {
  return createHash('sha256').update(verifier, 'utf8').digest('base64url');
}
