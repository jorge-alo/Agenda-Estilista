import dotenv from 'dotenv';
import mysql from 'mysql2/promise';
import { createPetFinancialRuntime } from '../features/pet/payments/financial.runtime';
import { localFinancialQueryAuthorized } from '../features/pet/payments/orders.inspection';
import { runLocalInspection } from './pet-inspect-local-operation.command';

// Persistent environment loaded only when an operator explicitly executes this CLI; tests never import it.
dotenv.config({quiet:true});
void runLocalInspection(process.argv.slice(2),{
  authorized:()=>localFinancialQueryAuthorized(process.env),
  inspect:async id=>{
    // Authorization above fixes loopback/3307/agenda_db before pool creation. No server/jobs/db startup logs.
    const pool=mysql.createPool({host:process.env.DB_HOST,port:3307,user:process.env.DB_USER,password:process.env.DB_PASSWORD,
      database:'agenda_db',connectionLimit:2,timezone:'Z'});
    try{return await createPetFinancialRuntime({db:pool,env:process.env})!.inspectLocalOperation(id);}
    finally{await pool.end();}
  },
  write:line=>process.stdout.write(`${line}\n`),
}).then(code=>{process.exitCode=code;},()=>{process.exitCode=1;});
