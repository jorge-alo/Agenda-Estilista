import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { adminStore, fixture, harness, pool, q } from './financial.test-support';
import { insertDepositBookingOperation, prepareDepositOperation } from './bookingOperation';
import { assertProductionPilotSlot } from './productionPilot.admission';
import type { ProductionPilotContract } from './financial.policy';

harness();
async function setup(){
  const base=await fixture();
  const binding=await adminStore.saveVerifiedGrant({...base.ctx,environment:'production'},{...base.grant,expectedRevision:0});
  const f={...base,accountId:binding.accountId,bindingId:binding.id};
  await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='1.00' WHERE id=?",[f.localId]);
  const pilot:ProductionPilotContract={localId:f.localId,clienteId:f.clienteId,bindingId:f.bindingId,sellerId:f.grant.sellerId,
    applicationId:f.ctx.applicationId,slug:'pelu2',amount:'1.00',operationLimit:1,
    startsAt:'2000-01-01T00:00:00.000Z',endsAt:'2099-01-01T00:00:00.000Z'};
  // The canonical pelu2 may already exist in Docker. Project ONLY the private fixture's slug in this
  // one locked read; never rename/delete a real local. Locks, operation INSERT and quota SQL are real.
  const receiver={applicationId:f.ctx.applicationId,environment:'production' as const,accountId:f.accountId,
    bindingId:f.bindingId,sellerId:f.grant.sellerId};
  return {f,pilot,receiver};
}
function lockedFixture(t:TestContext,connection:PoolConnection,localId:number){
  const query=connection.query.bind(connection);
  const mocked=t.mock.method(connection,'query',(async(sql:string,values?:unknown[])=>{
    const result=await query(sql,values);
    if(sql.includes('SELECT id,slug,business_type,pet_deposit_enabled,pet_deposit_amount')&&values?.[0]===localId){
      const rows=result[0] as RowDataPacket[];return [rows.map(row=>({...row,slug:'pelu2'})),result[1]];
    }
    return result;
  }) as PoolConnection['query']);
  return ()=>mocked.mock.restore();
}

test('production pilot quota: concurrent different keys reserve one durable slot; restart/cancel/window changes cannot replenish it',async t=>{
  const {f,pilot,receiver}=await setup();
  async function reserve(contract=pilot){
    const connection=await pool.getConnection(),restore=lockedFixture(t,connection,f.localId);
    let phase='locking';
    try{
      await connection.beginTransaction();
      await connection.query('SELECT id FROM locales WHERE id=? FOR UPDATE',[f.localId]);
      const prepared=await prepareDepositOperation(connection,f.slug,'1.00',receiver,'https://fixture.test','local_test');
      phase='turn_insert';
      const [turn]=await connection.query<ResultSetHeader>(`INSERT INTO turnos(local_id,cliente_id,mascota_id,servicio_id,
        cliente_nombre,cliente_telefono,servicio_nombre_snapshot,duracion_servicio_snapshot,alta_exigencia_snapshot,
        fecha,hora,hora_fin,estado,pet_deposit_expires_at)
        VALUES (?,?,?,?,'Fixture','1123452000','Fixture',60,0,'2099-10-20','10:00','11:00','pendiente_pago',?)`,
      [f.localId,f.clienteId,f.mascotaId,f.servicioId,prepared.expires]);
      phase='operation_insert';
      const receipt=await insertDepositBookingOperation(connection,f.localId,f.clienteId,turn.insertId,randomUUID(),Buffer.alloc(32),prepared,contract);
      await connection.commit();return receipt;
    }catch(error){await connection.rollback();
      const code=error&&typeof error==='object'&&'code'in error&&typeof error.code==='string'&&/^(ER_|PET_)[A-Z_]+$/.test(error.code)?error.code:'UNKNOWN';
      throw new Error(`PILOT_SLOT_TEST_FAILED:${phase}:${code}`);
    }
    finally{restore();connection.release();}
  }
  const results=await Promise.allSettled([reserve(),reserve()]);
  assert.equal(results.filter(result=>result.status==='fulfilled').length,1,
    results.filter(result=>result.status==='rejected').map(result=>result.reason.message).join(','));
  assert.equal(results.filter(result=>result.status==='rejected').length,1);
  const [count]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM pet_booking_operations WHERE local_id=? AND deposit_required=1',[f.localId]);
  assert.equal(Number(count.n),1);
  await q("UPDATE turnos SET estado='cancelado' WHERE local_id=?",[f.localId]);
  const afterRestart={...pilot,startsAt:'2001-01-01T00:00:00.000Z'};
  await assert.rejects(reserve(afterRestart),/PET_DEPOSIT_NOT_READY/);
  const [after]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM pet_booking_operations WHERE local_id=? AND deposit_required=1',[f.localId]);
  assert.equal(Number(after.n),1);
});

test('production pilot admission: wrong customer/receiver/amount, local OFF and elapsed window are denied under local lock',async t=>{
  const {f,pilot,receiver}=await setup(),connection=await pool.getConnection(),restore=lockedFixture(t,connection,f.localId);
  const input={localId:f.localId,clienteId:f.clienteId,amount:'1.00',receiver};
  try{
    await connection.beginTransaction();
    for(const patch of [{clienteId:f.clienteId+1},{localId:f.localId+1},{amount:'2.00'},
      {receiver:{...receiver,sellerId:'999'}},{receiver:{...receiver,bindingId:f.bindingId+1}},
      {receiver:{...receiver,applicationId:'999'}}])await assert.rejects(assertProductionPilotSlot(connection,pilot,{...input,...patch}));
    await assertProductionPilotSlot(connection,pilot,input);
    await assert.rejects(assertProductionPilotSlot(connection,{...pilot,endsAt:'2001-01-01T00:00:00.000Z'},input));
    await connection.query('UPDATE locales SET pet_deposit_enabled=0 WHERE id=?',[f.localId]);
    await assert.rejects(assertProductionPilotSlot(connection,pilot,input));
    await connection.rollback();
  }finally{restore();connection.release();}
});
