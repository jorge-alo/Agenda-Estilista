import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliverAccessLink,petAccessDeliveryMode,type PetAccessDelivery } from './session.notification';
import { generateOpaqueSecret } from './opaqueSecret';

const base={NODE_ENV:'development',DB_HOST:'127.0.0.1',DB_PORT:'3307',DB_NAME:'agenda_db'};
const delivery:PetAccessDelivery={localId:14576,canonical:'+5491112345678',slug:'pet-test',secret:generateOpaqueSecret(),
  frontendBase:'https://localhost:5173'};
test('PET access delivery defaults to Evolution and preserves its existing message contract',async()=>{
  assert.equal(petAccessDeliveryMode(base,delivery.localId),'evolution');
  const sent:{to:string;body:string;localId:string}[]=[];
  await deliverAccessLink(delivery,{env:base,evolution:async(to,body,localId)=>{sent.push({to,body,localId});},terminal:{isTTY:true,write:()=>{throw new Error('TERMINAL_FORBIDDEN');}}});
  assert.equal(sent.length,1);assert.equal(sent[0].to,'5491112345678');assert.equal(sent[0].localId,'14576');
  assert.ok(sent[0].body.includes(`https://localhost:5173/pet-test/acceso#token=${delivery.secret}`));
  assert.ok(sent[0].body.includes('vence en 15 minutos')&&sent[0].body.includes('una sola vez'));
});
test('PET access delivery terminal mode requires explicit local allowlist and loopback DB',async()=>{
  const env={...base,PET_SESSION_LINK_DELIVERY:'terminal',PET_SESSION_LINK_TERMINAL_LOCAL_IDS:'14576'};
  assert.equal(petAccessDeliveryMode(env,14576),'terminal');
  const terminal:string[]=[],sent:string[]=[];
  await deliverAccessLink(delivery,{env,evolution:async()=>{sent.push('evolution');},terminal:{isTTY:true,write:line=>{terminal.push(line);return true;}}});
  assert.deepEqual(sent,[]);assert.equal(terminal.length,1);
  assert.ok(terminal[0].includes(`https://localhost:5173/pet-test/acceso#token=${delivery.secret}`));
  assert.ok(terminal[0].includes('one use, expires in 15m'));
});
test('PET access delivery terminal authorization fails closed for production, remote DB and non-allowlisted local',async()=>{
  const terminal:string[]=[],sent:string[]=[];
  for(const env of [
    {...base,NODE_ENV:'production',PET_SESSION_LINK_DELIVERY:'terminal',PET_SESSION_LINK_TERMINAL_LOCAL_IDS:'14576'},
    {...base,DB_HOST:'db.remote',PET_SESSION_LINK_DELIVERY:'terminal',PET_SESSION_LINK_TERMINAL_LOCAL_IDS:'14576'},
    {...base,DB_PORT:'3306',PET_SESSION_LINK_DELIVERY:'terminal',PET_SESSION_LINK_TERMINAL_LOCAL_IDS:'14576'},
    {...base,DB_NAME:'agenda_remote',PET_SESSION_LINK_DELIVERY:'terminal',PET_SESSION_LINK_TERMINAL_LOCAL_IDS:'14576'},
    {...base,PET_SESSION_LINK_DELIVERY:'terminal',PET_SESSION_LINK_TERMINAL_LOCAL_IDS:'14577'},
    {...base,PET_SESSION_LINK_DELIVERY:'terminal',PET_SESSION_LINK_TERMINAL_LOCAL_IDS:'014576'},
  ]){
    assert.equal(petAccessDeliveryMode(env,14576),'disabled');
    await assert.rejects(deliverAccessLink(delivery,{env,evolution:async()=>{sent.push('evolution');},terminal:{isTTY:true,write:line=>{terminal.push(line);return true;}}}),
      /^Error: PET_ACCESS_DELIVERY_UNAVAILABLE$/);
  }
  assert.deepEqual(terminal,[]);assert.deepEqual(sent,[]);
});
test('PET access delivery invalid explicit mode neither prints link nor falls back to Evolution',async()=>{
  const sent:string[]=[],terminal:string[]=[];
  const env={...base,PET_SESSION_LINK_DELIVERY:'evoluton',PET_SESSION_LINK_TERMINAL_LOCAL_IDS:'14576'};
  assert.equal(petAccessDeliveryMode(env,14576),'disabled');
  await assert.rejects(deliverAccessLink(delivery,{env,evolution:async()=>{sent.push('evolution');},terminal:{isTTY:true,write:line=>{terminal.push(line);return true;}}}),
    /^Error: PET_ACCESS_DELIVERY_UNAVAILABLE$/);
  assert.deepEqual(sent,[]);assert.deepEqual(terminal,[]);
});
test('PET access delivery emits the URL only through terminal writer, never through console logger',async t=>{
  const secret=delivery.secret,logs:unknown[][]=[];
  if(!('mock'in t))throw new Error('TEST_MOCKS_UNAVAILABLE');
  for(const method of ['log','info','warn','error'] as const)t.mock.method(console,method,(...args:unknown[])=>logs.push(args));
  const terminal:string[]=[];
  await deliverAccessLink(delivery,{env:{...base,PET_SESSION_LINK_DELIVERY:'terminal',PET_SESSION_LINK_TERMINAL_LOCAL_IDS:'14576'},
    evolution:async()=>{throw new Error('EVOLUTION_FORBIDDEN');},terminal:{isTTY:true,write:line=>{terminal.push(line);return true;}}});
  assert.equal(terminal.length,1);assert.ok(terminal[0].includes(secret));assert.deepEqual(logs,[]);
});
test('PET access delivery terminal mode refuses non-TTY stdout without Evolution fallback',async()=>{
  const terminal:string[]=[],sent:string[]=[];
  const env={...base,PET_SESSION_LINK_DELIVERY:'terminal',PET_SESSION_LINK_TERMINAL_LOCAL_IDS:'14576'};
  assert.equal(petAccessDeliveryMode(env,14576),'terminal');
  await assert.rejects(deliverAccessLink(delivery,{env,evolution:async()=>{sent.push('evolution');},
    terminal:{isTTY:false,write:line=>{terminal.push(line);return true;}}}),/^Error: PET_ACCESS_TERMINAL_UNAVAILABLE$/);
  assert.deepEqual(terminal,[]);assert.deepEqual(sent,[]);
});
