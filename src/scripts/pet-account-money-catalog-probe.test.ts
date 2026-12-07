import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProbeError, inspectCatalogue, resolveProbeEnvironment, summarizeAccountMoney, validatePersistedScope,
  type AccountMoneyMethod, type PersistedScopeRow } from './pet-account-money-catalog-probe';
import { FinancialCredential } from '../features/pet/payments/credentials';
import { createOrdersGateway, OrdersGatewayError } from '../features/pet/payments/orders.gateway';

const baseEnv: Record<string, string | undefined> = {
  NODE_ENV: 'production',
  MP_DEPOSITS_ENVIRONMENT: 'production',
  MP_DEPOSITS_CLIENT_ID: '8675677566655000',
  PET_FINANCIAL_PILOT_LOCAL_ID: '8',
  PET_FINANCIAL_PILOT_BINDING_ID: '920',
  PET_FINANCIAL_PILOT_SELLER_ID: '3879746772',
  PET_FINANCIAL_PILOT_AMOUNT: '100.00',
  PET_FINANCIAL_PILOT_PAYMENT_METHOD_ID: 'account_money',
  PET_FINANCIAL_PILOT_PAYMENT_TYPE_ID: 'account_money',
  DB_HOST: 'db.internal',
  DB_PORT: '3306',
  DB_USER: 'user',
  DB_PASSWORD: 'secret',
  DB_NAME: 'agenda',
};
const method: AccountMoneyMethod = { id: 'account_money', type: 'account_money' };
const GATES = ['PET_FINANCIAL_LOCAL_EXECUTION_ENABLED', 'PET_FINANCIAL_LOCAL_QUERY_ENABLED',
  'PET_FINANCIAL_RECONCILIATION_ENABLED', 'PET_FINANCIAL_PILOT_CREATION_ENABLED'];

function probeCode(fn: () => unknown): string {
  try { fn(); } catch (error) { return error instanceof ProbeError ? error.code : 'UNEXPECTED'; }
  return 'NO_ERROR';
}

function row(overrides: Record<string, unknown> = {}): PersistedScopeRow {
  return { binding_id: 920, local_id: 8, account_id: 5, application_id: '8675677566655000',
    environment: 'production', seller_id: '3879746772', credential_revision: 1,
    scopes: 'read write offline_access', credential_state: 'ready',
    expires_at: '2027-05-28T04:11:46.000000Z', connected_by: 3, slug: 'pelu2',
    business_type: 'PET_GROOMING', ...overrides } as PersistedScopeRow;
}

function catalogue(overrides: Record<string, unknown> = {}): Record<string, unknown>[] {
  return [{ id: 'account_money', payment_type_id: 'account_money', status: 'active',
    min_allowed_amount: '0.00', max_allowed_amount: '1000.00', ...overrides }];
}

test('probe env: exact scope resolves from inherited variables', () => {
  const cfg = resolveProbeEnvironment(baseEnv);
  assert.equal(cfg.localId, 8);
  assert.equal(cfg.bindingId, 920);
  assert.equal(cfg.sellerId, '3879746772');
  assert.equal(cfg.applicationId, '8675677566655000');
  assert.equal(cfg.amount, '100.00');
  assert.deepEqual(cfg.method, { id: 'account_money', type: 'account_money' });
  assert.equal(cfg.db.port, 3306);
});

test('probe env: every relevant financial gate must be OFF', () => {
  for (const gate of GATES) {
    assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, [gate]: 'true' })), 'PROBE_GATE_ENABLED');
    assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, [gate]: 'false' })), 'NO_ERROR');
  }
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, PET_FINANCIAL_PROFILE: 'local_test' })), 'PROBE_GATE_ENABLED');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, PET_FINANCIAL_PROFILE: 'unknown' })), 'PROBE_CONFIG_INVALID');
});

