import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import type { Pool } from 'mysql2/promise';
import { effectiveDeposit, publicBookingMode } from './booking.policy';
import { createPetFinancialRuntime } from './financial.runtime';
import { financialScopeFilter, matchesFinancialScope, resolvePetFinancialPolicy, resolveProductionPilotContract,
  PetFinancialConfigurationError,isPilotPaymentMethod,resolvePilotPaymentMethod } from './financial.policy';

function pilotEnvironment():Record<string,string|undefined>{return {
  NODE_ENV:'production',MP_DEPOSITS_LOCAL_SANDBOX:'false',MP_DEPOSITS_CLIENT_ID:'456',MP_DEPOSITS_ENVIRONMENT:'production',
  PET_BOOKING_MODE:'pilot_compatible',PET_FINANCIAL_PROFILE:'production_pilot',PET_FINANCIAL_PILOT_LOCAL_ID:'10',
  PET_FINANCIAL_PILOT_CLIENT_ID:'11',PET_FINANCIAL_PILOT_BINDING_ID:'12',PET_FINANCIAL_PILOT_SELLER_ID:'123',
  PET_FINANCIAL_PILOT_AMOUNT:'1.00',PET_FINANCIAL_PILOT_STARTS_AT:'2026-11-30T10:00:00.000Z',
  PET_FINANCIAL_PILOT_ENDS_AT:'2026-11-30T11:00:00.000Z',PET_FINANCIAL_PILOT_CREATION_ENABLED:'false',
  PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'false',PET_FINANCIAL_RECONCILIATION_ENABLED:'false',
};}

test('experimental balance: only the canonical flag and production creation tuple enable absence',()=>{
  const flag='PET_FINANCIAL_PILOT_ALLOW_ACCOUNT_MONEY_CATALOG_ABSENCE';
  const env={...pilotEnvironment(),[flag]:'true',PET_FINANCIAL_PILOT_LOCAL_ID:'8',PET_FINANCIAL_PILOT_CLIENT_ID:'15',
    PET_FINANCIAL_PILOT_BINDING_ID:'1',PET_FINANCIAL_PILOT_AMOUNT:'100.00',PET_FINANCIAL_PILOT_CREATION_ENABLED:'true',
    PET_FINANCIAL_RECONCILIATION_ENABLED:'true',PET_FINANCIAL_PILOT_PAYMENT_METHOD_ID:'account_money',
    PET_FINANCIAL_PILOT_PAYMENT_TYPE_ID:'account_money',MP_DEPOSITS_CLIENT_SECRET:'fixture-only',FRONTEND_URL:'https://fixture.test',
    MP_CREDENTIALS_ACTIVE_KEY_ID:'v1',MP_CREDENTIALS_ENCRYPTION_KEY_V1:randomBytes(32).toString('base64')};
  for(const [patch,expected] of [[{},true],[{[flag]:undefined},false],[{[flag]:'false'},false],[{[flag]:'TRUE'},false],
    [{PET_FINANCIAL_PILOT_LOCAL_ID:'9'},false],[{PET_FINANCIAL_PILOT_CLIENT_ID:'14'},false],
    [{PET_FINANCIAL_PILOT_BINDING_ID:'2'},false],[{PET_FINANCIAL_PILOT_AMOUNT:'99.99'},false],
    [{PET_FINANCIAL_PILOT_PAYMENT_METHOD_ID:'visa',PET_FINANCIAL_PILOT_PAYMENT_TYPE_ID:'credit_card'},false],
    [{PET_FINANCIAL_PILOT_CREATION_ENABLED:'false'},false]] as const){
    const policy=resolvePetFinancialPolicy({...env,...patch});
    assert.equal(policy.profile,'production_pilot');assert.equal(policy.allowAccountMoneyCatalogueAbsence,expected);
    assert.equal(policy.executionEnabled,true);
  }
  for(const patch of [{NODE_ENV:'test'},{MP_DEPOSITS_ENVIRONMENT:'test'},{PET_FINANCIAL_PILOT_SELLER_ID:undefined}]){
    assert.throws(()=>resolvePetFinancialPolicy({...env,...patch}),PetFinancialConfigurationError);
  }
});

