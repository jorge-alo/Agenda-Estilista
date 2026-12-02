import { createHash } from 'node:crypto';
import { CredentialCipher, credentialCipherFromEnvironment } from './credentialCipher';
import { MP_OAUTH_REDIRECT_URI, createMpOAuthProvider, type MpOAuthProvider } from './oauth.provider';
import { createMpOAuthStore } from './oauth.store';
import { executeOAuthRefresh } from './oauth.refresh-flow';
import { MpOAuthError, validId, type MpEnvironment, type OAuthContext, type OAuthExchangeDiagnostic } from './oauth.types';
import { resolveMpOAuthRuntimeConfig,type MpOAuthRuntimeConfig } from './oauth.config';
export { resolveMpOAuthRuntimeConfig,MpOAuthConfigurationError,type MpOAuthRuntimeConfig } from './oauth.config';
import { MpOAuthConfigurationError } from './oauth.config';

export interface MpOAuthStore {
  createAttempt(ctx: OAuthContext, redirectUri: string): Promise<{
    attemptId: number; state: string; codeChallenge: string; codeChallengeMethod: 'S256'; expiresAt: string;
  }>;
  claimCallback(applicationId: string, environment: MpEnvironment, state: string,expectedRedirectUri?:string): ReturnType<ReturnType<typeof createMpOAuthStore>['claimCallback']>;
  rejectCallback(applicationId: string, environment: MpEnvironment, state: string, status?: 'denied' | 'failed',expectedRedirectUri?:string):
    ReturnType<ReturnType<typeof createMpOAuthStore>['rejectCallback']>;
  stageCallbackGrant(ctx: OAuthContext, attemptId: number, grant: Parameters<ReturnType<typeof createMpOAuthStore>['stageCallbackGrant']>[2]):
    ReturnType<ReturnType<typeof createMpOAuthStore>['stageCallbackGrant']>;
  failCallback(ctx: OAuthContext, attemptId: number): ReturnType<ReturnType<typeof createMpOAuthStore>['failCallback']>;
  getOAuthStatus(ctx: OAuthContext, attemptId?: number): ReturnType<ReturnType<typeof createMpOAuthStore>['getOAuthStatus']>;
  confirmCallback(ctx: OAuthContext, attemptId: number,expectedRedirectUri?:string): ReturnType<ReturnType<typeof createMpOAuthStore>['confirmCallback']>;
  disconnectCurrentBinding(ctx: OAuthContext): ReturnType<ReturnType<typeof createMpOAuthStore>['disconnectCurrentBinding']>;
  retainAuthorizationResult?: ReturnType<typeof createMpOAuthStore>['retainAuthorizationResult'];
  receiveAuthorizationSubject?: ReturnType<typeof createMpOAuthStore>['receiveAuthorizationSubject'];
  recordAuthorizationDiagnostic?:ReturnType<typeof createMpOAuthStore>['recordAuthorizationDiagnostic'];
  recordConfirmationDiagnostic?:ReturnType<typeof createMpOAuthStore>['recordConfirmationDiagnostic'];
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

export function createMpOAuthService(config: MpOAuthRuntimeConfig, store: MpOAuthStore,
  provider: MpOAuthProvider = createMpOAuthProvider(fetch,5000,{redirectUri:config.redirectUri,sandboxOnly:config.localSandbox})) {
  const redirectUri = config.redirectUri??MP_OAUTH_REDIRECT_URI;
  const diagnosticRecorder=(ctx:OAuthContext,attemptId:number)=>{
    if(!config.localSandbox||!store.recordAuthorizationDiagnostic)return undefined;
    return async(code:OAuthExchangeDiagnostic)=>{
      // Diagnostic failure is advisory only; never replace the original OAuth result/error.
      try{await store.recordAuthorizationDiagnostic!(ctx,attemptId,code);}catch{/* sanitized journal is best-effort */}
    };
  };

  async function refresh(ctx: OAuthContext): Promise<{ status: 'ready' | 'renewed' }> {
    if (!provider.refreshCredentials) throw new MpOAuthConfigurationError();
    return executeOAuthRefresh({
      prepareRefresh: () => store.prepareRefresh(ctx), dispatchRefresh: id => store.dispatchRefresh(ctx, id),
      retainRefreshResult: (id, result) => store.retainRefreshResult(ctx, id, result),
      verifyRefreshResult: (id, result) => store.verifyRefreshResult(ctx, id, result),
      commitRefresh: id => store.commitRefresh(ctx, id), failRefresh: id => store.failRefresh(ctx, id),
      rejectRefresh: id => store.rejectRefresh(ctx, id),
    }, (dispatch, retain) => provider.refreshCredentials!({ clientId: config.clientId, clientSecret: config.clientSecret,
      environment: config.environment, sellerId: dispatch.sellerId, refreshToken: dispatch.refreshToken }, retain));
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
          const status=input.providerError==='access_denied'?'denied':'failed';
          const rejected=await store.rejectCallback(config.clientId,config.environment,state,status,redirectUri);
          return { redirectUrl: returnUrl(input.providerError === 'access_denied' ? 'denied' : 'error', rejected.attemptId) };
        } catch { return { redirectUrl: returnUrl('error') }; }
      }
      if (typeof input.code !== 'string' || !input.code.length || input.code.length > 4096
        || /[\s\x00-\x1f\x7f]/.test(input.code)) {
        try {
          const rejected=await store.rejectCallback(config.clientId,config.environment,state,'failed',redirectUri);
          return { redirectUrl: returnUrl('error', rejected.attemptId) };
        } catch { return { redirectUrl: returnUrl('error') }; }
      }

