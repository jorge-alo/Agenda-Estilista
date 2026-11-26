/** Applies only the additive OAuth pending-grant integrity CHECK in verified Docker. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';

async function main(): Promise<void> {
  if (process.argv.slice(2).join(' ') !== '--apply') throw new Error('LOCAL_MIGRATION_ARGUMENTS');
  require('../features/pagos/pagos.test.setup');
  const { pool } = await import('../config/db');
  try {
    const [tables] = await pool.query<RowDataPacket[]>(
      `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME IN ('mp_oauth_accounts','mp_oauth_bindings','mp_oauth_events','mp_oauth_attempts')`);
    const [stageColumns] = await pool.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'mp_oauth_attempts' AND COLUMN_NAME IN
       ('callback_status','pending_grant_ciphertext','pending_seller_id','pending_scopes','pending_expires_in','confirmation_expires_at','confirmed_at')`);
    const [check] = await pool.query<RowDataPacket[]>(
      `SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()
       AND TABLE_NAME = 'mp_oauth_attempts' AND CONSTRAINT_NAME = 'chk_mp_oauth_pending_payload_complete'`);
    if (tables.length !== 4 || stageColumns.length !== 7 || check.length !== 0) {
      throw new Error('LOCAL_OAUTH_PENDING_INTEGRITY_PREFLIGHT_FAILED');
    }
    const sql = readFileSync(resolve(__dirname, '../../migrations/20261125_004_mp_oauth_pending_integrity.sql'), 'utf8');
    await pool.query(sql);
    const [verified] = await pool.query<RowDataPacket[]>(
      `SELECT CONSTRAINT_NAME, ENFORCED FROM information_schema.TABLE_CONSTRAINTS
       WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'mp_oauth_attempts'
         AND CONSTRAINT_NAME = 'chk_mp_oauth_pending_payload_complete' AND CONSTRAINT_TYPE = 'CHECK'`);
    if (verified.length !== 1 || verified[0].ENFORCED !== 'YES') throw new Error('LOCAL_OAUTH_PENDING_INTEGRITY_VERIFY_FAILED');
    console.log('MP OAuth local integrity: pending-grant completeness CHECK applied and enforced.');
  } finally { await pool.end(); }
}

if (require.main === module) {
  void main().catch(() => {
    console.error('MP OAuth local integrity migration stopped. Inspect Docker/schema; do not rerun blindly.');
    process.exitCode = 1;
  });
}
