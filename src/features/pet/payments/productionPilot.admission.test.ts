import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { adminStore, fixture, harness, operation, pool, q, state } from './financial.test-support';
import { insertDepositBookingOperation, prepareDepositOperation } from './bookingOperation';
import { assertProductionPilotDispatch, assertProductionPilotSlot, productionPilotCreationAllowed } from './productionPilot.admission';
import type { ProductionPilotContract } from './financial.policy';

harness();
async function setup(){
  const base=await fixture();
  const binding=await adminStore.saveVerifiedGrant({...base.ctx,environment:'production'},{...base.grant,expectedRevision:0});
  const f={...base,ctx:{...base.ctx,environment:'production' as const},config:{...base.config,environment:'production' as const},
    accountId:binding.accountId,bindingId:binding.id};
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
function lockedFixture(t:TestContext,connection:PoolConnection,localId:number,slug?:string){
  const query=connection.query.bind(connection);
  const mocked=t.mock.method(connection,'query',(async(sql:string,values?:unknown[])=>{
    const args=slug&&sql.includes('local_id IN (SELECT id FROM locales WHERE slug=')
      ?values?.map(value=>value==='pelu2'?slug:value):values;
    const result=await query(sql,args);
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

test('stage A authority: own prepared row obtains initial authority, but only its admitted live create claim can send',async t=>{
  const {f,pilot}=await setup(),op=await operation(f),connection=await pool.getConnection(),restore=lockedFixture(t,connection,f.localId,f.slug);
  try{
    await connection.beginTransaction();
    await connection.query('SELECT id FROM locales WHERE id=? FOR UPDATE',[f.localId]);
    await connection.query('SELECT id FROM turnos WHERE id=? AND local_id=? FOR UPDATE',[op.turnoId,f.localId]);
    await connection.query('SELECT id FROM pet_booking_operations WHERE id=? AND local_id=? FOR UPDATE',[op.id,f.localId]);
    assert.equal(await productionPilotCreationAllowed(connection,pilot,f.localId,op.id,'creation_credentials'),true);
    await assertProductionPilotDispatch(connection,pilot,f.localId,op.id);
    await assert.rejects(assertProductionPilotSlot(connection,pilot,{localId:f.localId,clienteId:f.clienteId,amount:'1.00',
      receiver:{applicationId:f.ctx.applicationId,environment:'production',accountId:f.accountId,bindingId:f.bindingId,sellerId:f.grant.sellerId}}));
    assert.equal(await productionPilotCreationAllowed(connection,pilot,f.localId,op.id,'creation_dispatch'),false);
    const claim=randomUUID();
    await connection.query(`UPDATE pet_booking_operations SET create_admitted_at=UTC_TIMESTAMP(3),checkout_state='dispatched',
      credential_revision_used=1,claim_id=?,claim_action='create',claim_expires_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3))
      WHERE id=? AND local_id=?`,[claim,op.id,f.localId]);
    assert.equal(await productionPilotCreationAllowed(connection,pilot,f.localId,op.id,'creation_credentials'),false);
    assert.equal(await productionPilotCreationAllowed(connection,pilot,f.localId,op.id,'creation_dispatch',claim),true);
    assert.equal(await productionPilotCreationAllowed(connection,pilot,f.localId,op.id,'creation_dispatch',randomUUID()),false);
    assert.equal(await productionPilotCreationAllowed(connection,{...pilot,endsAt:'2001-01-01T00:00:00.000Z'},f.localId,op.id,'creation_dispatch',claim),false);
    assert.equal(await productionPilotCreationAllowed(connection,{...pilot,startsAt:'2098-01-01T00:00:00.000Z'},f.localId,op.id,'creation_dispatch',claim),false);
    await connection.query("UPDATE pet_booking_operations SET claim_action='get' WHERE id=? AND local_id=?",[op.id,f.localId]);
    assert.equal(await productionPilotCreationAllowed(connection,pilot,f.localId,op.id,'creation_dispatch',claim),false);
    await connection.query("UPDATE pet_booking_operations SET claim_action='create',claim_expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE id=? AND local_id=?",[op.id,f.localId]);
    assert.equal(await productionPilotCreationAllowed(connection,pilot,f.localId,op.id,'creation_dispatch',claim),false);
    await connection.rollback();
  }finally{await connection.rollback();restore();connection.release();}
});

test('stage A authority: wrong immutable tuple and DB window cannot authorize the existing operation',async t=>{
  const {f,pilot}=await setup(),op=await operation(f),connection=await pool.getConnection(),restore=lockedFixture(t,connection,f.localId,f.slug);
  try{
    for(const patch of [{localId:f.localId+1},{clienteId:f.clienteId+1},{bindingId:f.bindingId+1},{sellerId:'999'},
      {applicationId:'999'},{amount:'2.00'},{startsAt:'2098-01-01T00:00:00.000Z'},{endsAt:'2001-01-01T00:00:00.000Z'}]){
      assert.equal(await productionPilotCreationAllowed(connection,{...pilot,...patch},f.localId,op.id,'creation_credentials'),false);
    }
    assert.equal(await productionPilotCreationAllowed(connection,pilot,f.localId,'not-a-uuid','creation_credentials'),false);
    assert.equal(await productionPilotCreationAllowed(connection,pilot,f.localId,op.id,'creation_credentials'),true);
    assert.equal((await state(f,op)).create_admitted_at,null);
  }finally{restore();connection.release();}
});

test('stage A authority: settings, binding, reservation coherence and financial evidence are revalidated without token access',async t=>{
  const {f,pilot}=await setup(),op=await operation(f),connection=await pool.getConnection(),restore=lockedFixture(t,connection,f.localId,f.slug);
  const edits:[string,unknown[]][]=[
    ['UPDATE locales SET pet_deposit_enabled=0 WHERE id=?',[f.localId]],
    ["UPDATE locales SET pet_deposit_amount='2.00' WHERE id=?",[f.localId]],
    ["UPDATE locales SET business_type='BEAUTY' WHERE id=?",[f.localId]],
    ["UPDATE locales SET slug=CONCAT('changed-',slug) WHERE id=?",[f.localId]],
    ['UPDATE mp_oauth_bindings SET disconnected_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[f.bindingId,f.localId]],
    ["UPDATE turnos SET estado='cancelado' WHERE id=? AND local_id=?",[op.turnoId,f.localId]],
    ['UPDATE turnos SET pet_deposit_expires_at=TIMESTAMPADD(SECOND,1,pet_deposit_expires_at) WHERE id=? AND local_id=?',[op.turnoId,f.localId]],
    ["UPDATE pet_booking_operations SET accredited_amount='0.01' WHERE id=? AND local_id=?",[op.id,f.localId]],
    ["UPDATE pet_booking_operations SET financial_evidence=JSON_OBJECT() WHERE id=? AND local_id=?",[op.id,f.localId]],
    ["UPDATE pet_booking_operations SET requires_review=1,review_reason='REMOTE_UNCERTAIN',review_opened_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?",[op.id,f.localId]],
  ];
  try{
    for(const [sql,args] of edits){
      await connection.beginTransaction();await connection.query('SELECT id FROM locales WHERE id=? FOR UPDATE',[f.localId]);
      await connection.query(sql,args);
      assert.equal(await productionPilotCreationAllowed(connection,pilot,f.localId,op.id,'creation_credentials'),false,sql);
      await connection.rollback();
    }
  }finally{await connection.rollback();restore();connection.release();}
});

test('stage A authority: a second durable row consumes quota even if canceled; this is not an empty-slot check',async t=>{
  const {f,pilot}=await setup(),op=await operation(f),connection=await pool.getConnection(),restore=lockedFixture(t,connection,f.localId,f.slug);
  try{
    assert.equal(await productionPilotCreationAllowed(connection,pilot,f.localId,op.id,'creation_credentials'),true);
    const other=await operation(f);
    await q("UPDATE turnos SET estado='cancelado' WHERE id=? AND local_id=?",[other.turnoId,f.localId]);
    await q("UPDATE pet_booking_operations SET checkout_state='rejected',payment_state='closed_unpaid' WHERE id=? AND local_id=?",[other.id,f.localId]);
    assert.equal(await productionPilotCreationAllowed(connection,pilot,f.localId,op.id,'creation_credentials'),false);
    assert.equal((await state(f,op)).create_admitted_at,null);
  }finally{restore();connection.release();}
});

test('stage A authority: historical sharing rejects creation without changing either seller or local',async t=>{
  const {f,pilot}=await setup(),op=await operation(f),other=await fixture(),connection=await pool.getConnection(),restore=lockedFixture(t,connection,f.localId,f.slug);
  try{
    const ctx={...other.ctx,applicationId:f.ctx.applicationId,environment:'production' as const};
    await adminStore.saveVerifiedGrant(ctx,{...f.grant,expectedRevision:1});
    assert.equal(await productionPilotCreationAllowed(connection,pilot,f.localId,op.id,'creation_credentials'),false);
    await adminStore.disconnectCurrentBinding(ctx);
    assert.equal(await productionPilotCreationAllowed(connection,pilot,f.localId,op.id,'creation_credentials'),false);
    assert.equal((await state(f,op)).create_admitted_at,null);
  }finally{restore();connection.release();}
});
