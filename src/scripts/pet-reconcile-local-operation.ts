import dotenv from 'dotenv';
import { resolvePetFinancialPolicy } from '../features/pet/payments/financial.policy';
import { runLocalOperationCommand } from './pet-reconcile-local-operation.command';

// Use the same persistent backend environment as the server; do not print dotenv output or values.
dotenv.config({quiet:true});
void runLocalOperationCommand(process.argv.slice(2),{
  policy:()=>resolvePetFinancialPolicy(process.env),
  createRuntime:async()=>{
    const [{pool},{createPetFinancialRuntime}]=await Promise.all([
      import('../config/db'),import('../features/pet/payments/financial.runtime'),
    ]);
    return createPetFinancialRuntime({db:pool,env:process.env});
  },
  write:line=>process.stdout.write(`${line}\n`),
}).then(code=>{process.exitCode=code;},()=>{
  process.stdout.write('{"command":"pet-reconcile-local-operation","status":"failed"}\n');process.exitCode=1;
});
