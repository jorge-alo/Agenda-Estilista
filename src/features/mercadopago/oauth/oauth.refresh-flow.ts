import type { ExchangedOAuthGrant, OAuthTokenResult } from './oauth.types';
import { MpOAuthError } from './oauth.types';
import { MpOAuthProviderError } from './oauth.provider';
import type { createFinancialOAuthStore } from './oauth.store';

type RefreshStore = Omit<ReturnType<typeof createFinancialOAuthStore>, 'readUsableAccess'>;

/** One protocol for both principals. Authorization is enforced by the bound store in every phase. */
export async function executeOAuthRefresh(store: RefreshStore, exchange: (
  input: Awaited<ReturnType<RefreshStore['dispatchRefresh']>>,
  retain: (result: OAuthTokenResult) => Promise<void>,
) => Promise<ExchangedOAuthGrant>): Promise<{ status: 'ready' | 'renewed' }> {
  const prepared = await store.prepareRefresh();
  if (prepared.status === 'ready') return { status: 'ready' };
  try {
    const dispatch = await store.dispatchRefresh(prepared.operationId);
    const result = await exchange(dispatch, retained => store.retainRefreshResult(prepared.operationId, retained));
    await store.verifyRefreshResult(prepared.operationId, result);
    await store.commitRefresh(prepared.operationId);
    return { status: 'renewed' };
  } catch (error: unknown) {
    if (error instanceof MpOAuthProviderError && error.rejected) {
      await store.rejectRefresh(prepared.operationId);
      throw new MpOAuthError('RECONNECT_REQUIRED');
    }
    await store.failRefresh(prepared.operationId);
    throw error instanceof MpOAuthError ? error : new MpOAuthError('EXCHANGE_REVIEW_REQUIRED');
  }
}
