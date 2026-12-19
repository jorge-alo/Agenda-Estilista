import mysql from 'mysql2/promise';
import { inspectCommercialPreflight } from '../features/pet/payments/commercial.preflight';

// Explicit operator invocation only; inherits the environment and never loads dotenv.
async function main() {
  const env=process.env;
  if (env.NODE_ENV!=='production' || env.PET_COMMERCIAL_SUPERVISED_ENABLED!=='true'
    || !env.DB_HOST || !env.DB_USER || !env.DB_NAME || !/^\d{1,5}$/.test(env.DB_PORT??'')
    || Number(env.DB_PORT)<1 || Number(env.DB_PORT)>65535) {
    return {status:'NO_GO',blockers:['CONFIGURATION']};
  }
  const db=mysql.createPool({host:env.DB_HOST,port:Number(env.DB_PORT),user:env.DB_USER,
    password:env.DB_PASSWORD,database:env.DB_NAME,connectionLimit:1,connectTimeout:5000});
  try { return await inspectCommercialPreflight(db,env); }
  finally { await db.end(); }
}

void main().catch(()=>({status:'NO_GO',blockers:['DATABASE_UNAVAILABLE']})).then(result=>{
  console.info(JSON.stringify(result));
  if(result.status!=='GO')process.exitCode=1;
});
