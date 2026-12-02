'use strict';

// Synthetic transport only. No Docker process, application preload or real data is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { resolve } = require('node:path');
const { readFileSync } = require('node:fs');
const { createVerifier, fingerprint, SqlExecutionError, TransportError, contract: c } = require('./verify-pet-predeploy-restored-resume.cjs');

const knownCounts = { locales: 6, turnos: 345, clientes: 112, mascotas: 122, servicios: 16, pagos: 46, pagos_suscripcion: 3 };
const originals = [...Object.keys(knownCounts), ...Array.from({ length: 19 }, (_, i) => `fixture_table_${i}`)].sort();
const originalTriggers = Array.from({ length: 7 }, (_, i) => `fixture_trigger_${i}`);
const originalMeta = {
  tables: originals.map(table => ({ table, engine: 'InnoDB', collation: 'utf8mb4_0900_ai_ci', comment: '' })),
  columns: originals.map(table => ({ table, column: 'id', position: 1, type: 'int', nullable: 'NO' })),
  indexes: originals.map(table => ({ table, index: 'PRIMARY', seq: 1, column: 'id', nonUnique: 0 })),
  constraints: originals.map(table => ({ table, constraint: 'PRIMARY', type: 'PRIMARY KEY' })),
  fks: [{ table: 'turnos', constraint: 'fixture_fk', column: 'local_id', position: 1, refTable: 'locales', refColumn: 'id' }],
  triggers: originalTriggers.map(name => ({ name, table: 'turnos', timing: 'BEFORE', event: 'UPDATE', order: 1, statement: 'SET NEW.id = OLD.id' })),
};
const originalData = Object.fromEntries(originals.map(table => [table, { count: knownCounts[table] ?? 0, checksum: '123456' }]));

