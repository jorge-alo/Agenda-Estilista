import type { OAuthTokenResult } from './oauth.types';
import { isOAuthScopeToken } from './oauth.scopes';

export interface RetainedScopeInspection { normalizedScopes:string[];count:number;empty:boolean }

/** Returns only the normalized scope names; never copies token/envelope/identity metadata. */
export function inspectRetainedScopes(result:OAuthTokenResult):RetainedScopeInspection{
  if(!result||!Array.isArray(result.scopes)||result.scopes.length>32
    ||!result.scopes.every(isOAuthScopeToken)||result.scopes.join(' ').length>2048)throw new Error('RETAINED_SCOPE_SET_UNAVAILABLE');
  const normalizedScopes=[...new Set(result.scopes)].sort();
  return{normalizedScopes,count:normalizedScopes.length,empty:normalizedScopes.length===0};
}