test('production pilot: immutable fixed contract, creation defaults OFF, independent reconciliation opt-in',()=>{
  const env=pilotEnvironment(),off=resolvePetFinancialPolicy(env);
  assert.equal(off.profile,'production_pilot');assert.equal(off.creationEnabled,false);assert.equal(off.executionEnabled,false);
  assert.equal(off.pilot.operationLimit,1);assert.equal(off.pilot.slug,'pelu2');assert.equal(off.predeploy,'operator_authorization_required');
  assert.ok(Object.isFrozen(off.pilot)&&Object.isFrozen(off.scope.pilot));
  env.PET_FINANCIAL_PILOT_AMOUNT='99.00';assert.equal(off.pilot.amount,'1.00');
  const recovering=resolvePetFinancialPolicy({...pilotEnvironment(),PET_FINANCIAL_RECONCILIATION_ENABLED:'true'});
  assert.equal(recovering.executionEnabled,true);assert.equal(recovering.creationEnabled,false);
});

test('production pilot: no flag, malformed scope or global required mode can bypass pending predeploy',()=>{
  for(const patch of [{NODE_ENV:'test'},{MP_DEPOSITS_LOCAL_SANDBOX:'true'},{MP_DEPOSITS_LOCAL_SANDBOX:'FALSE'},{MP_DEPOSITS_ENVIRONMENT:'test'},
    {PET_BOOKING_MODE:'required'},{PET_FINANCIAL_PILOT_LOCAL_ID:undefined},{PET_FINANCIAL_PILOT_CLIENT_ID:'0'},
    {PET_FINANCIAL_PILOT_BINDING_ID:'01'},{PET_FINANCIAL_PILOT_SELLER_ID:undefined},
    {PET_FINANCIAL_PILOT_SELLER_ID:'test-user'},{PET_FINANCIAL_PILOT_AMOUNT:'0.00'},
    {PET_FINANCIAL_PILOT_AMOUNT:'1'},{PET_FINANCIAL_PILOT_ENDS_AT:'2026-11-30T10:00:00.000Z'},
    {PET_FINANCIAL_PILOT_STARTS_AT:'2026-02-30T10:00:00.000Z'},
    {PET_FINANCIAL_PILOT_CREATION_ENABLED:'true'},{PET_FINANCIAL_RECONCILIATION_ENABLED:'TRUE'},
    {PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'true'}]){
    assert.throws(()=>resolvePetFinancialPolicy({...pilotEnvironment(),...patch}),PetFinancialConfigurationError);
  }
});

test('production pilot: only pelu2 AND the authenticated test customer receive a required deposit contract',()=>{
  const env=pilotEnvironment(),saved={pet_deposit_enabled:1,pet_deposit_amount:'7500.00'};
  const target={localId:10,clienteId:11,slug:'pelu2'};
  assert.equal(publicBookingMode(env,target),'required');
  // The planned amount is fixed; disabling local settings must not produce a free fallback for this cohort.
  assert.deepEqual(effectiveDeposit('required',{pet_deposit_enabled:0,pet_deposit_amount:null},target,env),{required:true,amount:'1.00'});
  for(const outsider of [{...target,clienteId:99},{...target,localId:99},{...target,slug:'otro-pet'},undefined]){
    assert.equal(publicBookingMode(env,outsider),'pilot_compatible');
    assert.deepEqual(effectiveDeposit(publicBookingMode(env,outsider),saved,outsider,env),{required:false,amount:null});
  }
  assert.equal(publicBookingMode({PET_BOOKING_MODE:'required',PET_FINANCIAL_PILOT_LOCAL_ID:String(target.localId)},target),'required');
  assert.equal(publicBookingMode({PET_BOOKING_MODE:'required'},target),'pilot_compatible');
});

