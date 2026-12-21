import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exclusiveOrderAuthority, resolveOrderAuthority } from './orders.authority';
import { buildCommercialOrderPayload, buildLocalTestOrderPayload, buildOrderPayload, buildProductionPilotOrderPayload,
  orderPayloadHash } from './orders.gateway';
import { commercialPayloadInput as input, legacyCommercialPayload } from './commercialOrderPayload.test-support';

test('autoridad PET: perfiles canónicos exclusivos, formato desconocido, hash inconsistente y ambigüedad',()=>{
  const row=(payload:string,hash=orderPayloadHash(payload))=>({external_reference:input.operationId,amount:input.amount,
    order_payload:payload,order_payload_hash:hash});
  for(const builder of [buildOrderPayload,buildLocalTestOrderPayload,buildProductionPilotOrderPayload]){
    assert.equal(resolveOrderAuthority(row(builder(input))),'historical');
  }
  const commercial=buildCommercialOrderPayload(input);
  const legacy=legacyCommercialPayload();
  assert.equal(commercial,legacy.replace(',\n        "voucher",\n        "consumer_credits"',''));
  for (const payload of [commercial,legacy]) {
    assert.equal(resolveOrderAuthority(row(payload)),'commercial');
    assert.equal(resolveOrderAuthority(row(`${payload}\n`)),null);
    assert.equal(resolveOrderAuthority(row(payload,orderPayloadHash(buildOrderPayload(input)))),null);
    assert.equal(resolveOrderAuthority({...row(payload),amount:'99.00'}),null);
  }
  assert.equal(exclusiveOrderAuthority(true,true),null);
});
