import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { inspectLocalFinancialConfiguration } from './financial.configuration';
import { resolvePetFinancialPolicy, PetFinancialConfigurationError } from './financial.policy';

function environment() { return {
  NODE_ENV:'test',MP_DEPOSITS_LOCAL_SANDBOX:'true',DB_HOST:'127.0.0.1',DB_PORT:'3307',DB_NAME:'agenda_db',
  MP_DEPOSITS_CLIENT_ID:'54321',MP_DEPOSITS_CLIENT_SECRET:'fixture-private',MP_DEPOSITS_ENVIRONMENT:'production',
  MP_DEPOSITS_REDIRECT_URI:'https://callback.test/api/mercadopago/oauth/callback',FRONTEND_URL:'https://localhost:5173',
  CORS_ORIGINS:'https://localhost:5173',MP_CREDENTIALS_ACTIVE_KEY_ID:'v1',MP_CREDENTIALS_ENCRYPTION_KEY_V1:randomBytes(32).toString('base64'),
  PET_FINANCIAL_PROFILE:'local_test',PET_FINANCIAL_LOCAL_ID:'11',PET_FINANCIAL_LOCAL_BINDING_ID:'22',PET_FINANCIAL_LOCAL_SELLER_ID:'7654321',
  PET_BOOKING_MODE:'required',PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'false',PET_FINANCIAL_RECONCILIATION_ENABLED:'false',
}; }
test('financial configuration: complete process configuration is prepared but execution/creation remain OFF',()=>{
  const env=environment(),report=inspectLocalFinancialConfiguration(env),policy=resolvePetFinancialPolicy(env);
  assert.equal(report.configurationReady,true);assert.equal(report.executionAuthorized,false);assert.equal(report.creationAuthorized,false);
  assert.equal(report.remoteCallsPerformed,false);assert.equal(report.providerCertification,'pending');
  assert.equal(policy.executionEnabled,false);assert.equal(policy.creationEnabled,false);
  const serialized=JSON.stringify(report);
  for(const field of ['MP_DEPOSITS_CLIENT_SECRET','MP_CREDENTIALS_ENCRYPTION_KEY_V1','MP_DEPOSITS_CLIENT_ID',
    'PET_FINANCIAL_LOCAL_ID','PET_FINANCIAL_LOCAL_BINDING_ID','PET_FINANCIAL_LOCAL_SELLER_ID','FRONTEND_URL'] as const)assert.ok(!serialized.includes(env[field]));
});
test('financial configuration: empty/invalid config produces only fixed names and booleans, without errors or side effects',()=>{
  const report=inspectLocalFinancialConfiguration({});assert.equal(report.configurationReady,false);assert.equal(report.executionAuthorized,false);
  assert.ok(Object.values(report.checks).every(value=>typeof value==='boolean'));
  const failed=inspectLocalFinancialConfiguration({...environment(),MP_DEPOSITS_CLIENT_SECRET:'PRIVATE INVALID VALUE',FRONTEND_URL:'not-a-url-private'});
  assert.equal(failed.configurationReady,false);assert.ok(!JSON.stringify(failed).includes('PRIVATE'));
});
test('financial configuration: opt-in cannot bypass HTTPS, CORS, DB, keyring, callback, scope or scheduler guards',()=>{
  const patches:Record<string,string|undefined>[]=[{FRONTEND_URL:'http://localhost:5173'},{FRONTEND_URL:'https://localhost:5173/path'},
    {CORS_ORIGINS:'https://localhost:5174'},{CORS_ORIGINS:'*'},{DB_HOST:'remote.invalid'},
    {MP_CREDENTIALS_ENCRYPTION_KEY_V1:undefined},{MP_DEPOSITS_REDIRECT_URI:'http://callback.test'},
    {PET_FINANCIAL_LOCAL_BINDING_ID:undefined},{PET_FINANCIAL_LOCAL_SELLER_ID:undefined},
    {PET_BOOKING_MODE:'invalid'},{PET_FINANCIAL_RECONCILIATION_ENABLED:'true'},{PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'TRUE'}];
  for(const patch of patches){const env={...environment(),PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'true',...patch};
    assert.equal(inspectLocalFinancialConfiguration(env).configurationReady,false);
    assert.throws(()=>resolvePetFinancialPolicy(env),PetFinancialConfigurationError);
  }
});
test('financial configuration: explicit local execution enables creation only for required and never enables global scheduler',()=>{
  const env={...environment(),PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'true'},policy=resolvePetFinancialPolicy(env);
  assert.equal(policy.executionEnabled,true);assert.equal(policy.creationEnabled,true);
  assert.equal(inspectLocalFinancialConfiguration(env).checks.globalSchedulerOff,true);
  const pilot=resolvePetFinancialPolicy({...env,PET_BOOKING_MODE:'pilot_compatible'});
  assert.equal(pilot.executionEnabled,true);assert.equal(pilot.creationEnabled,false);
  for(const profile of ['disabled','reconciliation'])assert.throws(()=>resolvePetFinancialPolicy({...env,PET_FINANCIAL_PROFILE:profile}),PetFinancialConfigurationError);
});
