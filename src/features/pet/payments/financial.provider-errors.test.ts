import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diagnosticFacts,providerDiagnostic,type ProviderValidationError } from './financial.diagnostics';
import { FinancialCredential } from './credentials';
import { buildOrderPayload,createOrdersGateway,orderPayloadHash,OrdersGatewayError } from './orders.gateway';

function entries(value:Record<string,unknown>){return value.providerValidationErrors as ProviderValidationError[];}
const types='config.payment_method.not_allowed_types';

test('provider errors: empty/non-object input is bounded and reveals no arbitrary response data',()=>{
  for(const input of [undefined,null,'PRIVATE_RESPONSE',42,{},[]]){
    const result=providerDiagnostic(input);assert.equal(result.providerDiagnosticVersion,2);
    assert.equal(result.providerErrorsPresent,false);assert.deepEqual(entries(result),[]);
    assert.ok(!JSON.stringify(result).includes('PRIVATE_RESPONSE'));
  }
});

test('provider errors: nested details retain code/field/index pairs and inherited structural rule',()=>{
  const result=providerDiagnostic({errors:[{code:'property_value',keyword:'enum',details:[
    {property:`${types}.3`,value:'PRIVATE_VALUE'},
    {source:{pointer:'/config/payment_method/not_allowed_types/5'},allowed_values:['PRIVATE_VALUE']},
  ]},{code:'property_type',cause:[{path:'$.config.payment_method.max_installments'}]}]});
  assert.deepEqual(entries(result),[
    {source:'structured',code:'property_value',field:types,index:3,rule:'enum'},
    {source:'structured',code:'property_value',field:types,index:5,rule:'enum'},
    {source:'structured',code:'property_type',field:'config.payment_method.max_installments',rule:'type'},
  ]);
  assert.equal(result.providerErrorCount,2);assert.equal(result.providerUnrecognizedPathCount,0);
  assert.ok(!JSON.stringify(result).includes('PRIVATE_VALUE'));
});

test('provider errors: pointer, dot, bracket, path arrays, aliases and request roots normalize identically',()=>{
  for(const path of [`${types}.4`,`${types}[4]`,`#/config/payment_method/not_allowed_types/4`,
    '/config/payment_method/not_allowed_types/4',['config','payment_method','not_allowed_types',4],
    `request.body.${types}[4]`,'not_allowed_types[4]']){
    const result=providerDiagnostic({errors:[{code:'property_value',path}]});
    assert.deepEqual(entries(result),[{source:'structured',code:'property_value',field:types,index:4}]);
  }
  assert.deepEqual(entries(providerDiagnostic({errors:[{code:'property_value',instancePath:'/items/0/unit_price'}]})),
    [{source:'structured',code:'property_value',field:'items.unit_price',index:0}]);
});

test('provider errors: unknown paths/codes, PII and prototype names are counted but never echoed',()=>{
  const result=providerDiagnostic({errors:[{code:'PRIVATE_TOKEN',field:'payer.email',message:'PRIVATE_EMAIL@private.invalid'},
    {code:'property_value',property:'__proto__',value:'PRIVATE_TOKEN'},
    {code:'property_value',field:'constructor'},{code:'property_value',field:`${types}.999`},
    {code:'property_value',field:'config.online.4.success_url'}]});
  assert.equal(result.providerUnknownCodeCount,1);assert.equal(result.providerUnrecognizedPathCount,5);
  assert.deepEqual(result.providerFields,[]);assert.ok(!JSON.stringify(result).includes('PRIVATE'));
  assert.ok(!JSON.stringify(result).includes('payer.email'));assert.ok(!JSON.stringify(result).includes('__proto__'));
});

test('provider errors: message locations are hints, including pointers and punctuation, never raw messages/values',()=>{
  for(const message of [`Invalid ${types}.2. PRIVATE_VALUE`,`Invalid /config/payment_method/not_allowed_types/2: PRIVATE_VALUE`,
    'Invalid not_allowed_types[2]. PRIVATE_VALUE']){
    const result=providerDiagnostic({errors:[{code:'property_value',message}]});
    assert.deepEqual(entries(result),[{source:'message',code:'property_value',field:types,index:2}]);
    assert.ok(!JSON.stringify(result).includes('PRIVATE_VALUE'));
  }
  assert.deepEqual(providerDiagnostic({errors:[{code:'unsupported_properties',message:'Unsupported currency.'}]}).providerFields,['currency']);
});

test('provider errors: structured location wins over unrelated message hints',()=>{
  const result=providerDiagnostic({errors:[{code:'property_value',field:'config.online.success_url',
    message:'PRIVATE_VALUE currency total_amount https://private.invalid'}]});
  assert.deepEqual(entries(result),[{source:'structured',code:'property_value',field:'config.online.success_url'}]);
  assert.deepEqual(result.providerFields,['config.online.success_url']);
});

