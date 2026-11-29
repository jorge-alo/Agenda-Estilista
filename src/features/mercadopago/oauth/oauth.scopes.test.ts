import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasRequiredOAuthScopes,isOAuthScopeToken } from './oauth.scopes';

test('scope-token accepts the RFC 6749 ASCII alphabet, not quotes, backslash, controls or Unicode',()=>{
  const alphabet="!#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[]^_`abcdefghijklmnopqrstuvwxyz{|}~";
  for(let code=0;code<256;code++){
    const char=String.fromCharCode(code);
    assert.equal(isOAuthScopeToken(char),alphabet.includes(char),`ASCII/byte ${code}`);
  }
  for(const value of ['',null,42,'é','\u00a0','\u2028','read\n','read write'])assert.equal(isOAuthScopeToken(value),false);
  assert.equal(isOAuthScopeToken('a'.repeat(64)),true);
  assert.equal(isOAuthScopeToken('a'.repeat(65)),false);
});

test('syntactically valid scopes never imply any required permission',()=>{
  const required=['read','write','offline_access'];
  assert.equal(hasRequiredOAuthScopes([...required,'https://example.test/Scope','9Custom']),true);
  for(const missing of required){
    assert.equal(hasRequiredOAuthScopes(required.filter(scope=>scope!==missing)),false);
    for(const replacement of [missing.toUpperCase(),`${missing}/extra`,`${missing}:extra`]){
      assert.equal(isOAuthScopeToken(replacement),true);
      assert.equal(hasRequiredOAuthScopes([...required.filter(scope=>scope!==missing),replacement]),false);
    }
  }
});