test('probe env: production app/environment and pilot ids fail closed', () => {
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, NODE_ENV: 'development' })), 'PROBE_CONFIG_INVALID');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, MP_DEPOSITS_ENVIRONMENT: 'test' })), 'PROBE_APP_ENV_MISMATCH');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, MP_DEPOSITS_CLIENT_ID: '0' })), 'PROBE_APP_ENV_MISMATCH');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, MP_DEPOSITS_LOCAL_SANDBOX: 'true' })), 'PROBE_CONFIG_INVALID');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, PET_FINANCIAL_PILOT_LOCAL_ID: '0' })), 'PROBE_CONFIG_INVALID');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, PET_FINANCIAL_PILOT_LOCAL_ID: '8.0' })), 'PROBE_CONFIG_INVALID');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, PET_FINANCIAL_PILOT_BINDING_ID: undefined })), 'PROBE_CONFIG_INVALID');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, PET_FINANCIAL_PILOT_SELLER_ID: '0' })), 'PROBE_SELLER_MISMATCH');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, PET_FINANCIAL_PILOT_AMOUNT: '0.00' })), 'PROBE_CONFIG_INVALID');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, PET_FINANCIAL_PILOT_AMOUNT: '100' })), 'PROBE_CONFIG_INVALID');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, PET_FINANCIAL_PILOT_PAYMENT_METHOD_ID: 'visa' })), 'PROBE_CONFIG_INVALID');
  assert.equal(probeCode(() => resolveProbeEnvironment({ ...baseEnv, DB_PASSWORD: undefined })), 'PROBE_CONFIG_INVALID');
});

test('persisted scope: exact local, binding, seller, application and environment match', () => {
  const cfg = resolveProbeEnvironment(baseEnv);
  assert.doesNotThrow(() => validatePersistedScope(row(), cfg));
  assert.equal(probeCode(() => validatePersistedScope(row({ binding_id: 1 }), cfg)), 'PROBE_BINDING_MISMATCH');
  assert.equal(probeCode(() => validatePersistedScope(row({ local_id: 9 }), cfg)), 'PROBE_LOCAL_MISMATCH');
  assert.equal(probeCode(() => validatePersistedScope(row({ slug: 'otro' }), cfg)), 'PROBE_LOCAL_MISMATCH');
  assert.equal(probeCode(() => validatePersistedScope(row({ business_type: 'BEAUTY' }), cfg)), 'PROBE_LOCAL_MISMATCH');
  assert.equal(probeCode(() => validatePersistedScope(row({ application_id: '1' }), cfg)), 'PROBE_APP_ENV_MISMATCH');
  assert.equal(probeCode(() => validatePersistedScope(row({ environment: 'test' }), cfg)), 'PROBE_APP_ENV_MISMATCH');
  assert.equal(probeCode(() => validatePersistedScope(row({ seller_id: '1' }), cfg)), 'PROBE_SELLER_MISMATCH');
  assert.equal(probeCode(() => validatePersistedScope(row({ credential_state: 'refreshing' }), cfg)), 'PROBE_CREDENTIAL_UNAVAILABLE');
  assert.equal(probeCode(() => validatePersistedScope(row({ scopes: 'read' }), cfg)), 'PROBE_CREDENTIAL_UNAVAILABLE');
  assert.equal(probeCode(() => validatePersistedScope(row({ connected_by: 0 }), cfg)), 'PROBE_SCOPE_MISMATCH');
});

test('catalogue: active account_money with amount within limits is the only success', () => {
  const summary = summarizeAccountMoney(catalogue({ processing_modes: ['aggregator'], additional_info_needed: ['x'] }), method, '100.00');
  assert.equal(summary.conclusion, 'catalogue_signal_ok');
  assert.equal(summary.accountMoneyPresent, true);
  assert.equal(summary.accountMoneyCount, 1);
  assert.equal(summary.amountWithinLimits, true);
  assert.equal(summary.status, 'active');
  assert.equal(summary.paymentTypeId, 'account_money');
  assert.deepEqual(summary.processingModes, ['aggregator']);
});

test('catalogue: absent, ambiguous, inactive, wrong type and limits are not success', () => {
  assert.equal(summarizeAccountMoney([], method, '100.00').conclusion, 'not_verified_absent');
  assert.equal(summarizeAccountMoney([...catalogue(), ...catalogue()], method, '100.00').conclusion, 'not_verified_ambiguous');
  assert.equal(summarizeAccountMoney(catalogue({ status: 'inactive' }), method, '100.00').conclusion, 'not_verified_inactive');
  assert.equal(summarizeAccountMoney(catalogue({ payment_type_id: 'credit_card' }), method, '100.00').conclusion, 'not_verified_type');
  assert.equal(summarizeAccountMoney(catalogue({ max_allowed_amount: '50.00' }), method, '100.00').conclusion, 'not_verified_limits');
  assert.equal(summarizeAccountMoney(catalogue({ min_allowed_amount: '200.00' }), method, '100.00').conclusion, 'not_verified_limits');
  assert.equal(summarizeAccountMoney(catalogue({ min_allowed_amount: '500.00', max_allowed_amount: '100.00' }), method, '100.00').conclusion, 'not_verified_limits');
  assert.equal(summarizeAccountMoney(catalogue({ min_allowed_amount: 'abc' }), method, '100.00').conclusion, 'not_verified_limits');
  assert.equal(summarizeAccountMoney(catalogue({ min_allowed_amount: undefined }), method, '100.00').conclusion, 'not_verified_limits');
});

