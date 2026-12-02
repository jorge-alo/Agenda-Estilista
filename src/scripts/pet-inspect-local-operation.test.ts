import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runLocalInspection } from './pet-inspect-local-operation.command';
const id='384bd9bc-0e29-4bbf-888e-18c61b332874',attempt='e7876bac-3880-431f-9eee-8a4e5465b84c';
test('inspection CLI: exactly one UUID; invalid input never loads environment/pool/runtime',async()=>{
  for(const args of [[],['--help'],[id,'extra'],['../private']]){
    const output:string[]=[];
    const exit=await runLocalInspection(args,{authorized(){throw new Error('NO_CONFIGURATION');},inspect:async()=>{throw new Error('NO_RUNTIME');},write:line=>output.push(line)});
    assert.equal(exit,2);assert.deepEqual(output,[JSON.stringify({command:'pet-inspect-local-operation',status:'invalid_argument'})]);
  }
});
test('inspection CLI: OFF does not call inspection or instantiate pool',async()=>{
  const output:string[]=[];
  assert.equal(await runLocalInspection([id],{authorized:()=>false,inspect:async()=>{throw new Error('NO_RUNTIME');},write:line=>output.push(line)}),0);
  assert.deepEqual(output,[JSON.stringify({command:'pet-inspect-local-operation',status:'disabled'})]);
});
test('inspection CLI: fixed outcome and diagnostic UUID only; no operation/provider private fields',async()=>{
  const output:string[]=[];
  assert.equal(await runLocalInspection([id],{authorized:()=>true,inspect:async input=>{
    assert.equal(input,id);return {status:'found',diagnosticAttemptId:attempt,private:'PRIVATE_TOKEN'};
  },write:line=>output.push(line)}),0);
  assert.deepEqual(output,[JSON.stringify({command:'pet-inspect-local-operation',status:'found',diagnosticAttemptId:attempt})]);
  assert.ok(!output[0].includes(id));assert.ok(!output[0].includes('PRIVATE_TOKEN'));
});
test('inspection CLI: failed/unknown result or exception stays sanitized and never requests mutation fallback',async()=>{
  for(const inspect of [async()=>{throw new Error('PRIVATE_SQL_URL');},async()=>({status:'private' as 'failed',diagnosticAttemptId:'PRIVATE_TOKEN'})]){
    const output:string[]=[];
    assert.equal(await runLocalInspection([id],{authorized:()=>true,inspect,write:line=>output.push(line)}),1);
    assert.deepEqual(output,[JSON.stringify({command:'pet-inspect-local-operation',status:'failed'})]);
  }
});