test('production pilot: reconciliation scope includes tenant/customer/original receiver/amount and admitted operations only',()=>{
  const policy=resolvePetFinancialPolicy(pilotEnvironment());assert.equal(policy.profile,'production_pilot');
  const {sql,values}=financialScopeFilter(policy.scope);
  assert.match(sql,/cliente_original_id=\?/);assert.match(sql,/create_admitted_at IS NOT NULL/);assert.match(sql,/slug=\?/);
  assert.deepEqual(values,['456','production',10,12,'123',11,'1.00','pelu2']);
  const own={local_id:10,cliente_original_id:11,application_id:'456',environment:'production',binding_id:12,seller_id:'123',amount:'1.00'};
  assert.equal(matchesFinancialScope(policy.scope,own),true);
  for(const patch of [{local_id:20},{cliente_original_id:20},{application_id:'999'},{environment:'test'},
    {binding_id:20},{seller_id:'999'},{amount:'2.00'}])assert.equal(matchesFinancialScope(policy.scope,{...own,...patch}),false);
  assert.equal(resolveProductionPilotContract(pilotEnvironment()).operationLimit,1);
});

test('production pilot OFF: constructing or invoking runtime cannot read DB, keyring, refresh or send HTTP',async()=>{
  const db={query(){throw new Error('DB_FORBIDDEN');},getConnection(){throw new Error('DB_FORBIDDEN');}} as unknown as Pick<Pool,'query'|'getConnection'>;
  const runtime=createPetFinancialRuntime({db,env:pilotEnvironment(),fetchImpl:async()=>{throw new Error('HTTP_FORBIDDEN');}})!;
  assert.deepEqual(await runtime.dispatcher.dispatchCreation(10,'ignored'),{status:'disabled'});
  assert.deepEqual(await runtime.reconciler.runOperation(10,'ignored'),{status:'disabled'});
  assert.deepEqual(await runtime.reconciler.runCycle(),{locals:0,processed:0,deferred:0,failures:0,nextLocalId:0});
  assert.deepEqual(await runtime.inspectLocalOperation('ignored'),{status:'disabled'});
});

test('stage A phases: credential preparation, admitted send and recovery have disjoint creation predicates and the same tuple',()=>{
  const policy=resolvePetFinancialPolicy(pilotEnvironment());assert.equal(policy.profile,'production_pilot');
  const recovery=financialScopeFilter(policy.scope),prepared=financialScopeFilter(policy.scope,'o','creation_credentials');
  const send=financialScopeFilter(policy.scope,'o','creation_dispatch');
  assert.deepEqual(prepared.values,recovery.values);assert.deepEqual(send.values,recovery.values);
  assert.match(prepared.sql,/create_admitted_at IS NULL/);assert.match(prepared.sql,/checkout_state='prepared'/);
  assert.match(prepared.sql,/claim_id IS NULL/);
  assert.match(send.sql,/create_admitted_at IS NOT NULL/);assert.match(send.sql,/claim_action='create'/);
  assert.match(send.sql,/claim_expires_at>UTC_TIMESTAMP\(3\)/);
  assert.match(recovery.sql,/create_admitted_at IS NOT NULL/);assert.doesNotMatch(recovery.sql,/checkout_state|claim_action|claim_expires_at/);
  assert.equal(policy.creationEnabled,false);assert.equal(policy.predeploy,'operator_authorization_required');
});

