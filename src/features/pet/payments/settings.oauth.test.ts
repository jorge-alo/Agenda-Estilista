import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before,after,test,type TestContext } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import type { Server } from 'node:http';
import type { RowDataPacket } from 'mysql2/promise';
import petRouter from '../pet.routes';
import { fixture,harness,operation,pool,q,state,type Fixture } from './financial.test-support';
import { selectPrivateRolloutFixture } from '../shared/rolloutScope.test-support';

const localFetch=globalThis.fetch,JWT_KEY='DEPOSIT_OAUTH_LOCAL_FIXTURE';
harness();let server:Server,origin='';
before(async()=>{
  const app=express();app.use(express.json());app.use('/api/pet/admin',petRouter);
  await new Promise<void>(resolve=>{server=app.listen(0,'127.0.0.1',()=>resolve());});
  const address=server.address();assert.ok(address&&typeof address!=='string');origin=`http://127.0.0.1:${address.port}`;
});
after(async()=>{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));});
const environments=new WeakMap<TestContext,Record<string,string|undefined>>();
function env(t:TestContext,f:Fixture,patch:Record<string,string|undefined>={}){
  let values=environments.get(t);
  if(!values){values={};environments.set(t,values);assert.ok('mock'in t);t.mock.property(process,'env',values);}
  for(const key of Object.keys(values))delete values[key];
  Object.assign(values,{JWT_SECRET:JWT_KEY,MP_DEPOSITS_CLIENT_ID:f.ctx.applicationId,MP_DEPOSITS_ENVIRONMENT:'test',...patch});
  selectPrivateRolloutFixture(t,f.localId);
}
async function call(f:Fixture,body?:object){
  const token=jwt.sign({localId:f.localId,userId:f.ctx.userId,rol:'admin'},JWT_KEY,{expiresIn:'5m'});
  const response=await localFetch(`${origin}/api/pet/admin/payments/settings`,{method:body?'PUT':'GET',
    headers:{Authorization:`Bearer ${token}`,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
  const data=await response.json() as Record<string,unknown>;return{status:response.status,data,cache:response.headers.get('cache-control')};
}

test('OAuth settings: own current link permits policy without manual token or operational runtime; money remains unavailable',async t=>{
  const f=await fixture();env(t,f);
  const saved=await call(f,{pet_deposit_enabled:true,pet_deposit_amount:'1250.50'});
  assert.equal(saved.status,200);assert.equal(saved.cache,'no-store');
  assert.deepEqual(saved.data,{pet_deposit_enabled:true,pet_deposit_amount:'1250.50',currency:'ARS',mpConfigured:true,depositReadiness:'integration_unavailable',
    commercial:{version:1,connection:'linked',credentialStatus:'usable',serviceAvailable:false,effectiveStatus:'temporarily_unavailable'}});
  const [local]=await q<RowDataPacket[]>('SELECT mp_access_token FROM locales WHERE id=?',[f.localId]);assert.equal(local.mp_access_token,null);
  for(const key of ['token','seller','account','scope','ciphertext'])assert.ok(!JSON.stringify(saved.data).toLowerCase().includes(key));
});

test('2A settings: disabling preserves the amount, projects the resulting state and does not cross tenants',async t=>{
  const f=await fixture(),other=await fixture(f.ctx.applicationId);env(t,f);
  const outsideBefore=await call(other);
  assert.equal(outsideBefore.status,200);assert.ok(!('commercial' in outsideBefore.data));
  assert.equal((await call(f,{pet_deposit_enabled:true,pet_deposit_amount:'1400.00'})).status,200);
  assert.equal((await call(f,{pet_deposit_enabled:false,pet_deposit_amount:null,local_id:other.localId})).status,400);
  const saved=await call(f,{pet_deposit_enabled:false,pet_deposit_amount:null});
  assert.equal(saved.status,200);assert.equal(saved.data.pet_deposit_amount,'1400.00');
  assert.deepEqual(saved.data.commercial,{version:1,connection:'linked',credentialStatus:'usable',serviceAvailable:false,effectiveStatus:'disabled'});
  assert.deepEqual((await call(f)).data,saved.data);
  assert.deepEqual(await call(other),outsideBefore);
});

test('OAuth settings: tenant/app/environment and historical links cannot authorize enabling; no manual/global fallback',async t=>{
  const a=await fixture(),b=await fixture(a.ctx.applicationId);env(t,a);
  await q('UPDATE mp_oauth_bindings SET disconnected_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[a.bindingId,a.localId]);
  await q("UPDATE locales SET mp_access_token='FIXTURE_MANUAL_IGNORED' WHERE id=?",[a.localId]);
  let result=await call(a,{pet_deposit_enabled:true,pet_deposit_amount:'1.00'});
  assert.equal(result.status,409);assert.deepEqual(result.data,{error:'PET_DEPOSIT_MP_REQUIRED'});
  env(t,b);assert.equal((await call(b)).data.mpConfigured,true);
  env(t,b,{MP_DEPOSITS_ENVIRONMENT:'production'});assert.equal((await call(b)).data.mpConfigured,false);
  env(t,b,{MP_DEPOSITS_CLIENT_ID:`9${b.ctx.applicationId}`});assert.equal((await call(b)).data.mpConfigured,false);
  env(t,a);result=await call(a,{pet_deposit_enabled:false,pet_deposit_amount:'1750.00'});
  assert.equal(result.status,200);assert.equal(result.data.pet_deposit_amount,'1750.00');
  assert.equal(result.data.depositReadiness,'not_linked');
});

test('OAuth settings: missing central scope is operational unavailability, but saved amount stays readable/editable while disabled',async t=>{
  const f=await fixture();env(t,f,{MP_DEPOSITS_CLIENT_ID:undefined,MP_DEPOSITS_ENVIRONMENT:undefined});
  const saved=await call(f,{pet_deposit_enabled:false,pet_deposit_amount:'2345.67'});
  assert.equal(saved.status,200);assert.equal(saved.data.depositReadiness,'integration_unavailable');assert.equal(saved.data.mpConfigured,false);
  assert.equal((await call(f)).data.pet_deposit_amount,'2345.67');
  assert.equal((await call(f,{pet_deposit_enabled:true,pet_deposit_amount:'2345.67'})).status,409);
  for(const derived of [{depositReadiness:'ready'},{applicationId:f.ctx.applicationId},{sellerId:f.grant.sellerId}]){
    assert.equal((await call(f,{pet_deposit_enabled:false,pet_deposit_amount:'2345.67',...derived})).status,400);
  }
});

test('OAuth settings: expired/scopeless/revoked credential preserves current link/policy but reports unavailable, never ready',async t=>{
  const f=await fixture();env(t,f);
  t.mock.method(globalThis,'fetch',()=>{throw new Error('REMOTE_HTTP_FORBIDDEN');});
  for(const [change,diagnosis] of [["credential_state='reconnect_required'",'reconnect_required'],["credential_state='ready',scopes='offline_access'",'unknown_or_review'],
    ["scopes='read write offline_access',created_at=TIMESTAMPADD(HOUR,-2,UTC_TIMESTAMP(3)),credential_updated_at=TIMESTAMPADD(HOUR,-1,UTC_TIMESTAMP(3)),expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3))",'expired_refresh_candidate']]){
    await q(`UPDATE mp_oauth_accounts SET ${change} WHERE id=? AND application_id=?`,[f.accountId,f.ctx.applicationId]);
    const result=await call(f,{pet_deposit_enabled:true,pet_deposit_amount:'1500.00'});
    assert.equal(result.status,200);assert.equal(result.data.mpConfigured,true);assert.equal(result.data.pet_deposit_enabled,true);
    assert.equal(result.data.depositReadiness,'credential_unavailable');
    assert.deepEqual(result.data.commercial,{version:1,connection:diagnosis==='reconnect_required'?'reconnect_required':'linked',
      credentialStatus:diagnosis,serviceAvailable:false,effectiveStatus:diagnosis==='reconnect_required'?'reconnect_required':'temporarily_unavailable'});
    assert.deepEqual((await call(f)).data,result.data);
  }
  await q('UPDATE mp_oauth_bindings SET disconnected_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[f.bindingId,f.localId]);
  const stored=await call(f);assert.equal(stored.data.pet_deposit_enabled,true);assert.equal(stored.data.pet_deposit_amount,'1500.00');
  assert.equal(stored.data.mpConfigured,false);assert.equal(stored.data.depositReadiness,'not_linked');
  assert.equal((await call(f,{pet_deposit_enabled:false,pet_deposit_amount:'1900.00'})).status,200);
});

test('OAuth settings: known seller impact blocks readiness, unknown advisory does not create a global barrier',async t=>{
  const f=await fixture();env(t,f);const id=randomUUID();
  await q(`INSERT INTO mp_oauth_operations(id,application_id,environment,local_id,actor_user_id,kind,state,fence,
    account_id,binding_id,base_revision,seller_id,impact_scope,affected_seller_id,association_status,prepared_at,deadline_at)
    VALUES (?,?,'test',?,?,'refresh','uncertain',1,?,?,1,?,'seller',?,'unresolved',UTC_TIMESTAMP(3),TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)))`,
    [id,f.ctx.applicationId,f.localId,f.ctx.userId,f.accountId,f.bindingId,f.grant.sellerId,f.grant.sellerId]);
  assert.equal((await call(f)).data.depositReadiness,'credential_unavailable');
  await q('DELETE FROM mp_oauth_operations WHERE id=? AND local_id=?',[id,f.localId]);
  await q(`INSERT INTO mp_oauth_operations(id,application_id,environment,local_id,actor_user_id,kind,state,fence,
    impact_scope,association_status,prepared_at,deadline_at)
    VALUES (?,?,'test',?,?,'authorization_code','uncertain',2,'unknown','unresolved',UTC_TIMESTAMP(3),TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)))`,
    [randomUUID(),f.ctx.applicationId,f.localId,f.ctx.userId]);
  const result=await call(f);assert.equal(result.data.mpConfigured,true);assert.equal(result.data.depositReadiness,'integration_unavailable');
});

test('OAuth settings: amount and disabling never reprice or change existing operation/receptor/deadline/key',async t=>{
  const f=await fixture();env(t,f);
  assert.equal((await call(f,{pet_deposit_enabled:true,pet_deposit_amount:'1.00'})).status,200);
  const op=await operation(f),before=await state(f,op);
  await call(f,{pet_deposit_enabled:true,pet_deposit_amount:'2500.00'});
  await call(f,{pet_deposit_enabled:false,pet_deposit_amount:'3150.25'});
  const after=await state(f,op);
  assert.deepEqual(after,before);assert.equal(after.amount,'1.00');
  assert.equal((await call(f)).data.pet_deposit_amount,'3150.25');
});

test('OAuth settings: enabling waits behind unlink on the same local and rechecks the committed binding',async t=>{
  const f=await fixture();env(t,f);const locker=await pool.getConnection();
  let entered!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;});
  const get=pool.getConnection.bind(pool);assert.ok('mock'in t);
  t.mock.method(pool,'getConnection',async()=>{
    const connection=await get();return new Proxy(connection,{get(target,property){
      if(property==='query')return async(sql:string,values?:unknown[])=>{
        if(sql.includes('SELECT business_type, pet_deposit_enabled')&&sql.endsWith('FOR UPDATE'))entered();
        return target.query(sql,values);
      };
      const value:unknown=Reflect.get(target,property);return typeof value==='function'?value.bind(target):value;
    }});
  });
  let pending:Promise<Awaited<ReturnType<typeof call>>>|undefined;
  try{
    await locker.beginTransaction();await locker.query('SELECT id FROM locales WHERE id=? FOR UPDATE',[f.localId]);
    await locker.query('UPDATE mp_oauth_bindings SET disconnected_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[f.bindingId,f.localId]);
    pending=call(f,{pet_deposit_enabled:true,pet_deposit_amount:'1200.00'});await started;
    const result=await Promise.race([pending.then(()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),30))]);
    assert.equal(result,false);await locker.commit();assert.equal((await pending).status,409);
  }finally{await locker.rollback();locker.release();if(pending)await pending;}
});
