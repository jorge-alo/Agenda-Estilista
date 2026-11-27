/** One additive table. Uses the existing Docker-only pool; no .env or credentials output. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { RowDataPacket } from "mysql2/promise";

async function main(): Promise<void> {
  if (process.argv.slice(2).join(" ") !== "--apply") throw new Error("LOCAL_MIGRATION_ARGUMENTS");
  require("../features/pagos/pagos.test.setup");
  const { pool } = await import("../config/db");
  try {
    const [existing] = await pool.query<RowDataPacket[]>(
      "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='pet_booking_operations'");
    if (existing.length) throw new Error("LOCAL_MIGRATION_ALREADY_PRESENT");
    const tables = ["locales", "usuarios", "clientes", "mascotas", "servicios", "turnos", "turno_extras",
      "pagos", "pagos_suscripcion", "mp_oauth_accounts", "mp_oauth_bindings", "mp_oauth_events",
      "mp_oauth_attempts", "mp_oauth_operations", "mp_oauth_exchange_gates"];
    async function snapshot(): Promise<string> {
      const state: unknown[] = [];
      for (const table of tables) {
        const [ddl] = await pool.query<RowDataPacket[]>(`SHOW CREATE TABLE ${table}`);
        const [count] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM ${table}`);
        const [checksum] = await pool.query<RowDataPacket[]>(`CHECKSUM TABLE ${table}`);
        state.push([ddl, count, checksum]);
      }
      return JSON.stringify(state);
    }
    const before = await snapshot();
    const sql = readFileSync(resolve(__dirname, "../../migrations/20261127_001_pet_booking_operations.sql"), "utf8");
    await pool.query(sql);
    const [count] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS total FROM pet_booking_operations");
    const [checks] = await pool.query<RowDataPacket[]>(
      `SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE()
       AND TABLE_NAME='pet_booking_operations' AND CONSTRAINT_TYPE='CHECK' AND ENFORCED='YES'`);
    const [fks] = await pool.query<RowDataPacket[]>(
      `SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE()
       AND TABLE_NAME='pet_booking_operations' AND CONSTRAINT_TYPE='FOREIGN KEY'`);
    if (Number(count[0].total) !== 0 || checks.length !== 14 || fks.length !== 4 || await snapshot() !== before) {
      throw new Error("LOCAL_MIGRATION_VERIFICATION_FAILED");
    }
    console.log("PET booking operations: one empty table installed locally; 14 CHECKs/4 FKs; existing DDL, counts and checksums preserved.");
  } finally { await pool.end(); }
}

if (require.main === module) void main().catch(() => {
  console.error("Local PET operation migration stopped. Inspect metadata before retrying; no remote database is allowed.");
  process.exitCode = 1;
});
