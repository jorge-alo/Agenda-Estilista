import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectRetainedScopes } from './oauth.retained-inspection';
import type { OAuthTokenResult } from './oauth.types';

const sample=(scopes:string[]):OAuthTokenResult=>({sellerId:'PRIVATE_SELLER_SENTINEL',accessToken:'PRIVATE_ACCESS_SENTINEL',
  refreshToken:'PRIVATE_REFRESH_SENTINEL',scopes,expiresInSeconds:3600,environment:'production'});

test('retained scope inspector outputs only normalized names, their count and empty flag',()=>{
  const result=inspectRetainedScopes(sample(['write','read','offline_access','read']));
  assert.deepEqual(result,{normalizedScopes:['offline_access','read','write'],count:3,empty:false});
  assert.deepEqual(Object.keys(result).sort(),['count','empty','normalizedScopes']);
  const serialized=JSON.stringify(result);for(const secret of ['PRIVATE_SELLER_SENTINEL','PRIVATE_ACCESS_SENTINEL','PRIVATE_REFRESH_SENTINEL','production']){
    assert.ok(!serialized.includes(secret));
  }
});

test('retained scope inspector distinguishes empty set and rejects malformed scope data',()=>{
  assert.deepEqual(inspectRetainedScopes(sample([])),{normalizedScopes:[],count:0,empty:true});
  assert.throws(()=>inspectRetainedScopes(sample(['read','bad scope'])));
  assert.deepEqual(inspectRetainedScopes(sample(['https://example.test/Scope','9Custom','read'])),{
    normalizedScopes:['9Custom','https://example.test/Scope','read'],count:3,empty:false,
  });
  for(const scope of ['bad"value','bad\\value','read\n','é'])assert.throws(()=>inspectRetainedScopes(sample([scope])));
});
