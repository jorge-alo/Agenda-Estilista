// Isolated diagnostic verification only. No dotenv, production imports, credential inspection or schema writes.
import { execFileSync } from 'node:child_process';
import Module from 'node:module';
import mysql from 'mysql2/promise';
import type {Pool,RowDataPacket} from 'mysql2/promise';
if(process.env.NODE_ENV==='production')throw new Error('ISOLATED_TEST_ENV_INVALID');
const info=JSON.parse(execFileSync('docker',['inspect','agenda_pet_diag_verify','--format',
  '{"running":{{.State.Running}},"image":{{json .Config.Image}},"host":{{json .Config.Hostname}},"ports":{{json .NetworkSettings.Ports}}}'],
{encoding:'utf8',stdio:['ignore','pipe','pipe']})) as {running:boolean;image:string;host:string;ports:Record<string,{HostIp:string;HostPort:string}[]>};
if(!info.running||info.image!=='mysql:8'||!info.ports['3306/tcp']?.some(p=>p.HostIp==='127.0.0.1'&&p.HostPort==='3308'))throw new Error('ISOLATED_TEST_DB_INVALID');
process.env.PET_FINANCIAL_DIAGNOSTIC_ISOLATED_HOST=info.host;
const pool=mysql.createPool({host:'127.0.0.1',port:3308,user:'root',database:'agenda_db',connectionLimit:4,timezone:'Z'});
let verified:Promise<void>|undefined;
function verify(){return verified??=(async()=>{
  const [rows]=await pool.query<RowDataPacket[]>('SELECT DATABASE() AS db,@@hostname AS host');
  if(rows[0].db!=='agenda_db'||rows[0].host!==info.host)throw new Error('ISOLATED_TEST_DB_MISMATCH');
})();}
const query=(async(sql:string,values?:Parameters<Pool['query']>[1])=>{await verify();return pool.query(sql,values);}) as Pool['query'];
const filename=require.resolve('../../../config/db'),stub=new Module(filename);
stub.filename=filename;stub.loaded=true;stub.exports={pool:{query,getConnection:async()=>{await verify();return pool.getConnection();},end:()=>pool.end()}};
require.cache[filename]=stub;