test('catalogue: numeric limits and sanitized arrays are handled without inventing unlimited', () => {
  const summary = summarizeAccountMoney(catalogue({ min_allowed_amount: 0, max_allowed_amount: 1000,
    processing_modes: Array.from({ length: 12 }, (_, index) => `m${index}`), additional_info_needed: [1, 'x'] }), method, '100.00');
  assert.equal(summary.amountWithinLimits, true);
  assert.equal(summary.minAllowedAmount, '0');
  assert.equal(summary.maxAllowedAmount, '1000');
  assert.equal(summary.processingModes?.length, 10);
  assert.equal(summary.additionalInfoNeeded, null);
});

test('catalogue: malformed catalogue is rejected', () => {
  assert.equal(probeCode(() => summarizeAccountMoney({}, method, '100.00')), 'PROBE_CATALOGUE_INVALID');
  assert.equal(probeCode(() => summarizeAccountMoney(new Array(1001).fill({}), method, '100.00')), 'PROBE_CATALOGUE_INVALID');
});

test('preflight diagnostic permits reconciliation ON, but requires creation and Señas OFF and an exclusive binding',()=>{
  const env={...baseEnv, PET_FINANCIAL_PROFILE:'production_pilot',PET_FINANCIAL_RECONCILIATION_ENABLED:'true',
    PET_FINANCIAL_PILOT_CREATION_ENABLED:'false',PET_FINANCIAL_PILOT_BINDING_ID:'1',PET_FINANCIAL_PILOT_CLIENT_ID:'15',
    PET_FINANCIAL_PILOT_STARTS_AT:'2026-12-07T19:40:00.000Z',PET_FINANCIAL_PILOT_ENDS_AT:'2026-12-08T19:40:00.000Z',
    PET_FINANCIAL_PILOT_ALLOW_ACCOUNT_MONEY_CATALOG_ABSENCE:'true'};
  const cfg=resolveProbeEnvironment(env,true);
  assert.equal(cfg.diagnostic?.effectiveBlocker,'creation_off');
  assert.equal(cfg.diagnostic?.effectiveExceptionEnabled,false);
  assert.equal(cfg.diagnostic?.reconciliationEnabled,true);
  assert.equal(cfg.diagnostic?.configuredExceptionBlocker,null);
  assert.equal(resolveProbeEnvironment({...env,PET_FINANCIAL_PILOT_CLIENT_ID:'16'},true).diagnostic?.configuredExceptionBlocker,'cohort_mismatch');
  assert.equal(resolveProbeEnvironment({...env,PET_FINANCIAL_PILOT_ALLOW_ACCOUNT_MONEY_CATALOG_ABSENCE:'false'},true)
    .diagnostic?.configuredExceptionBlocker,'flag_not_true');
  for(const gate of GATES.filter(gate=>gate!=='PET_FINANCIAL_RECONCILIATION_ENABLED')){
    assert.equal(probeCode(()=>resolveProbeEnvironment({...env,[gate]:'true'},true)),'PROBE_GATE_ENABLED');
  }
  const scoped=row({binding_id:1,pet_deposit_enabled:0,shared_binding:0});
  assert.doesNotThrow(()=>validatePersistedScope(scoped,cfg));
  assert.equal(probeCode(()=>validatePersistedScope({...scoped,pet_deposit_enabled:1},cfg)),'PROBE_DEPOSITS_NOT_OFF');
  assert.equal(probeCode(()=>validatePersistedScope({...scoped,shared_binding:1},cfg)),'PROBE_SHARED_BINDING');
});

