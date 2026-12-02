import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolvePetFinancialPolicy } from '../features/pet/payments/financial.policy';
import { runLocalOperationCommand,type LocalCommandDependencies } from './pet-reconcile-local-operation.command';

const id='ed30ea12-b7b1-4bcd-885e-4c3b9cd00843';
function dependencies(overrides:Partial<LocalCommandDependencies>={}){
  const output:string[]=[],effects:string[]=[];
  const value:LocalCommandDependencies={policy:()=>resolvePetFinancialPolicy({}),createRuntime:()=>{effects.push('runtime');return null},
    write:line=>output.push(line),...overrides};
  return {value,output,effects};
}
test('local reconcile CLI: requires exactly one canonical UUID and rejects flags/additional arguments without runtime',async()=>{
  for(const args of [[],['--help'],['../private'],[id,'second']]){
    const d=dependencies(),exit=await runLocalOperationCommand(args,d.value);
    assert.equal(exit,2);assert.deepEqual(d.effects,[]);
    assert.deepEqual(d.output,[JSON.stringify({command:'pet-reconcile-local-operation',status:'invalid_argument'})]);
  }
});
test('local reconcile CLI: disabled configuration never constructs runtime or touches operation',async()=>{
  const d=dependencies({policy:()=>resolvePetFinancialPolicy({PET_FINANCIAL_PROFILE:'disabled'})});
  assert.equal(await runLocalOperationCommand([id],d.value),0);assert.deepEqual(d.effects,[]);
  assert.deepEqual(d.output,[JSON.stringify({command:'pet-reconcile-local-operation',status:'disabled'})]);
});
test('local reconcile CLI: local execution OFF short-circuits before DB/runtime, even with valid scope',async()=>{
  const d=dependencies({policy:()=>resolvePetFinancialPolicy({NODE_ENV:'test',MP_DEPOSITS_LOCAL_SANDBOX:'true',
    DB_HOST:'127.0.0.1',DB_PORT:'3307',DB_NAME:'agenda_db',MP_DEPOSITS_CLIENT_ID:'123',MP_DEPOSITS_ENVIRONMENT:'production',
    PET_FINANCIAL_PROFILE:'local_test',PET_FINANCIAL_LOCAL_ID:'14576',PET_FINANCIAL_LOCAL_BINDING_ID:'920',
    PET_FINANCIAL_LOCAL_SELLER_ID:'3879746772',PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'false'})});
  assert.equal(await runLocalOperationCommand([id],d.value),0);assert.deepEqual(d.effects,[]);
  assert.deepEqual(d.output,[JSON.stringify({command:'pet-reconcile-local-operation',status:'disabled'})]);
});
test('local reconcile CLI: production profile never reaches its general reconcile scope',async()=>{
  const d=dependencies({policy:()=>resolvePetFinancialPolicy({NODE_ENV:'production',MP_DEPOSITS_CLIENT_ID:'123',
    MP_DEPOSITS_ENVIRONMENT:'production',PET_FINANCIAL_RECONCILIATION_ENABLED:'true'})});
  assert.equal(await runLocalOperationCommand([id],d.value),0);assert.deepEqual(d.effects,[]);
});
test('local reconcile CLI: invokes only scoped facade with UUID and emits sanitized status without UUID/errors',async()=>{
  const d=dependencies({policy:()=>({profile:'local_test',executionEnabled:true,creationEnabled:true,
    scope:{applicationId:'123',environment:'production',local:{localId:14576,bindingId:920,sellerId:'3879746772'}}}),
    createRuntime:()=>({reconcileLocalOperation:async operationId=>{assert.equal(operationId,id);return {status:'deferred'}}})});
  assert.equal(await runLocalOperationCommand([id],d.value),0);
  assert.deepEqual(d.output,[JSON.stringify({command:'pet-reconcile-local-operation',status:'deferred'})]);
  assert.ok(!d.output[0].includes(id));assert.ok(!d.output[0].includes('14576'));assert.ok(!d.output[0].includes('3879746772'));
});
test('local reconcile CLI: unknown states/errors map to fixed sanitized failure',async()=>{
  const bad=dependencies({policy:()=>({profile:'local_test',executionEnabled:true,creationEnabled:false,scope:{applicationId:'123',environment:'production',local:{localId:1,bindingId:2,sellerId:'3'}}}),
    createRuntime:()=>({reconcileLocalOperation:async()=>{throw new Error('private token/body/sql')}})});
  assert.equal(await runLocalOperationCommand([id],bad.value),1);
  assert.deepEqual(bad.output,[JSON.stringify({command:'pet-reconcile-local-operation',status:'failed'})]);
  const unknown=dependencies({policy:()=>({profile:'local_test',executionEnabled:true,creationEnabled:false,scope:{applicationId:'123',environment:'production',local:{localId:1,bindingId:2,sellerId:'3'}}}),
    createRuntime:()=>({reconcileLocalOperation:async()=>({status:'secret' as 'failed'})})});
  assert.equal(await runLocalOperationCommand([id],unknown.value),1);
  assert.deepEqual(unknown.output,[JSON.stringify({command:'pet-reconcile-local-operation',status:'failed'})]);
});