function fixture(options = {}) {
  const queries = [], events = [], dispatched = [], reads = [];
  const tables = new Set([...originals, ...c.PREEXISTING_NEW_TABLES]);
  const triggers = new Set([...originalTriggers, 'mp_oauth_events_no_update', 'mp_oauth_events_no_delete']);
  const columns = new Set(['callback_status', 'pending_grant_ciphertext', 'pending_seller_id', 'pending_scopes',
    'pending_expires_in', 'confirmation_expires_at', 'confirmed_at'].map(name => `mp_oauth_attempts.${name}`));
  const constraints = new Set(['chk_mp_oauth_callback_status', 'chk_mp_oauth_pending_grant', 'chk_mp_oauth_confirmed_at',
    'chk_mp_oauth_pending_payload_complete'].map(name => `mp_oauth_attempts.${name}`));
  const indexes = new Map([['mp_oauth_attempts.idx_mp_oauth_pending_confirmation',
    'local_id,actor_user_id,application_id,environment,callback_status,confirmation_expires_at,id']]);
  const uniques = new Set(['mp_oauth_accounts.application_id,environment,seller_id',
    'mp_oauth_accounts.id,application_id,environment', 'mp_oauth_bindings.id,local_id,account_id',
    'mp_oauth_bindings.local_id,application_id,environment,active_marker']);
  let applied = 0, inspections = 0;
  function put(set) {
    for (const table of set.tables ?? []) tables.add(table);
    for (const [table, column] of set.columns ?? []) columns.add(`${table}.${column}`);
    for (const [table, name] of set.constraints ?? []) constraints.add(`${table}.${name}`);
    for (const [table, name, list] of set.indexes ?? []) indexes.set(`${table}.${name}`, list);
    for (const [table, list] of set.uniques ?? []) uniques.add(`${table}.${list}`);
    for (const trigger of set.triggers ?? []) triggers.add(trigger);
  }
  function execute(_file, args, { input }) {
    assert.equal(_file, 'docker');
    if (args[0] === 'inspect') {
      assert.deepEqual(args, ['inspect', c.TARGET]);
      inspections += 1;
      if (options.inspectThrow) throw new Error('private fixture exception');
      return JSON.stringify([{
        Id: options.badId || (options.breakBeforeWrite && inspections === 2) ? 'replacement-id' : c.TARGET_ID,
        Name: `/${c.TARGET}`, Config: { Image: 'mysql:9.7.4' }, State: { Running: true },
        HostConfig: { NetworkMode: options.network || 'none', PortBindings: {} },
        Mounts: [{ Type: 'volume', Destination: '/var/lib/mysql' }],
      }]);
    }
    assert.equal(args[0], 'exec');
    assert.equal(args[2], c.TARGET_ID); // No name-based SQL dispatch or arbitrary container.
    const sql = input;
    queries.push(sql);
    const migration = /^FIXTURE_MIGRATION:(\d+)$/.exec(sql);
    if (migration) {
      const i = Number(migration[1]);
      assert.equal(i, applied);
      dispatched.push(c.MIGRATIONS[i]);
      if (options.ddlError === i) throw Object.assign(new Error('never expose fixture token'),
        { status: 1, stderr: "ERROR 3819 (HY000): private fixture row violates CHECK" });
      if (options.timeout === i) throw Object.assign(new Error('private fixture token'), { signal: 'SIGTERM', status: null });
      put(c.EXPECT[i]);
      if (i === 1) constraints.delete('mp_oauth_exchange_gates.chk_mp_oauth_gate_owner');
      if (options.postconditionError === i) {
        const [table, name] = c.EXPECT[i].constraints[0];
        constraints.delete(`${table}.${name}`);
      }
      if (options.wrongIndex === i) {
        const [table, name] = c.EXPECT[i].indexes[0];
        indexes.set(`${table}.${name}`, 'wrong,column,order');
      }
      applied += 1;
      return '';
    }
    if (options.sqlReadError && sql === c.TABLES_SQL) throw Object.assign(new Error('private SQL'),
      { status: 1, stderr: 'ERROR 1142 (42000): SELECT denied to private-user' });
    if (sql.startsWith('SELECT CONCAT(VERSION()')) return '9.7.4|railway|98cb881503f5';
    if (sql === c.TABLES_SQL) return options.malformedJson ? '{invalid' : options.jsonObject ? '{}' : JSON.stringify([...tables].reverse());
    if (sql === c.TRIGGERS_SQL) return JSON.stringify([...triggers].reverse());
    for (const [kind, statement] of Object.entries(c.META_SQL)) {
      if (sql !== statement) continue;
      const rows = structuredClone(originalMeta[kind]).reverse();
      if (options.changeStructure && applied === c.MIGRATIONS.length && kind === 'columns') rows[0].type = 'bigint';
      // Extra metadata must be excluded by owning table, not by constraint/trigger name.
      rows.push(...[...tables].filter(table => !originals.includes(table)).map(table => ({ table, fixtureNew: kind })));
      return JSON.stringify(rows);
    }
    const count = /^SELECT COUNT\(\*\) FROM `([^`]+)`$/.exec(sql);
    if (count) {
      const table = count[1];
      if (options.liveWriter && !originals.includes(table)) return '1';
      return String(originalData[table]?.count ?? 0);
    }
    const checksum = /^CHECKSUM TABLE `([^`]+)`$/.exec(sql);
    if (checksum) {
      const table = checksum[1];
      const value = options.nullChecksum ? 'NULL' : options.changeData && applied === c.MIGRATIONS.length ? '999999' : '123456';
      return `${options.badChecksumTable ? 'other' : c.DATABASE}.${table}\t${value}`;
    }
    if (/^SELECT COUNT\(\*\) FROM information_schema\.(VIEWS|ROUTINES|EVENTS)/.test(sql)) return '0';
    const table = /TABLE_NAME='([^']+)'/.exec(sql)?.[1];
    if (sql.includes('FROM information_schema.TABLES')) return String(Number(tables.has(table)));
    if (sql.includes('FROM information_schema.COLUMNS')) {
      const column = /COLUMN_NAME='([^']+)'/.exec(sql)?.[1];
      return String(Number(columns.has(`${table}.${column}`)));
    }
    if (sql.includes('FROM information_schema.TABLE_CONSTRAINTS')) {
      const name = /CONSTRAINT_NAME='([^']+)'/.exec(sql)?.[1];
      return String(Number(constraints.has(`${table}.${name}`) && !(options.unenforced && sql.includes("ENFORCED='YES'"))));
    }
    if (sql.includes('FROM information_schema.TRIGGERS')) {
      const name = /TRIGGER_NAME='([^']+)'/.exec(sql)?.[1];
      return String(Number(triggers.has(name)));
    }
    if (sql.includes('FROM information_schema.STATISTICS')) {
      if (sql.includes('NON_UNIQUE=0')) {
        const list = /SEQ_IN_INDEX\)='([^']+)'/.exec(sql)?.[1];
        return String(Number(uniques.has(`${table}.${list}`)));
      }
      const index = /INDEX_NAME='([^']+)'/.exec(sql)?.[1];
      if (options.indexSqlError) throw Object.assign(new Error('private SQL'),
        { status: 1, stderr: 'ERROR 1142 (42000): private' });
      return indexes.get(`${table}.${index}`) ?? '__MISSING_INDEX__';
    }
    throw new Error(`UNHANDLED_SYNTHETIC_QUERY`);
  }
  const verifier = createVerifier({
    exec: execute,
    readMigration: name => { reads.push(name); if (options.fileError) throw new Error('private path'); return `FIXTURE_MIGRATION:${c.MIGRATIONS.indexOf(name)}`; },
    expectedStructure: options.badStructureHash ? 'wrong-hash' : fingerprint(originalMeta),
    expectedData: options.badDataHash ? 'wrong-hash' : fingerprint(originalData),
    emit: event => { if (options.reportError) throw new Error('private reporter'); events.push(event); },
  });
  return { verifier, queries, events, dispatched, reads };
}

