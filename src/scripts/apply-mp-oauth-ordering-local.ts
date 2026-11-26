/** Fixed additive ordering migration; guarded Docker only, no .env or secret output. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';

async function main(): Promise<void> {
  if (process.argv.slice(2).join(' ') !== '--apply') throw new Error('LOCAL_MIGRATION_ARGUMENTS');
  require('../features/pagos/pagos.test.setup');
  const { pool } = await import('../config/db');
  try {
    const [checks] = await pool.query<RowDataPacket[]>(
      `SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE()
       AND ENFORCED='YES' AND CONSTRAINT_NAME IN ('chk_mp_oauth_impact_scope','chk_mp_oauth_association','chk_mp_oauth_gate_operation')`);
    const [indexes] = await pool.query<RowDataPacket[]>(
      `SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE()
       AND TABLE_NAME='mp_oauth_operations' AND INDEX_NAME='idx_mp_oauth_seller_order'`);
    const [live] = await pool.query<RowDataPacket[]>(
      `SELECT (SELECT COUNT(*) FROM mp_oauth_operations WHERE state IN ('prepared','dispatched','result_retained'))
        + (SELECT COUNT(*) FROM mp_oauth_attempts WHERE
          (callback_status='pending' AND expires_at>UTC_TIMESTAMP(3)) OR callback_status IN ('exchanging','awaiting_confirmation')) AS total`);
    if (checks.length !== 3 || indexes.length || Number(live[0].total)) throw new Error('LOCAL_ORDERING_PREFLIGHT_FAILED');
    async function snapshot(): Promise<string> {
      const state: unknown[] = [];
      for (const table of ['locales','usuarios','turnos','pagos','pagos_suscripcion','mp_oauth_accounts',
        'mp_oauth_bindings','mp_oauth_events','mp_oauth_attempts','mp_oauth_exchange_gates','mp_oauth_operation_events']) {
        const [ddl] = await pool.query<RowDataPacket[]>(`SHOW CREATE TABLE ${table}`);
        const [count] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM ${table}`);
        state.push([ddl, count]);
      }
      const [operations] = await pool.query<RowDataPacket[]>(
        `SELECT id,application_id,environment,local_id,actor_user_id,kind,state,fence,account_id,binding_id,
         oauth_attempt_id,base_revision,result_revision,verified_at,impact_scope,affected_seller_id,association_status,
         COALESCE(seller_id,IF(kind='authorization_code' AND impact_scope='seller',affected_seller_id,NULL)) AS subject,
         SHA2(COALESCE(result_ciphertext,''),256) AS payload_hash FROM mp_oauth_operations ORDER BY id`);
      state.push(operations);
      const [gates] = await pool.query<RowDataPacket[]>('SELECT * FROM mp_oauth_exchange_gates ORDER BY application_id,environment');
      state.push(gates);
      return JSON.stringify(state);
    }
    const before = await snapshot();
    const sql = readFileSync(resolve(__dirname, '../../migrations/20261126_001_mp_oauth_ordering.sql'), 'utf8');
    for (const statement of sql.replace(/^\s*--.*$/gm, '').split(';').filter(part => part.trim())) await pool.query(statement);
    const [installed] = await pool.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE()
       AND TABLE_NAME='mp_oauth_operations' AND INDEX_NAME='idx_mp_oauth_seller_order' ORDER BY SEQ_IN_INDEX`);
    if (installed.map(row => row.COLUMN_NAME).join(',') !== 'application_id,environment,seller_id,fence'
      || before !== await snapshot()) throw new Error('LOCAL_ORDERING_VERIFICATION_FAILED');
    console.log('OAuth ordering applied locally: one index, known-subject backfill; accounts, AAD payloads and gates preserved.');
  } finally { await pool.end(); }
}
if (require.main === module) void main().catch(() => {
  console.error('Local OAuth ordering migration stopped. Inspect metadata; never rerun partial DDL blindly.');
  process.exitCode = 1;
});