test('B2 policy: creation requires recovery plus a concrete card method, captured immutably and never required for recovery OFF-creation',()=>{
  const base={...pilotEnvironment(),PET_FINANCIAL_RECONCILIATION_ENABLED:'true',PET_FINANCIAL_PILOT_CREATION_ENABLED:'true',
    PET_FINANCIAL_PILOT_PAYMENT_METHOD_ID:'visa',PET_FINANCIAL_PILOT_PAYMENT_TYPE_ID:'credit_card',
    MP_DEPOSITS_CLIENT_SECRET:'fixture-only',FRONTEND_URL:'https://fixture.test',
    MP_CREDENTIALS_ACTIVE_KEY_ID:'v1',MP_CREDENTIALS_ENCRYPTION_KEY_V1:randomBytes(32).toString('base64')};
  const policy=resolvePetFinancialPolicy(base);assert.equal(policy.profile,'production_pilot');assert.equal(policy.creationEnabled,true);
  assert.deepEqual(policy.paymentMethod,{id:'visa',type:'credit_card'});assert.ok(Object.isFrozen(policy.paymentMethod));
  base.PET_FINANCIAL_PILOT_PAYMENT_METHOD_ID='master';assert.equal(policy.paymentMethod?.id,'visa');
  for(const patch of [{PET_FINANCIAL_RECONCILIATION_ENABLED:'false'},{PET_FINANCIAL_PILOT_PAYMENT_METHOD_ID:undefined},
    {PET_FINANCIAL_PILOT_PAYMENT_METHOD_ID:'../visa'},{PET_FINANCIAL_PILOT_PAYMENT_TYPE_ID:undefined},
    {PET_FINANCIAL_PILOT_PAYMENT_TYPE_ID:'ticket'},{MP_DEPOSITS_CLIENT_SECRET:undefined},{MP_CREDENTIALS_ENCRYPTION_KEY_V1:undefined},
    {FRONTEND_URL:'http://fixture.test'}])assert.throws(()=>resolvePetFinancialPolicy({...base,...patch}),PetFinancialConfigurationError);
  const recovery=resolvePetFinancialPolicy({...base,PET_FINANCIAL_PILOT_CREATION_ENABLED:'false',PET_FINANCIAL_PILOT_PAYMENT_TYPE_ID:'invalid'});
  assert.equal(recovery.profile,'production_pilot');assert.equal(recovery.executionEnabled,true);assert.equal(recovery.paymentMethod,null);
});

test('account money policy: only the exact pair is added, with cards preserved and wallet aliases/crossed pairs rejected',()=>{
  for(const method of [{id:'visa',type:'credit_card'},{id:'debvisa',type:'debit_card'},{id:'account_money',type:'account_money'}]){
    assert.equal(isPilotPaymentMethod(method),true);
    const selected=resolvePilotPaymentMethod({PET_FINANCIAL_PILOT_PAYMENT_METHOD_ID:method.id,PET_FINANCIAL_PILOT_PAYMENT_TYPE_ID:method.type});
    assert.deepEqual(selected,method);assert.ok(Object.isFrozen(selected));
  }
  for(const method of [{id:'visa',type:'account_money'},{id:'account_money',type:'credit_card'},{id:'account_money',type:'debit_card'},
    {id:'wallet',type:'account_money'},{id:'account_money',type:'wallet'},{id:'account_money',type:'digital_wallet'},
    {id:'account_money',type:'ticket'},{id:'../account_money',type:'account_money'}]){
    assert.equal(isPilotPaymentMethod(method),false);
    assert.throws(()=>resolvePilotPaymentMethod({PET_FINANCIAL_PILOT_PAYMENT_METHOD_ID:method.id,PET_FINANCIAL_PILOT_PAYMENT_TYPE_ID:method.type}),PetFinancialConfigurationError);
  }
  for(const value of [null,undefined,[],{},Object.create(null),{id:1,type:'account_money'},{id:'account_money',type:{}}])assert.equal(isPilotPaymentMethod(value),false);
});

