import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exclusiveOrderAuthority, resolveOrderAuthority } from './orders.authority';
import { buildCommercialOrderPayload, buildLocalTestOrderPayload, buildOrderPayload, buildProductionPilotOrderPayload,
  orderPayloadHash } from './orders.gateway';

test('autoridad PET: perfiles canónicos exclusivos, formato desconocido, hash inconsistente y ambigüedad',()=>{
  const input={operationId:'a88a7ca6-bc57-41aa-b41d-167a7e33c13c',amount:'100.00',slug:'pelu2',frontendOrigin:'https://fixture.test'};
  const row=(payload:string,hash=orderPayloadHash(payload))=>({external_reference:input.operationId,amount:input.amount,
    order_payload:payload,order_payload_hash:hash});
  for(const builder of [buildOrderPayload,buildLocalTestOrderPayload,buildProductionPilotOrderPayload]){
    assert.equal(resolveOrderAuthority(row(builder(input))),'historical');
  }
  const commercial=buildCommercialOrderPayload(input);
  assert.equal(resolveOrderAuthority(row(commercial)),'commercial');
  assert.equal(resolveOrderAuthority(row(`${commercial}\n`)),null);
  assert.equal(resolveOrderAuthority(row(commercial,orderPayloadHash(buildOrderPayload(input)))),null);
  assert.equal(exclusiveOrderAuthority(true,true),null);
});