      let claim: Awaited<ReturnType<MpOAuthStore['claimCallback']>> | undefined;
      try {
        claim=await store.claimCallback(config.clientId,config.environment,state,redirectUri);
        const diagnose=diagnosticRecorder(claim.context,claim.attemptId);
        const grant = await provider.exchangeAuthorizationCode({ clientId: config.clientId,
          clientSecret: config.clientSecret, code: input.code, state,
          codeVerifier: claim.codeVerifier, redirectUri: claim.redirectUri, environment: config.environment },
        store.retainAuthorizationResult ? retained => store.retainAuthorizationResult!(claim!.context, claim!.attemptId, retained) : undefined,
        store.receiveAuthorizationSubject ? sellerId => store.receiveAuthorizationSubject!(claim!.context, claim!.attemptId, sellerId) : undefined,
        diagnose);
        try{await store.verifyAuthorizationResult?.(claim.context,claim.attemptId,grant);}
        catch(error){await diagnose?.('retained_result_verification_failed');throw error;}
        try{await store.stageCallbackGrant(claim.context, claim.attemptId, grant);}
        catch(error){
          const code:OAuthExchangeDiagnostic=error instanceof MpOAuthError&&error.code==='SELLER_CHANGE_UNAVAILABLE'?'grant_seller_change_blocked'
            :error instanceof MpOAuthError&&error.code==='REVISION_CONFLICT'?'grant_revision_conflict'
              :error instanceof MpOAuthError&&error.code==='LEGACY_REQUIRES_REVIEW'?'grant_policy_blocked'
                :error instanceof MpOAuthError&&error.code==='ATTEMPT_UNAVAILABLE'?'grant_attempt_unavailable':'grant_staging_failed';
          await diagnose?.(code);throw error;
        }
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
      return store.confirmCallback(ctx,attemptId,redirectUri).catch(async error=>{
        if(config.localSandbox&&store.recordConfirmationDiagnostic){
          try{await store.recordConfirmationDiagnostic(ctx,attemptId,'confirmation_store_failure');}catch{/* only a safe event; preserve the original failure */}
        }
        throw error;
      });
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
  const store = createMpOAuthStore(pool, cipher, env);
  const provider = createMpOAuthProvider(fetchImpl,5000,{redirectUri:config.redirectUri,sandboxOnly:config.localSandbox});
  return { service: createMpOAuthService(config, store, provider), cipher };
}

// Exported for safe code/verifier comparisons in focused security tests only.
export function pkceS256(verifier: string): string {
  return createHash('sha256').update(verifier, 'utf8').digest('base64url');
}
