import type { FinancialOAuthContext } from '../../mercadopago/oauth/oauth.types';

/** No secret-bearing enumerable field, JSON representation or refresh token crosses this boundary. */
export class FinancialCredential {
  #token: string;
  constructor(readonly localId: number, readonly operationId: string, readonly purpose: FinancialOAuthContext['purpose'],
    readonly applicationId: string, readonly environment: FinancialOAuthContext['environment'], readonly accountId: number,
    readonly bindingId: number, readonly sellerId: string, readonly credentialRevision: number, readonly expiresAt: string, token: string) {
    this.#token = token;
  }
  authorization(): string { return `Bearer ${this.#token}`; }
}