test('provider errors: only fixed rules survive and code-only errors remain visible',()=>{
  for(const [keyword,expected] of [['format','format'],['enum','enum'],['minimum','range'],['maxLength','range']] as const){
    assert.equal(entries(providerDiagnostic({errors:[{code:'property_value',propertyPath:'success_url',keyword}]}))[0].rule,expected);
  }
  const result=providerDiagnostic({errors:[{code:'required_properties',field:'items'},{code:'property_value',rule:'PRIVATE_RULE'}]});
  assert.deepEqual(entries(result),[{source:'structured',code:'required_properties',field:'items',rule:'required'},
    {source:'structured',code:'property_value'}]);
  assert.ok(!JSON.stringify(result).includes('PRIVATE_RULE'));
});

test('provider errors: output and traversal stay bounded for large/deep/cyclic input',()=>{
  const repeated={errors:Array.from({length:100},(_,index)=>({code:'property_value',field:`${types}.${index}`,message:'PRIVATE'.repeat(1000)}))};
  const result=providerDiagnostic(repeated);assert.equal(result.providerTruncated,true);
  assert.ok(entries(result).length<=8);assert.ok(Buffer.byteLength(JSON.stringify(result))<8192);
  const cycle:Record<string,unknown>={code:'property_value'};cycle.details=cycle;
  assert.equal(providerDiagnostic(cycle).providerTruncated,true);
  assert.equal(providerDiagnostic({errors:[{details:{details:{details:{details:{field:'PRIVATE_FIELD'}}}}}]}).providerTruncated,true);
});

test('provider errors: persistence sanitizer validates nested entries again and keeps extraction idempotent',()=>{
  const extracted=providerDiagnostic({errors:[{code:'property_value',details:[{path:`${types}[1]`,keyword:'enum'}]}]});
  assert.deepEqual(diagnosticFacts(extracted),extracted);
  const malicious=diagnosticFacts({providerDiagnosticVersion:2,providerValidationErrors:[
    {code:'property_value',field:types,index:1,rule:'enum',source:'structured',value:'PRIVATE',message:'PRIVATE'},
    {code:'PRIVATE',field:'payer.email',source:'structured'},{code:'property_value',source:'PRIVATE'},
  ],message:'PRIVATE',body:'PRIVATE',headers:{Authorization:'PRIVATE'}});
  assert.deepEqual(entries(malicious),[{source:'structured',code:'property_value',field:types,index:1,rule:'enum'}]);
  assert.ok(!JSON.stringify(malicious).includes('PRIVATE'));
});

test('provider errors: existing summary fields and HTTP metadata remain compatible',()=>{
  const result=providerDiagnostic({error:'property_value',cause:[{field:'total_amount'}]});
  assert.deepEqual(result.providerCodes,['property_value']);assert.deepEqual(result.providerFields,['total_amount']);
  assert.equal(result.providerErrorsPresent,true);
  assert.deepEqual(diagnosticFacts({httpStatus:400,bodyBytes:463,elapsedMs:686,
    providerCodes:['property_value','PRIVATE'],providerFields:['currency','payer.email']}),
    {httpStatus:400,bodyBytes:463,elapsedMs:686,providerCodes:['property_value'],providerFields:['currency']});
});

test('provider errors: gateway 400 records paired paths through both sanitizers using only fake transport/store',async()=>{
  const id='af95ea27-5d51-44c3-badb-2c81ed20d5b4',attempt='f99f5809-aebf-4131-b055-8f5b74527d73';
  const payload=buildOrderPayload({operationId:id,amount:'7500.00',frontendOrigin:'https://localhost:5173',slug:'fixture'});
  const credential=new FinancialCredential(14576,id,'creation','123','production',1,920,'3879746772',1,'2099-01-01T00:00:00Z','PRIVATE_ACCESS');
  const saved:{phase:string;facts:Record<string,unknown>}[]=[],calls:string[]=[];
  const gateway=createOrdersGateway(async(_url,init)=>{
    calls.push(String(init?.method));return Response.json({errors:[{code:'property_value',details:[
      {source:{pointer:'/config/payment_method/not_allowed_types/3'},keyword:'enum',value:'PRIVATE_VALUE'},
    ]}],client_token:'PRIVATE_TOKEN'},{status:400});
  },5000,undefined,{start:async()=>({id:attempt,record:async(phase,facts)=>{saved.push({phase,facts:diagnosticFacts(facts)});}}),association:async()=>undefined});
  await assert.rejects(()=>gateway.create(credential,{externalReference:id,amount:'7500.00',payload,payloadHash:orderPayloadHash(payload)},id),
    error=>error instanceof OrdersGatewayError&&error.code==='PET_ORDER_UNAVAILABLE');
  assert.deepEqual(calls,['POST']);const result=saved.find(row=>row.phase==='result')!.facts;
  assert.equal(result.httpStatus,400);assert.equal(result.outcome,'http_error');
  assert.deepEqual(entries(result),[{source:'structured',code:'property_value',field:types,index:3,rule:'enum'}]);
  assert.ok(!JSON.stringify(saved).includes('PRIVATE'));
});

test('provider errors: extraction is pure and does not mutate captured or historical evidence',()=>{
  const error=Object.freeze({code:'property_value',path:`${types}.5`}),body=Object.freeze({errors:Object.freeze([error])});
  const snapshot=JSON.stringify(body),first=providerDiagnostic(body),second=providerDiagnostic(body);
  assert.equal(JSON.stringify(body),snapshot);assert.deepEqual(second,first);
});
