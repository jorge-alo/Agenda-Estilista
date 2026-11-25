/** Fixed migration, Docker-only guard, no .env reads, credentials or arbitrary SQL arguments. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';

const tables = ['mp_oauth_accounts', 'mp_oauth_bindings', 'mp_oauth_events', 'mp_oauth_attempts'];
const triggers = ['mp_oauth_events_no_update', 'mp_oauth_events_no_delete'];

async function main(): Promise<void> {
  if (process.argv.slice(2).join(' ') !== '--apply') throw new Error('LOCAL_MIGRATION_ARGUMENTS');
  require('../features/pagos/pagos.test.setup');
  const { pool } = await import('../config/db');
  try {
    const [existing] = await pool.query<RowDataPacket[]>(
      'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)', [tables]);
    const [existingTriggers] = await pool.query<RowDataPacket[]>(
      'SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME IN (?)', [triggers]);
    if (existing.length || existingTriggers.length) throw new Error('LOCAL_MIGRATION_ALREADY_OR_PARTIALLY_APPLIED');
    const [columns] = await pool.query<RowDataPacket[]>(
      `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND (TABLE_NAME = 'locales' AND COLUMN_NAME IN ('id', 'mp_access_token')
         OR TABLE_NAME = 'usuarios' AND COLUMN_NAME IN ('id', 'local_id', 'rol', 'activo'))`);
    if (columns.length !== 6 || !columns.some(row => row.TABLE_NAME === 'locales'
      && row.COLUMN_NAME === 'id' && row.COLUMN_TYPE === 'int')) throw new Error('LOCAL_MIGRATION_SCHEMA_MISMATCH');
    const centralTables = ['locales', 'usuarios', 'turnos', 'pagos', 'pagos_suscripcion'] as const;
    async function snapshot(): Promise<string> {
      const result: unknown[] = [];
      for (const table of centralTables) {
        // Internal fixed identifiers, no external input or credential column reads.
        const [ddl] = await pool.query<RowDataPacket[]>(`SHOW CREATE TABLE ${table}`);
        const [count] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM ${table}`);
        result.push([ddl, count]);
      }
      return JSON.stringify(result);
    }
    const before = await snapshot();
    const sql = readFileSync(resolve(__dirname, '../../migrations/20261125_002_mp_oauth_complete.sql'), 'utf8');
    for (const statement of sql.replace(/^\s*--.*$/gm, '').split(';').filter(part => part.trim())) await pool.query(statement);
    const [created] = await pool.query<RowDataPacket[]>(
      'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)', [tables]);
    const [createdTriggers] = await pool.query<RowDataPacket[]>(
      'SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME IN (?)', [triggers]);
    if (created.length !== 4 || createdTriggers.length !== 2 || before !== await snapshot()) {
      throw new Error('LOCAL_MIGRATION_VERIFICATION_FAILED');
    }
    console.log('MP OAuth 1A: migration applied to agenda_mysql/agenda_db; 4 tables, 2 triggers; central schema/counts unchanged.');
  } finally { await pool.end(); }
}

if (require.main === module) {
  void main().catch(() => {
    console.error('MP OAuth local migration stopped. Check Docker/schema and partial DDL; do not rerun blindly.');
    process.exitCode = 1;
  });
}
