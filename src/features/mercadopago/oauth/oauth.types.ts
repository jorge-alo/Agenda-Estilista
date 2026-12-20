export type MpEnvironment = 'test' | 'production';

// Trusted application context, never an HTTP request body. Future routes derive local/user from JWT.
export interface OAuthContext {
  localId: number;
  userId: number;
  applicationId: string;
  environment: MpEnvironment;
}

// Internal capability selector, never accepted by administrative routes or a token endpoint.
// The receiver is loaded from this persisted PET operation in every transaction.
export interface FinancialOAuthContext {
  principal: 'pet_financial_operation';
  localId: number;
  userId: null;
  applicationId: string;
  environment: MpEnvironment;
  financialOperationId: string;
  purpose: 'creation' | 'reconciliation';
}
export type OAuthActorContext = OAuthContext | FinancialOAuthContext;

// Internal persistence DTO; only the server OAuth provider/service may construct it after MP identity verification.
// expectedRevision=0 only creates a new authorization. Existing grants require exact CAS.
export interface VerifiedGrant {
  sellerId: string;
  accessToken: string;
  refreshToken: string;
  scopes: string[];
  expiresInSeconds: number;
  expectedRevision: number;
}

// Validated in the callback after token exchange and an authenticated /users/me seller check.
export type ExchangedOAuthGrant = Omit<VerifiedGrant, 'expectedRevision'>;
export interface OAuthTokenResult extends ExchangedOAuthGrant { environment: MpEnvironment }
export type OAuthExchangeDiagnostic='token_type_invalid'|'access_token_invalid'|'refresh_token_invalid'
  |'expires_in_invalid'|'live_mode_invalid'|'retention_failed'|'environment_mismatch'|'required_scope_missing'
  |'scope_absent'|'scope_empty'|'scope_not_string'|'scope_too_long'|'scope_too_many'|'scope_malformed'|'scope_unsupported'
  |'identity_lookup_failed'|'identity_id_invalid'|'identity_seller_mismatch'|'sandbox_site_mismatch'
  |'sandbox_test_user_missing'|'seller_id_mismatch'|'retained_result_verification_failed'|'grant_staging_failed'
  |'grant_seller_change_blocked'|'grant_revision_conflict'|'grant_policy_blocked'|'grant_attempt_unavailable'
  |'confirmation_gate_busy'|'confirmation_attempt_unavailable'|'confirmation_exchange_review_required'
  |'confirmation_credential_unavailable'|'confirmation_revision_conflict'|'confirmation_seller_change_blocked'
  |'confirmation_policy_blocked'|'confirmation_store_failure'|'confirmation_expired';
export type CredentialState = 'ready' | 'refreshing' | 'reconnect_required' | 'review_required';
export type CredentialStatus = CredentialState | 'expires_soon' | 'expired' | 'not_linked';

export interface OAuthCallbackClaim {
  attemptId: number;
  context: OAuthContext;
  codeVerifier: string;
  redirectUri: string;
}

export interface OAuthPendingConfirmation {
  attemptId: number;
  sellerId: string;
  confirmationExpiresAt: string;
}

export interface OAuthStatus {
  binding: OAuthBinding | null;
  pendingConfirmation: OAuthPendingConfirmation | null;
  authorizationInProgress: boolean;
  legacyTokenConfigured: boolean;
  credentialStatus: CredentialStatus;
  commercialAction?: 'link' | 'reconnect' | 'confirm' | 'busy' | 'review';
}

export interface OAuthBinding {
  id: number;
  accountId: number;
  applicationId: string;
  environment: MpEnvironment;
  sellerId: string;
  credentialRevision: number;
  connectedAt: string;
  disconnectedAt: string | null;
  expiresAt: string;
}

export class MpOAuthError extends Error {
  constructor(readonly code: 'INVALID_INPUT' | 'NOT_AUTHORIZED' | 'NOT_FOUND' | 'PET_COMMERCIAL_UNAVAILABLE'
    | 'SELLER_CHANGE_UNAVAILABLE' | 'LEGACY_REQUIRES_REVIEW' | 'REVISION_CONFLICT'
    | 'ATTEMPT_UNAVAILABLE' | 'CREDENTIAL_UNAVAILABLE' | 'PERSISTENCE_UNAVAILABLE'
    | 'AUTHORIZATION_BUSY' | 'EXCHANGE_REVIEW_REQUIRED' | 'RECONNECT_REQUIRED'
    | 'UNLINK_DEPOSITS_ENABLED' | 'UNLINK_OBLIGATIONS_PENDING') {
    super(`MP_OAUTH_${code}`);
    this.name = 'MpOAuthError';
  }
}

export type OAuthUnlinkReason = 'checkout_open' | 'payment_in_progress' | 'financial_review'
  | 'service_not_completed' | 'historical_receiver_unavailable' | 'financial_result_unverified';
export interface OAuthUnlinkObligation {
  operationId: string;
  turnoId: number;
  reason: OAuthUnlinkReason;
}
export class OAuthUnlinkObligationsError extends MpOAuthError {
  constructor(readonly obligations: readonly OAuthUnlinkObligation[], readonly hasMore: boolean) {
    super('UNLINK_OBLIGATIONS_PENDING');
  }
}

export function validateContext(context: OAuthContext): void {
  if (!context || !validId(context.localId) || !validId(context.userId)
    || !validMpId(context.applicationId) || !['test', 'production'].includes(context.environment)) {
    throw new MpOAuthError('INVALID_INPUT');
  }
}

export function validId(id: unknown): id is number {
  return typeof id === 'number' && Number.isInteger(id) && id > 0 && id <= 2147483647;
}

export function validMpId(id: unknown): id is string {
  return typeof id === 'string' && /^[1-9][0-9]{0,31}$/.test(id);
}
