import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { financialScopeFilter, isHistoricalRecoveryScope, type FinancialOperationScope } from './financial.policy';
import { isPetRolloutLocal, resolvePetRolloutLocalId } from '../shared/rolloutScope';
import { preserveJournalRetryAfter, prioritizeReconcile } from './orders.schedule';
import { ORDER_CONTRACT_COLUMNS, orderAuthorityGates, resolveOrderAuthority, type PersistedOrderContract } from './orders.authority';

type Database = Pick<Pool, 'query' | 'getConnection'>;
export class PetWebhookQueueError extends Error { constructor() { super('PET_WEBHOOK_QUEUE_UNAVAILABLE'); } }

/** Signed provider IDs locate persisted tuples; no tenant value is accepted from the event. */
export function createPetOrderWebhookQueue(db: Database, env: Readonly<Record<string,string|undefined>> = process.env) {
  const rolloutEnv = { ...env };
  return { async enqueue(applicationId: string, environment: 'test' | 'production', orderId: string,
    scope?:FinancialOperationScope): Promise<boolean> {
    const historical=isHistoricalRecoveryScope(scope);
    if (!scope || (!historical&&(!scope.local||!scope.pilot||scope.local.localId!==resolvePetRolloutLocalId(rolloutEnv)))
      || scope.applicationId !== applicationId || scope.environment !== environment) return false;
    const filter=financialScopeFilter(scope,'');
    let refs: RowDataPacket[];
    try {
      [refs] = await db.query<RowDataPacket[]>(`SELECT id,local_id,turno_id FROM pet_booking_operations
        WHERE deposit_required=1 AND application_id=? AND environment=? AND order_id=? AND ${filter.sql}`,
      [applicationId,environment,orderId,...filter.values]);
    } catch { throw new PetWebhookQueueError(); }
    if (refs.length !== 1 || !Number.isSafeInteger(refs[0].local_id) || !Number.isSafeInteger(refs[0].turno_id)) return false;
    const localId = Number(refs[0].local_id), operationId = String(refs[0].id), turnoId = Number(refs[0].turno_id);
    const connection = await db.getConnection();
    try {
      await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await connection.beginTransaction();
      const [locals] = await connection.query<RowDataPacket[]>(
        "SELECT id,slug,business_type FROM locales WHERE id=? FOR UPDATE", [localId]);
      if (locals.length !== 1 || (historical?locals[0].business_type!=='PET_GROOMING'
        :!isPetRolloutLocal(locals[0] as RowDataPacket & {id:number;slug:string;business_type:string},rolloutEnv))) {
        await connection.commit(); return false;
      }
      await connection.query('SELECT id FROM turnos WHERE id=? AND local_id=? FOR UPDATE', [turnoId,localId]);
      const gates=orderAuthorityGates(scope);
      const [rows] = await connection.query<(RowDataPacket & PersistedOrderContract)[]>(`SELECT id${gates?`,${ORDER_CONTRACT_COLUMNS}`:''} FROM pet_booking_operations
        WHERE id=? AND local_id=? AND turno_id=? AND deposit_required=1 AND application_id=? AND environment=? AND order_id=?
          AND ${filter.sql} FOR UPDATE`,
        [operationId,localId,turnoId,applicationId,environment,orderId,...filter.values]);
      if (rows.length !== 1) { await connection.commit(); return false; }
      if(gates){
        const authority=resolveOrderAuthority(rows[0]);
        if(!authority)throw new PetWebhookQueueError();
        if(!gates[authority]){await connection.commit();return false;}
      }
      await preserveJournalRetryAfter(connection,localId,operationId);
      const [updated] = await connection.query<ResultSetHeader>(`UPDATE pet_booking_operations SET
        next_reconcile_at=${prioritizeReconcile},reconcile_generation=reconcile_generation+1,
        updated_at=UTC_TIMESTAMP(3),version=version+1 WHERE id=? AND local_id=? AND application_id=? AND environment=? AND order_id=?`,
        [operationId,localId,applicationId,environment,orderId]);
      if (updated.affectedRows !== 1) throw new PetWebhookQueueError();
      await connection.commit();
      return true;
    } catch {
      try { await connection.rollback(); } catch { /* sanitized queue failure */ }
      throw new PetWebhookQueueError();
    } finally { connection.release(); }
  } };
}
export type PetOrderWebhookQueue = ReturnType<typeof createPetOrderWebhookQueue>;
