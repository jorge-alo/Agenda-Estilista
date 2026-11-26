/** Fixed additive migration 005, guarded Docker only; no .env reads or secret output. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';

async function main(): Promise<void> {
  if (process.argv.slice(2).join(' ') !== '--apply') throw new Error('LOCAL_MIGRATION_ARGUMENTS');
  require('../features/pagos/pagos.test.setup');
  const { pool } = await import('../config/db');
  try {
    const [installed] = await pool.query<RowDataPacket[]>(
      `SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE()
       AND TABLE_NAME='mp_oauth_attempts' AND CONSTRAINT_TYPE='CHECK' AND ENFORCED='YES'`);
    const required = ['chk_mp_oauth_attempt_environment','chk_mp_oauth_attempt_actor','chk_mp_oauth_attempt_time',
      'chk_mp_oauth_callback_status','chk_mp_oauth_pending_grant','chk_mp_oauth_confirmed_at','chk_mp_oauth_pending_payload_complete'];
    const [objects] = await pool.query<RowDataPacket[]>(
      `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mp_oauth_exchange_gates'
       UNION ALL SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
       AND TABLE_NAME='mp_oauth_attempts' AND COLUMN_NAME IN ('exchange_fence','exchange_deadline_at','pending_token_expires_at')`);
    const [live] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS total FROM mp_oauth_attempts WHERE callback_status IN ('pending','exchanging','awaiting_confirmation')`);
    if (!required.every(name => installed.some(row => row.CONSTRAINT_NAME === name)) || objects.length || Number(live[0].total)) {
      throw new Error('LOCAL_OAUTH_REVIEW_PREFLIGHT_FAILED');
    }
    async function snapshot(): Promise<string> {
      const state: unknown[] = [];
      for (const table of ['locales','usuarios','turnos','pagos','pagos_suscripcion','mp_oauth_accounts','mp_oauth_bindings','mp_oauth_events']) {
        const [ddl] = await pool.query<RowDataPacket[]>(`SHOW CREATE TABLE ${table}`);
        const [count] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM ${table}`);
        state.push([ddl, count]);
      }
      return JSON.stringify(state);
    }
    const before = await snapshot();
    const sql = readFileSync(resolve(__dirname, '../../migrations/20261125_005_mp_oauth_exchange_fencing.sql'), 'utf8');
    for (const statement of sql.replace(/^\s*--.*$/gm, '').split(';').filter(part => part.trim())) await pool.query(statement);
    const [checks] = await pool.query<RowDataPacket[]>(
      `SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE()
       AND CONSTRAINT_NAME IN ('chk_mp_oauth_gate_environment','chk_mp_oauth_gate_owner','chk_mp_oauth_exchange_window','chk_mp_oauth_token_deadline')
       AND ENFORCED='YES'`);
    if (checks.length !== 4 || before !== await snapshot()) throw new Error('LOCAL_OAUTH_REVIEW_VERIFY_FAILED');
    console.log('OAuth review migration 005 applied to local Docker: durable gate/deadlines; existing schemas/counts preserved.');
  } finally { await pool.end(); }
}

if (require.main === module) void main().catch(() => {
  console.error('Local OAuth review migration stopped. Inspect metadata; never rerun partial DDL blindly.');
  process.exitCode = 1;
});
