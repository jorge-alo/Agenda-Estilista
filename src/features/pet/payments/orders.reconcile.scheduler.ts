import cron from 'node-cron';
import type { ReconcileCycleResult } from './orders.reconcile';

export const PET_FINANCIAL_RECONCILIATION_CRON = '*/10 * * * * *';
type Register = (expression:string,callback:()=>Promise<void>,options:{timezone:string})=>{stop():unknown};
type Cycle = (afterLocalId:number)=>Promise<ReconcileCycleResult>;
let registered:{stop():void}|null=null;
export function isPetFinancialReconciliationEnabled(env:Readonly<Record<string,string|undefined>>):boolean{
  return env.PET_FINANCIAL_RECONCILIATION_ENABLED==='true';
}
/** Opt-in only, no immediate cycle. Even enabled, prepared-order creation remains disabled separately. */
export function startPetFinancialReconciliationScheduler(
  schedule:Register=cron.schedule,cycle:Cycle,
):{stop():void}{
  if(registered)return registered;
  let running=false,cursor=0;
  const task=schedule(PET_FINANCIAL_RECONCILIATION_CRON,async()=>{
    if(running)return;running=true;
    try{cursor=(await cycle(cursor)).nextLocalId;}
    catch{console.error('PET financial reconciliation cycle failed',{class:'RECONCILIATION_FAILURE'});}
    finally{running=false;}
  },{timezone:'UTC'});
  registered={stop(){void task.stop();registered=null;}};return registered;
}
