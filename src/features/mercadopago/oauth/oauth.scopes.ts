export const REQUIRED_OAUTH_SCOPES:readonly string[]=['offline_access','read','write'];

/** RFC 6749 §3.3 scope-token, with the existing application limit of 64 ASCII characters. */
export function isOAuthScopeToken(value:unknown):value is string{
  return typeof value==='string'&&value.length>0&&value.length<=64
    &&!/[^\x21\x23-\x5b\x5d-\x7e]/.test(value);
}

// Syntax does not confer permissions: names are opaque and case-sensitive.
export function hasRequiredOAuthScopes(scopes:readonly string[]):boolean{
  return REQUIRED_OAUTH_SCOPES.every(scope=>scopes.includes(scope));
}