test('synthetic full success from 005, preserving original digests, including composite indexes', () => {
  const f = fixture();
  const r = f.verifier.run();
  assert.equal(r.status, 'complete', JSON.stringify(r));
  assert.deepEqual(f.dispatched, c.MIGRATIONS);
  assert.equal(r.completedCount, 7);
  assert.deepEqual(r.migrations.map(row => [row.tables, row.triggers]), c.EXPECTED_COUNTS);
  assert.ok(r.migrations.every(row => row.sqlStatus === 'exit-0' && row.verificationStatus === 'pass'));
  assert.equal(r.final.structureFingerprint, fingerprint(originalMeta));
  assert.equal(r.final.dataFingerprint, fingerprint(originalData));
  assert.equal(r.final.allNewTablesEmpty, true);
  assert.ok(f.events.some(e => e.phase.endsWith(':sql') && e.migrations.at(-1).verificationStatus === 'not-run'));
  const firstSqlSuccess = f.events.find(e => e.phase.endsWith(':verification'));
  assert.equal(firstSqlSuccess.migrations[0].verificationStatus, 'pending'); // Snapshot, not a mutable report.
  assert.equal(f.verifier.run().code, 'VERIFIER_INSTANCE_ALREADY_USED');
  assert.equal(f.dispatched.length, 7);
});

test('SQL server failure is distinct, sanitized, and stops before the next file', () => {
  const f = fixture({ ddlError: 1 });
  const r = f.verifier.run();
  assert.equal(r.stopType, 'sql');
  assert.equal(r.operation, 'migration-sql');
  assert.equal(r.stopCode, 'MYSQL_ERROR_3819_STATE_HY000');
  assert.equal(r.migrations[1].sqlStatus, 'error');
  assert.equal(r.completedCount, 1);
  assert.equal(f.dispatched.length, 2);
  assert.ok(!JSON.stringify(r).includes('private'));
});

test('timeout leaves SQL unknown, never claims an unapplied migration', () => {
  const f = fixture({ timeout: 0 });
  const r = f.verifier.run();
  assert.equal(r.stopType, 'transport');
  assert.equal(r.migrations[0].sqlStatus, 'unknown');
  assert.equal(f.dispatched.length, 1);
});

