import type { InspectionResult } from '../features/pet/payments/orders.inspection';

export async function runLocalInspection(args:readonly string[],deps:{authorized():boolean;
  inspect(id:string):Promise<InspectionResult>;write(line:string):void}):Promise<number>{
  let status:string='failed',exit=1,diagnosticAttemptId:string|undefined;
  if(args.length!==1||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(args[0])){status='invalid_argument';exit=2;}
  else try{
    if(!deps.authorized()){status='disabled';exit=0;}
    else {const result=await deps.inspect(args[0]);
      if(['disabled','not_admitted','unavailable','deferred','found','empty','ambiguous','failed'].includes(result.status))status=result.status;
      if(result.diagnosticAttemptId!==args[0]&&typeof result.diagnosticAttemptId==='string'
        &&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(result.diagnosticAttemptId))diagnosticAttemptId=result.diagnosticAttemptId;
      exit=status==='failed'?1:0;}
  }catch{/* Fixed output only; never raw DB/provider errors or operation/private fields. */}
  deps.write(JSON.stringify({command:'pet-inspect-local-operation',status,diagnosticAttemptId}));return exit;
}