test('account money policy: eligibility does not open gates, and recovery ignores missing or invalid creation-only selection',()=>{
  const env={...pilotEnvironment(),PET_FINANCIAL_RECONCILIATION_ENABLED:'true',PET_FINANCIAL_PILOT_CREATION_ENABLED:'true',
    PET_FINANCIAL_PILOT_PAYMENT_METHOD_ID:'account_money',PET_FINANCIAL_PILOT_PAYMENT_TYPE_ID:'account_money',
    MP_DEPOSITS_CLIENT_SECRET:'fixture-only',FRONTEND_URL:'https://fixture.test',
    MP_CREDENTIALS_ACTIVE_KEY_ID:'v1',MP_CREDENTIALS_ENCRYPTION_KEY_V1:randomBytes(32).toString('base64')};
  const ready=resolvePetFinancialPolicy(env);assert.equal(ready.profile,'production_pilot');
  assert.deepEqual(ready.paymentMethod,{id:'account_money',type:'account_money'});assert.ok(Object.isFrozen(ready.paymentMethod));
  env.PET_FINANCIAL_PILOT_PAYMENT_METHOD_ID='visa';assert.equal(ready.paymentMethod?.id,'account_money');
  assert.throws(()=>resolvePetFinancialPolicy(env),PetFinancialConfigurationError);
  const recovery=resolvePetFinancialPolicy({...env,PET_FINANCIAL_PILOT_CREATION_ENABLED:'false'});
  assert.equal(recovery.profile,'production_pilot');assert.equal(recovery.creationEnabled,false);assert.equal(recovery.paymentMethod,null);
  const off=resolvePetFinancialPolicy({...env,PET_FINANCIAL_PROFILE:'disabled',PET_FINANCIAL_PILOT_CREATION_ENABLED:'false',PET_FINANCIAL_RECONCILIATION_ENABLED:'false'});
  assert.equal(off.executionEnabled,false);assert.equal(off.creationEnabled,false);
});

test('SQ policy: budget defaults to one, accepts ten and explicit expansion, with immutable snapshots',()=>{
  const env={...pilotEnvironment(),PET_FINANCIAL_PILOT_CREATION_ENABLED:'true'};
  assert.equal(resolveProductionPilotContract(env).operationLimit,1);
  const configured={...env,PET_FINANCIAL_PILOT_MAX_OPERATIONS:'10'},pilot=resolveProductionPilotContract(configured);
  assert.equal(pilot.operationLimit,10);assert.ok(Object.isFrozen(pilot));
  configured.PET_FINANCIAL_PILOT_MAX_OPERATIONS='11';assert.equal(pilot.operationLimit,10);
  assert.equal(resolveProductionPilotContract(configured).operationLimit,11);
  for(const value of ['', '0','-1','01',' 10','10 ','1.0','1e1','Infinity','NaN','true','9007199254740992']){
    assert.throws(()=>resolveProductionPilotContract({...env,PET_FINANCIAL_PILOT_MAX_OPERATIONS:value}),PetFinancialConfigurationError);
  }
});

test('SQ policy: invalid creation budget cannot block recovery, alter scope or open OFF gates',async()=>{
  const env={...pilotEnvironment(),PET_FINANCIAL_PILOT_MAX_OPERATIONS:'invalid'};
  const off=resolvePetFinancialPolicy(env),recovery=resolvePetFinancialPolicy({...env,PET_FINANCIAL_RECONCILIATION_ENABLED:'true'});
  assert.equal(off.profile,'production_pilot');assert.equal(off.executionEnabled,false);assert.equal(off.creationEnabled,false);
  assert.equal(recovery.profile,'production_pilot');assert.equal(recovery.executionEnabled,true);assert.equal(recovery.creationEnabled,false);
  assert.deepEqual(recovery.scope,off.scope);assert.doesNotMatch(financialScopeFilter(recovery.scope).sql,/quota|operationLimit/);
  const db={query(){throw new Error('DB_FORBIDDEN');},getConnection(){throw new Error('DB_FORBIDDEN');}} as unknown as Pick<Pool,'query'|'getConnection'>;
  const runtime=createPetFinancialRuntime({db,env,fetchImpl:async()=>{throw new Error('HTTP_FORBIDDEN');}})!;
  assert.deepEqual(await runtime.dispatcher.dispatchCreation(10,'ignored'),{status:'disabled'});
  assert.equal((await runtime.reconciler.runCycle()).processed,0);
});