test('postcondition failure keeps SQL exit-0 and reports verification failure', () => {
  const f = fixture({ postconditionError: 0 });
  const r = f.verifier.run();
  assert.equal(r.stopType, 'verification');
  assert.equal(r.migrations[0].sqlStatus, 'exit-0');
  assert.equal(r.migrations[0].verificationStatus, 'failed');
  assert.equal(r.completedCount, 0);
  assert.equal(f.dispatched.length, 1);
});

for (const [option, code] of [
  ['badStructureHash', 'ORIGINAL_STRUCTURE_BASELINE_MISMATCH'],
  ['badDataHash', 'ORIGINAL_DATA_BASELINE_MISMATCH'],
  ['nullChecksum', 'CHECKSUM_NULL_OR_INVALID'],
  ['badChecksumTable', 'CHECKSUM_TABLE_MISMATCH'],
  ['malformedJson', 'INVALID_JSON_METADATA'],
  ['jsonObject', 'METADATA_NOT_ARRAY'],
  ['unenforced', 'CHECK_NOT_ENFORCED'],
  ['liveWriter', 'NEW_TABLE_NOT_EMPTY'],
]) {
  test(`preflight ${option} stops without dispatch or file read`, () => {
    const f = fixture({ [option]: true });
    const r = f.verifier.run();
    assert.equal(r.status, 'stopped');
    assert.equal(r.stopType, 'verification');
    assert.ok(r.stopCode.includes(code), JSON.stringify(r));
    assert.equal(f.dispatched.length, 0);
    assert.equal(f.reads.length, 0);
  });
}

test('SQL error while reading JSON metadata is not masked as a parsing error', () => {
  const f = fixture({ sqlReadError: true });
  const r = f.verifier.run();
  assert.equal(r.stopType, 'sql');
  assert.equal(r.operation, 'verification');
  assert.equal(r.stopCode, 'MYSQL_ERROR_1142_STATE_42000');
  assert.equal(f.dispatched.length, 0);
});

test('SQL error during index lookup propagates instead of meaning index absent', () => {
  const f = fixture({ indexSqlError: true });
  assert.throws(() => f.verifier.indexColumns('mp_oauth_attempts', 'idx_mp_oauth_pending_confirmation'), SqlExecutionError);
});

for (const option of ['badId', 'breakBeforeWrite', 'network']) {
  test(`container guard ${option} stops before any migration SQL`, () => {
    const f = fixture({ [option]: option === 'network' ? 'bridge' : true });
    const r = f.verifier.run();
    assert.equal(r.stopType, 'verification');
    assert.equal(f.dispatched.length, 0);
  });
}

test('file I/O exception is reported before SQL and preserves phase', () => {
  const f = fixture({ fileError: true });
  const r = f.verifier.run();
  assert.equal(r.operation, 'file-read');
  assert.equal(r.stopType, 'execution');
  assert.equal(r.migrations[0].sqlStatus, 'not-run');
  assert.equal(f.dispatched.length, 0);
  assert.ok(!JSON.stringify(r).includes('private path'));
});

test('report writer failure is caught without recursive reporter failure or DDL', () => {
  const f = fixture({ reportError: true });
  const r = f.verifier.run();
  assert.equal(r.stopType, 'transport');
  assert.equal(r.stopCode, 'REPORT_WRITE_FAILED');
  assert.equal(f.dispatched.length, 0);
});

test('unexpected exception before any migration still emits a complete stop report', () => {
  const f = fixture({ inspectThrow: true });
  const r = f.verifier.run();
  assert.equal(r.status, 'stopped');
  assert.equal(r.stoppedAt, 'target_guard');
  assert.equal(r.completedCount, 0);
  assert.deepEqual(r.migrations, []);
  assert.ok(!JSON.stringify(r).includes('private'));
});

for (const [option, code] of [['changeStructure', 'FINAL_ORIGINAL_STRUCTURE_CHANGED'], ['changeData', 'FINAL_ORIGINAL_DATA_CHANGED']]) {
  test(`final ${option} is a failure, not a new accepted baseline`, () => {
    const f = fixture({ [option]: true });
    const r = f.verifier.run();
    assert.equal(r.status, 'stopped');
    assert.equal(r.stoppedAt, 'final_comparison');
    assert.equal(r.stopCode, code);
    assert.equal(r.completedCount, 7);
    assert.equal(r.final, undefined);
  });
}

