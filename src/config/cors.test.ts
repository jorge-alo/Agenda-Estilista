import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { request } from 'node:http';
import express from 'express';
import cors from 'cors';
import { configuredCors } from './cors';

async function call(method:string,origin?:string,preflight=false) {
  const app=express();app.use(cors(configuredCors('https://app.fixture.test, https://localhost:5173')));
  app.use((_req,res)=>res.send('ok'));
  app.use((_error:Error,_req:express.Request,res:express.Response,_next:express.NextFunction)=>{res.status(403).end();});
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  const address=server.address();assert.ok(address&&typeof address!=='string');
  try{return await new Promise<{status:number;headers:Record<string,unknown>}>((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port:address.port,method,path:'/api/fixture',headers:{...(origin?{Origin:origin}:{}),
      ...(preflight?{'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'authorization,idempotency-key,content-type'}:{})}},res=>{
      res.resume();res.on('end',()=>resolve({status:res.statusCode!,headers:res.headers}));
    });req.on('error',reject);req.end();
  });}finally{await new Promise<void>((done,fail)=>server.close(error=>error?fail(error):done()));}
}
test('CORS: exact local HTTPS preflight preserves credentials, Idempotency-Key and Retry-After exposure',async()=>{
  const result=await call('OPTIONS','https://localhost:5173',true);
  assert.equal(result.status,204);assert.equal(result.headers['access-control-allow-origin'],'https://localhost:5173');
  assert.equal(result.headers['access-control-allow-credentials'],'true');
  assert.equal(result.headers['access-control-allow-headers'],'authorization,idempotency-key,content-type');
  assert.equal(result.headers['access-control-expose-headers'],'Retry-After');
});
test('CORS: configured existing origin and originless requests preserve prior behavior',async()=>{
  assert.equal((await call('GET','https://app.fixture.test')).status,200);
  assert.equal((await call('GET')).status,200);
});
test('CORS: different scheme, port, suffix and arbitrary hosts are never authorized',async()=>{
  for(const origin of ['http://localhost:5173','https://localhost:5174','https://localhost.evil:5173','https://evil.invalid']){
    const result=await call('GET',origin);assert.equal(result.status,403);assert.equal(result.headers['access-control-allow-origin'],undefined);
  }
});
