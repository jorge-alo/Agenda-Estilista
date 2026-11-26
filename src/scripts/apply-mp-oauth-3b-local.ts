/** Fixed migration 006, verified agenda_mysql only, no .env or secret output. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';

async function main(): Promise<void> {
  if (process.argv.slice(2).join(' ') !== '--apply') throw new Error('LOCAL_MIGRATION_ARGUMENTS');
  require('../features/pagos/pagos.test.setup');
  const { pool } = await import('../config/db');
  try {
    const [stage5] = await pool.query<RowDataPacket[]>(
      `SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE()
       AND ENFORCED='YES' AND CONSTRAINT_NAME IN ('chk_mp_oauth_gate_environment','chk_mp_oauth_gate_owner',
         'chk_mp_oauth_exchange_window','chk_mp_oauth_token_deadline')`);
    const [present] = await pool.query<RowDataPacket[]>(
      `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()
       AND TABLE_NAME IN ('mp_oauth_operations','mp_oauth_operation_events')
       UNION ALL SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
       AND ((TABLE_NAME='mp_oauth_accounts' AND COLUMN_NAME='credential_state')
         OR (TABLE_NAME='mp_oauth_exchange_gates' AND COLUMN_NAME='operation_id'))`);
    const [attempts] = await pool.query<RowDataPacket[]>(
      "SELECT COUNT(*) AS total FROM mp_oauth_attempts WHERE callback_status IN ('pending','exchanging','awaiting_confirmation')");
    const [gates] = await pool.query<RowDataPacket[]>(
      "SELECT application_id,environment,generation,phase,owner_local_id,owner_attempt_id FROM mp_oauth_exchange_gates ORDER BY application_id,environment");
    if (stage5.length !== 4 || present.length || Number(attempts[0].total)
      || gates.some(row => !['idle','uncertain'].includes(row.phase))) throw new Error('LOCAL_3B_PREFLIGHT_FAILED');
    async function snapshot(): Promise<string> {
      const state: unknown[] = [];
      for (const table of ['locales','usuarios','turnos','pagos','pagos_suscripcion','mp_oauth_bindings','mp_oauth_events','mp_oauth_attempts']) {
        const [ddl] = await pool.query<RowDataPacket[]>(`SHOW CREATE TABLE ${table}`);
        const [count] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM ${table}`);
        state.push([ddl, count]);
      }
      const [accounts] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS total FROM mp_oauth_accounts');
      state.push(accounts);
      return JSON.stringify(state);
    }
    const before = await snapshot();
    const sql = readFileSync(resolve(__dirname, '../../migrations/20261125_006_mp_oauth_operations.sql'), 'utf8');
    for (const statement of sql.replace(/^\s*--.*$/gm, '').split(';').filter(part => part.trim())) await pool.query(statement);
    const [afterGates] = await pool.query<RowDataPacket[]>(
      'SELECT application_id,environment,generation,phase,owner_local_id,owner_attempt_id FROM mp_oauth_exchange_gates ORDER BY application_id,environment');
    const [checks] = await pool.query<RowDataPacket[]>(
      `SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE()
       AND ENFORCED='YES' AND CONSTRAINT_NAME IN ('chk_mp_oauth_credential_state','chk_mp_oauth_gate_operation',
        'chk_mp_oauth_operation_identity','chk_mp_oauth_operation_kind','chk_mp_oauth_operation_state',
        'chk_mp_oauth_operation_result','chk_mp_oauth_operation_event')`);
    const [triggers] = await pool.query<RowDataPacket[]>(
      `SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()
       AND TRIGGER_NAME IN ('mp_oauth_operation_events_no_update','mp_oauth_operation_events_no_delete')`);
    if (before !== await snapshot() || JSON.stringify(gates) !== JSON.stringify(afterGates) || checks.length !== 7 || triggers.length !== 2) {
      throw new Error('LOCAL_3B_VERIFY_FAILED');
    }
    console.log('OAuth 3B migration 006 applied locally: operations/audit and credential state; central data and existing fences preserved.');
  } finally { await pool.end(); }
}
if (require.main === module) void main().catch(() => {
  console.error('Local OAuth 3B migration stopped. Inspect metadata; do not rerun partial DDL blindly.');
  process.exitCode = 1;
});
