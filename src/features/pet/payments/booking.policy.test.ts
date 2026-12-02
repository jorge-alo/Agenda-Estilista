import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PoolConnection } from 'mysql2/promise';
import { effectiveDeposit, publicBookingMode, readDepositIntegration } from './booking.policy';
import { BookingOperationError } from './bookingOperation';
import { randomBytes } from 'node:crypto';

test('booking policy: default pilot, explicit required and invalid server mode fails closed', () => {
  const context={localId:7,clienteId:1,slug:'pelu2'},scope={PET_FINANCIAL_PILOT_LOCAL_ID:'7'};
  assert.equal(publicBookingMode({}),'pilot_compatible');
  assert.equal(publicBookingMode({PET_BOOKING_MODE:'required'}),'pilot_compatible');
  assert.equal(publicBookingMode({...scope,PET_BOOKING_MODE:'required'},context),'required');
  assert.equal(publicBookingMode({...scope,PET_BOOKING_MODE:'unknown'},{...context,localId:8}),'pilot_compatible');
  assert.throws(() => publicBookingMode({...scope,PET_BOOKING_MODE:'unknown'},context),
    (error: unknown) => error instanceof BookingOperationError && error.code === 'PET_DEPOSIT_NOT_READY');
});

test('booking policy: only required makes the saved deposit effective; invalid money cannot become free', () => {
  assert.deepEqual(effectiveDeposit('pilot_compatible',{pet_deposit_enabled:1,pet_deposit_amount:'5000.00'}),{required:false,amount:null});
  assert.deepEqual(effectiveDeposit('required',{pet_deposit_enabled:0,pet_deposit_amount:'7500.00'}),{required:false,amount:null});
  assert.deepEqual(effectiveDeposit('required',{pet_deposit_enabled:1,pet_deposit_amount:'5000.00'}),{required:true,amount:'5000.00'});
  for (const amount of [null,'0.00','-1.00','1','01.00','1.001','1e2','100000000.00']) {
    assert.throws(() => effectiveDeposit('required',{pet_deposit_enabled:1,pet_deposit_amount:amount}),
      (error: unknown) => error instanceof BookingOperationError && error.code === 'PET_DEPOSIT_INVALID_CONFIG');
  }
  assert.throws(() => effectiveDeposit('required',{pet_deposit_enabled:2,pet_deposit_amount:'5000.00'}),BookingOperationError);
});

test('booking policy: usable OAuth metadata without execution authorization never opens readiness', async () => {
  let reads = 0;
  const reader = {query:async () => { reads++; return [[{account_id:1,binding_id:2,seller_id:'123',credential_state:'ready',
    scopes:'read write offline_access',unexpired:1,affected:0}],[]]; }} as unknown as Pick<PoolConnection,'query'>;
  const base = {MP_DEPOSITS_CLIENT_ID:'456',MP_DEPOSITS_ENVIRONMENT:'production'};
  const profiles = [{}, {PET_FINANCIAL_PROFILE:'disabled'}, {NODE_ENV:'production',PET_FINANCIAL_RECONCILIATION_ENABLED:'true'},
    {PET_FINANCIAL_PROFILE:'local_test',NODE_ENV:'test',MP_DEPOSITS_LOCAL_SANDBOX:'true',DB_HOST:'127.0.0.1',DB_PORT:'3307',DB_NAME:'agenda_db',
      PET_FINANCIAL_LOCAL_ID:'10',PET_FINANCIAL_LOCAL_BINDING_ID:'2',PET_FINANCIAL_LOCAL_SELLER_ID:'123'}];
  for (const mode of ['required','pilot_compatible']) for (const profile of profiles) {
    const result = await readDepositIntegration(reader,10,{...base,...profile,PET_BOOKING_MODE:mode});
    assert.equal(result.mpConfigured,true); assert.equal(result.readiness,'integration_unavailable');
    assert.equal(result.payloadProfile,null);
  }
  const before = reads;
  assert.equal((await readDepositIntegration(reader,10,{})).readiness,'integration_unavailable');
  assert.equal(reads,before);
});

test('booking readiness: prepared HTTPS configuration stays unavailable until explicit local execution and required mode',async()=>{
  const reader={query:async()=>[[{account_id:1,binding_id:2,seller_id:'123',credential_state:'ready',
    scopes:'read write offline_access',unexpired:1,affected:0}],[]]} as unknown as Pick<PoolConnection,'query'>;
  const env={NODE_ENV:'test',MP_DEPOSITS_LOCAL_SANDBOX:'true',DB_HOST:'127.0.0.1',DB_PORT:'3307',DB_NAME:'agenda_db',
    MP_DEPOSITS_CLIENT_ID:'456',MP_DEPOSITS_CLIENT_SECRET:'fixture-only',MP_DEPOSITS_ENVIRONMENT:'production',
    MP_DEPOSITS_REDIRECT_URI:'https://callback.test/api/mercadopago/oauth/callback',FRONTEND_URL:'https://localhost:5173',
    CORS_ORIGINS:'https://localhost:5173',MP_CREDENTIALS_ACTIVE_KEY_ID:'v1',MP_CREDENTIALS_ENCRYPTION_KEY_V1:randomBytes(32).toString('base64'),
    PET_FINANCIAL_PROFILE:'local_test',PET_FINANCIAL_LOCAL_ID:'10',PET_FINANCIAL_LOCAL_BINDING_ID:'2',PET_FINANCIAL_LOCAL_SELLER_ID:'123',PET_BOOKING_MODE:'required'};
  assert.equal((await readDepositIntegration(reader,10,env)).readiness,'integration_unavailable');
  assert.equal((await readDepositIntegration(reader,10,env)).payloadProfile,null);
  const enabled={...env,PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'true'};
  const ready=await readDepositIntegration(reader,10,enabled);
  assert.equal(ready.readiness,'ready'); assert.equal(ready.payloadProfile,'local_test');
  for(const patch of [{PET_FINANCIAL_LOCAL_BINDING_ID:'3'},{PET_FINANCIAL_LOCAL_SELLER_ID:'999'},{PET_FINANCIAL_LOCAL_ID:'11'},
    {PET_BOOKING_MODE:'pilot_compatible'},{FRONTEND_URL:'http://localhost:5173'},{CORS_ORIGINS:'*'}]){
    const blocked=await readDepositIntegration(reader,10,{...enabled,...patch});
    assert.equal(blocked.readiness,'integration_unavailable'); assert.equal(blocked.payloadProfile,null);
  }
});

test('booking readiness: even authorized execution cannot mask missing/scopeless/expired or affected OAuth metadata',async()=>{
  const env={MP_DEPOSITS_CLIENT_ID:'456',MP_DEPOSITS_ENVIRONMENT:'production',PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'true'};
  for(const rows of [[],[{account_id:1,binding_id:2,seller_id:'123',credential_state:'ready',scopes:'read',unexpired:1,affected:0}],
    [{account_id:1,binding_id:2,seller_id:'123',credential_state:'ready',scopes:'read write offline_access',unexpired:0,affected:0}],
    [{account_id:1,binding_id:2,seller_id:'123',credential_state:'ready',scopes:'read write offline_access',unexpired:1,affected:1}]]){
    const reader={query:async()=>[rows,[]]} as unknown as Pick<PoolConnection,'query'>;
    assert.notEqual((await readDepositIntegration(reader,10,env)).readiness,'ready');
  }
});
