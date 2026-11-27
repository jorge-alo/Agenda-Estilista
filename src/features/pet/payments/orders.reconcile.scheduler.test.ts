import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPetFinancialReconciliationEnabled, PET_FINANCIAL_RECONCILIATION_CRON,
  startPetFinancialReconciliationScheduler } from './orders.reconcile.scheduler';

test('financial reconciler is opt-in, UTC every 10 seconds, no immediate cycle, single registration and overlap guard',async()=>{
  assert.equal(isPetFinancialReconciliationEnabled({}),false);
  assert.equal(isPetFinancialReconciliationEnabled({PET_FINANCIAL_RECONCILIATION_ENABLED:'false'}),false);
  assert.equal(isPetFinancialReconciliationEnabled({PET_FINANCIAL_RECONCILIATION_ENABLED:'true'}),true);
  let expression='',timezone='',callback:(()=>Promise<void>)|undefined,cycles=0,stops=0;
  let release!:()=>void;const wait=new Promise<void>(resolve=>{release=resolve;});let started!:()=>void;
  const ready=new Promise<void>(resolve=>{started=resolve;});
  const schedule=(value:string,fn:()=>Promise<void>,options:{timezone:string})=>{
    expression=value;timezone=options.timezone;callback=fn;return{stop(){stops++;}};
  };
  const cycle=async(after:number)=>{cycles++;assert.equal(after,0);started();await wait;return{locals:1,processed:1,deferred:0,failures:0,nextLocalId:71};};
  const first=startPetFinancialReconciliationScheduler(schedule,cycle),same=startPetFinancialReconciliationScheduler(schedule,cycle);
  assert.equal(first,same);assert.equal(expression,PET_FINANCIAL_RECONCILIATION_CRON);assert.equal(expression,'*/10 * * * * *');assert.equal(timezone,'UTC');assert.equal(cycles,0);
  const running=callback!();await ready;await callback!();assert.equal(cycles,1);release();await running;
  first.stop();assert.equal(stops,1);
});
