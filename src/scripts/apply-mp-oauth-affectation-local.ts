/** REVIEW 3B: fixed migration 007, guarded Docker only, no .env or secret output. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';

async function main(): Promise<void> {
  if (process.argv.slice(2).join(' ') !== '--apply') throw new Error('LOCAL_MIGRATION_ARGUMENTS');
  require('../features/pagos/pagos.test.setup');
  const { pool } = await import('../config/db');
  try {
    const [oldChecks] = await pool.query<RowDataPacket[]>(
      `SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE()
       AND ENFORCED='YES' AND CONSTRAINT_NAME IN ('chk_mp_oauth_credential_state','chk_mp_oauth_gate_operation',
        'chk_mp_oauth_operation_identity','chk_mp_oauth_operation_kind','chk_mp_oauth_operation_state',
        'chk_mp_oauth_operation_result','chk_mp_oauth_operation_event')`);
    const [columns] = await pool.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mp_oauth_operations'
       AND COLUMN_NAME IN ('impact_scope','affected_seller_id','association_status')`);
    const [live] = await pool.query<RowDataPacket[]>(
      "SELECT COUNT(*) AS total FROM mp_oauth_operations WHERE state IN ('prepared','dispatched','result_retained')");
    if (oldChecks.length !== 7 || columns.length || Number(live[0].total)) throw new Error('LOCAL_007_PREFLIGHT_FAILED');
    async function snapshot(): Promise<string> {
      const state: unknown[] = [];
      for (const table of ['locales','usuarios','turnos','pagos','pagos_suscripcion','mp_oauth_accounts',
        'mp_oauth_bindings','mp_oauth_events','mp_oauth_attempts','mp_oauth_exchange_gates']) {
        const [ddl] = await pool.query<RowDataPacket[]>(`SHOW CREATE TABLE ${table}`);
        const [count] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM ${table}`);
        state.push([ddl, count]);
      }
      // Only hashes of encrypted payloads; ensure no original AAD context or association is rewritten.
      const [operations] = await pool.query<RowDataPacket[]>(
        `SELECT id,application_id,environment,local_id,actor_user_id,kind,state,fence,account_id,binding_id,
         oauth_attempt_id,base_revision,result_revision,seller_id,verified_at,
         SHA2(COALESCE(result_ciphertext,''),256) AS payload_hash FROM mp_oauth_operations ORDER BY id`);
      state.push(operations);
      return JSON.stringify(state);
    }
    const before = await snapshot();
    const sql = readFileSync(resolve(__dirname, '../../migrations/20261125_007_mp_oauth_affectation.sql'), 'utf8');
    for (const statement of sql.replace(/^\s*--.*$/gm, '').split(';').filter(part => part.trim())) await pool.query(statement);
    const [checks] = await pool.query<RowDataPacket[]>(
      `SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE()
       AND ENFORCED='YES' AND CONSTRAINT_NAME IN ('chk_mp_oauth_impact_scope','chk_mp_oauth_association')`);
    if (checks.length !== 2 || before !== await snapshot()) throw new Error('LOCAL_007_VERIFICATION_FAILED');
    console.log('OAuth 3B REVIEW 007 applied locally: fail-closed impact/history metadata; original rows, AAD payloads and fences preserved.');
  } finally { await pool.end(); }
}
if (require.main === module) void main().catch(() => {
  console.error('Local OAuth 007 migration stopped. Inspect metadata; never rerun partial DDL blindly.');
  process.exitCode = 1;
});
