/** Guarded additive stage 4 migration. Never loads .env or decrypts/prints stored results. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';

async function main() {
  if (process.argv.slice(2).join(' ') !== '--apply') throw new Error('LOCAL_MIGRATION_ARGUMENTS');
  require('../features/pagos/pagos.test.setup');
  const { pool } = await import('../config/db');
  try {
    const [present] = await pool.query<RowDataPacket[]>(`SELECT COLUMN_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA=DATABASE() AND ((TABLE_NAME='mp_oauth_operations' AND COLUMN_NAME='principal_kind')
        OR (TABLE_NAME='pet_booking_operations' AND COLUMN_NAME='credential_revision_used'))`);
    if (present.length) throw new Error('LOCAL_MIGRATION_PRESENT_OR_PARTIAL');
    const [busy] = await pool.query<RowDataPacket[]>("SELECT application_id FROM mp_oauth_exchange_gates WHERE phase<>'idle' LIMIT 1");
    if (busy.length) throw new Error('LOCAL_MIGRATION_OAUTH_BUSY');
    const changed = ['pet_booking_operations', 'mp_oauth_operations'];
    const columns = new Map<string, string[]>();
    for (const table of changed) {
      const [rows] = await pool.query<RowDataPacket[]>(`SELECT COLUMN_NAME FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY ORDINAL_POSITION`, [table]);
      if (!rows.length || rows.some(row => !/^[a-z_]+$/.test(String(row.COLUMN_NAME)))) throw new Error('LOCAL_MIGRATION_SCHEMA');
      columns.set(table, rows.map(row => String(row.COLUMN_NAME)));
    }
    async function snapshot() {
      const state: unknown[] = [];
      for (const [table, names] of columns) {
        state.push((await pool.query(`SELECT ${names.join(',')} FROM ${table} ORDER BY id`))[0]);
      }
      for (const table of ['locales','usuarios','clientes','mascotas','servicios','turnos','turno_extras',
        'pagos','pagos_suscripcion','mp_oauth_accounts','mp_oauth_bindings','mp_oauth_events',
        'mp_oauth_attempts','mp_oauth_exchange_gates','mp_oauth_operation_events']) {
        state.push((await pool.query(`SHOW CREATE TABLE ${table}`))[0],
          (await pool.query(`SELECT COUNT(*) AS total FROM ${table}`))[0], (await pool.query(`CHECKSUM TABLE ${table}`))[0]);
      }
      return JSON.stringify(state);
    }
    const before = await snapshot();
    const sql = readFileSync(resolve(__dirname, '../../migrations/20261127_002_mp_oauth_financial_principal.sql'), 'utf8');
    for (const statement of sql.split(';').filter(value => value.trim())) await pool.query(statement);
    const [invalid] = await pool.query<RowDataPacket[]>(`SELECT id FROM mp_oauth_operations
      WHERE principal_kind<>'admin' OR financial_operation_id IS NOT NULL OR financial_purpose IS NOT NULL LIMIT 1`);
    if (before !== await snapshot() || invalid.length) throw new Error('LOCAL_MIGRATION_PRESERVATION');
    console.log('Stage 4 identity installed in Docker only; original rows, envelopes, fences and untouched DDL/checksums preserved.');
  } finally { await pool.end(); }
}
if (require.main === module) void main().catch(() => {
  console.error('Local financial identity migration stopped; inspect metadata before retrying.');
  process.exitCode = 1;
});
