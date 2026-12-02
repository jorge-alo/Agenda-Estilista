import { resolvePetFinancialPolicy } from '../features/pet/payments/financial.policy';

const UUID_V4=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export type LocalCommandStatus='invalid_argument'|'disabled'|'processed'|'deferred'|'failed';
export interface LocalCommandRuntime { reconcileLocalOperation(operationId:string):Promise<{status:'disabled'|'processed'|'deferred'|'failed'}> }
export interface LocalCommandDependencies {
  policy():ReturnType<typeof resolvePetFinancialPolicy>;
  createRuntime():LocalCommandRuntime|null|Promise<LocalCommandRuntime|null>;
  write(line:string):void;
}

/** One UUID only; no caller-controlled local, scope, transport, output fields or error details. */
export async function runLocalOperationCommand(args:readonly string[],dependencies:LocalCommandDependencies):Promise<number>{
  if(args.length!==1||!UUID_V4.test(args[0])){
    dependencies.write(JSON.stringify({command:'pet-reconcile-local-operation',status:'invalid_argument'}));return 2;
  }
  try{
    const policy=dependencies.policy();
    if(policy.profile!=='local_test'||!policy.executionEnabled){
      dependencies.write(JSON.stringify({command:'pet-reconcile-local-operation',status:'disabled'}));return 0;
    }
    const runtime=await dependencies.createRuntime();
    if(!runtime){dependencies.write(JSON.stringify({command:'pet-reconcile-local-operation',status:'disabled'}));return 0;}
    const result=await runtime.reconcileLocalOperation(args[0]);
    const status=result.status==='processed'||result.status==='deferred'||result.status==='failed'?result.status:'failed';
    dependencies.write(JSON.stringify({command:'pet-reconcile-local-operation',status}));
    return status==='failed'?1:0;
  }catch{
    dependencies.write(JSON.stringify({command:'pet-reconcile-local-operation',status:'failed'}));return 1;
  }
}