test('canonical metadata ignores row/key order but preserves index position semantics', () => {
  const rows = [{ table: 'fixture', index: 'composite', seq: 1, column: 'a' }, { table: 'fixture', index: 'composite', seq: 2, column: 'b' }];
  const reversedKeysAndRows = [{ column: 'b', seq: 2, index: 'composite', table: 'fixture' }, { column: 'a', seq: 1, index: 'composite', table: 'fixture' }];
  assert.equal(fingerprint(rows), fingerprint(reversedKeysAndRows));
  assert.notEqual(fingerprint(rows), fingerprint(rows.map(row => ({ ...row, seq: 3 - row.seq }))));
  assert.equal(c.ORIGINAL_STRUCTURE, '39b2b73b6828056489e378da0d8f34944b9729b71c310dc1fba8314db3e75f08');
  assert.equal(c.ORIGINAL_DATA, '334a3caea1f1a4ee35fc75d184d32aa8566462f8d7e8eed6619094798246f5ab');
});

test('a compound index with wrong columns is rejected after SQL exit-0', () => {
  const f = fixture({ wrongIndex: 2 });
  const r = f.verifier.run();
  assert.equal(r.stopType, 'verification');
  assert.match(r.stopCode, /INDEX_COLUMNS_idx_mp_oauth_impact/);
  assert.equal(r.migrations[2].sqlStatus, 'exit-0');
  assert.equal(r.completedCount, 2);
  assert.equal(f.dispatched.length, 3);
});

test('remaining assertions and index/unique column sequences match the exact versioned SQL', () => {
  assert.equal(c.MIGRATIONS.length, 7);
  assert.match(c.MIGRATIONS[0], /20261125_005/);
  for (let i = 0; i < c.MIGRATIONS.length; i += 1) {
    const sql = readFileSync(resolve(__dirname, '../../migrations', c.MIGRATIONS[i]), 'utf8');
    for (const name of [...(c.EXPECT[i].tables ?? []), ...(c.EXPECT[i].triggers ?? []),
      ...(c.EXPECT[i].columns ?? []).map(row => row[1]), ...(c.EXPECT[i].constraints ?? []).map(row => row[1])]) {
      assert.ok(sql.includes(name), `${c.MIGRATIONS[i]}:${name}`);
    }
    for (const [, name, list] of c.EXPECT[i].indexes ?? []) {
      const match = new RegExp(`(?:ADD )?KEY ${name}\\s*\\(([^)]+)\\)`).exec(sql);
      assert.ok(match, name);
      assert.equal(match[1].replace(/\s/g, ''), list);
    }
    const uniqueLists = [...sql.matchAll(/UNIQUE KEY \w+\s*\(([^)]+)\)/g)].map(match => match[1].replace(/\s/g, ''));
    for (const [, list] of c.EXPECT[i].uniques ?? []) assert.ok(uniqueLists.includes(list), list);
  }
});

test('CLI without explicit apply refuses before any Docker invocation', () => {
  const process = spawnSync(global.process.execPath, [resolve(__dirname, 'verify-pet-predeploy-restored-resume.cjs')], { encoding: 'utf8' });
  assert.equal(process.status, 1);
  assert.equal(JSON.parse(process.stderr).code, 'EXPLICIT_LOCAL_APPLY_REQUIRED');
  assert.equal(process.stdout, '');
});

test('scalar parser rejects unsafe integer and checksum NULL never equals checksum NULL', () => {
  const unsafe = createVerifier({ exec: () => '9007199254740993' });
  assert.throws(() => unsafe.number('SELECT 1'), /UNSAFE_NUMERIC_QUERY_RESULT/);
  const nulls = fixture({ nullChecksum: true });
  assert.throws(() => nulls.verifier.dataSignatures(['fixture_table_0']), /CHECKSUM_NULL_OR_INVALID/);
});
