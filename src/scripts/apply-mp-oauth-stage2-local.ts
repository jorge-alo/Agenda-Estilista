/** Applies only migration 003 to the verified local Docker schema; never reads .env. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';

const tables = ['mp_oauth_accounts', 'mp_oauth_bindings', 'mp_oauth_events', 'mp_oauth_attempts'];
const triggers = ['mp_oauth_events_no_update', 'mp_oauth_events_no_delete'];
const addedColumns = ['callback_status', 'pending_grant_ciphertext', 'pending_seller_id', 'pending_scopes',
  'pending_expires_in', 'confirmation_expires_at', 'confirmed_at'];

async function main(): Promise<void> {
  if (process.argv.slice(2).join(' ') !== '--apply') throw new Error('LOCAL_MIGRATION_ARGUMENTS');
  require('../features/pagos/pagos.test.setup');
  const { pool } = await import('../config/db');
  try {
    const [oauthTables] = await pool.query<RowDataPacket[]>(
      'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)', [tables]);
    const [oauthTriggers] = await pool.query<RowDataPacket[]>(
      'SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME IN (?)', [triggers]);
    if (oauthTables.length !== tables.length || oauthTriggers.length !== triggers.length) {
      throw new Error('LOCAL_OAUTH_1A_SCHEMA_REQUIRED');
    }
    const [attemptColumns] = await pool.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mp_oauth_attempts'`);
    if (addedColumns.some(name => attemptColumns.some(row => row.COLUMN_NAME === name))) {
      throw new Error('LOCAL_OAUTH_STAGE2_ALREADY_OR_PARTIALLY_APPLIED');
    }
    const centralTables = ['locales', 'usuarios', 'turnos', 'pagos', 'pagos_suscripcion'] as const;
    async function snapshot(): Promise<string> {
      const state: unknown[] = [];
      for (const table of centralTables) {
        const [ddl] = await pool.query<RowDataPacket[]>(`SHOW CREATE TABLE ${table}`);
        const [count] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM ${table}`);
        state.push([ddl, count]);
      }
      return JSON.stringify(state);
    }
    const before = await snapshot();
    const sql = readFileSync(resolve(__dirname, '../../migrations/20261125_003_mp_oauth_confirmation.sql'), 'utf8');
    await pool.query(sql);
    const [createdColumns] = await pool.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mp_oauth_attempts' AND COLUMN_NAME IN (?)`, [addedColumns]);
    if (createdColumns.length !== addedColumns.length || before !== await snapshot()) {
      throw new Error('LOCAL_OAUTH_STAGE2_VERIFICATION_FAILED');
    }
    console.log('MP OAuth stage 2: migration 003 applied locally; attempt staging columns present; central schemas/counts unchanged.');
  } finally { await pool.end(); }
}

if (require.main === module) {
  void main().catch(() => {
    console.error('MP OAuth stage 2 local migration stopped. Inspect Docker/schema; do not rerun blindly.');
    process.exitCode = 1;
  });
}