test('preflight diagnostic matches gateway decisions and emits only allowlisted structure',async t=>{
  const card={id:'visa',payment_type_id:'credit_card',status:'active'};
  const privateMarker='PRIVATE_SENTINEL';
  const cases:[string,()=>Response,string,string|undefined,string|undefined][]=[
    ['strict pass',()=>Response.json(catalogue()),'strict_pass',undefined,undefined],
    ['absence',()=>Response.json([card]),'experimental_absence_allowed',undefined,undefined],
    ['empty',()=>Response.json([]),'rejected','catalogue_empty','payment_methods.selected'],
    ['root shape',()=>Response.json({detail:privateMarker}),'rejected','catalogue_not_array','payment_methods.selected'],
    ['oversized array',()=>Response.json(Array(1001).fill(null)),'rejected','catalogue_too_many_rows','payment_methods.selected'],
    ['unknown field',()=>Response.json([{...card,[privateMarker]:privateMarker}]),'rejected','unknown_field','payment_methods.selected'],
    ['field type',()=>Response.json([{...card,settings:privateMarker}]),'rejected','field_type_invalid','payment_methods.selected'],
    ['duplicate row',()=>Response.json([card,card]),'rejected','duplicate_id','payment_methods.selected'],
    ['nested balance signal',()=>Response.json([{...card,settings:[{[privateMarker]:'account_money'}]}]),'rejected','balance_signal','payment_methods.selected'],
    ['inverted range',()=>Response.json([{...card,min_allowed_amount:9,max_allowed_amount:1}]),'rejected','row_limits_inverted','payment_methods.selected'],
    ['listed twice',()=>Response.json([...catalogue(),...catalogue()]),'rejected','method_duplicate','payment_methods.selected'],
    ['listed wrong type',()=>Response.json(catalogue({payment_type_id:'credit_card'})),'rejected','method_type_mismatch','payment_methods.selected'],
    ['listed inactive',()=>Response.json(catalogue({status:'inactive'})),'rejected','method_inactive','payment_methods.selected'],
    ['listed invalid limits',()=>Response.json(catalogue({min_allowed_amount:null})),'rejected','method_limits_invalid','payment_methods.limits'],
    ['listed outside limits',()=>Response.json(catalogue({max_allowed_amount:'99.99'})),'rejected','method_amount_outside_limits','payment_methods.limits'],
    ['non-200',()=>Response.json([card],{status:201}),'rejected','http_not_200','payment_methods.selected'],
    ['non-JSON type',()=>new Response(JSON.stringify([card]),{headers:{'content-type':`text/${privateMarker}`}}),'rejected','content_type_not_json','payment_methods.selected'],
    ['missing body',()=>new Response(null),'rejected','body_missing','body'],
    ['invalid UTF-8',()=>new Response(Uint8Array.from([91,34,255,34,93]),{headers:{'content-type':'application/json'}}),'rejected','utf8_invalid','body'],
    ['malformed JSON',()=>new Response(`{${privateMarker}`),'rejected','json_invalid','body'],
    ['body limit',()=>new Response(' '.repeat(65537)),'rejected','body_over_limit','body'],
  ];
  for(const [name,response,decision,rule,field] of cases)await t.test(name,async()=>{
    let calls=0;
    const transport:typeof fetch=async(url,options)=>{
      calls++;assert.equal(url,'https://api.mercadopago.com/v1/payment_methods');
      assert.equal(options?.method,'GET');assert.equal(options?.redirect,'error');return response();
    };
    const report=await inspectCatalogue(privateMarker,{method,amount:'100.00'},transport);
    assert.equal(calls,1);assert.equal(report.decision,decision);assert.equal(report.issue?.rule,rule);
    assert.ok(!JSON.stringify(report).includes(privateMarker));
    const credential=new FinancialCredential(8,'00000000-0000-4000-8000-000000000000','creation','123','production',2,1,'456',1,
      '2099-01-01T00:00:00.000Z',privateMarker);
    let result:Record<string,unknown>|undefined;
    const read=createOrdersGateway(transport).readPaymentMethod(credential,method,'100.00',{
      id:'fixture',record:async(phase,facts)=>{if(phase==='result')result=facts;},
    },true);
    if(decision==='rejected')await assert.rejects(read,err=>err instanceof OrdersGatewayError&&err.field===field);
    else await read;
    assert.equal(calls,2);
    assert.equal(result?.catalogueDecision,decision==='experimental_absence_allowed'?decision:undefined);
    assert.equal(result?.outcome==='parsed',decision!=='rejected');
  });
});
