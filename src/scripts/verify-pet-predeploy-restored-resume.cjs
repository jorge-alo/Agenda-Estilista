/* Resume only at 005 after read-only confirmation of 004. No action on import.
 * CLI requires --apply-from-005 AND separate operator approval; never use against production. */
'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');

const TARGET = 'agenda_predeploy_restore';
const TARGET_ID = '98cb881503f50e32bc52f18a1f8f46c4749a7aafe24092b2396c4fd4385499d5';
const DATABASE = 'railway';
const ORIGINAL_STRUCTURE = '39b2b73b6828056489e378da0d8f34944b9729b71c310dc1fba8314db3e75f08';
const ORIGINAL_DATA = '334a3caea1f1a4ee35fc75d184d32aa8566462f8d7e8eed6619094798246f5ab';
const EXPECTED_COUNTS = [[31, 9], [33, 11], [33, 11], [33, 11], [34, 11], [34, 11], [35, 13]];
const MIGRATIONS = [
  '20261125_005_mp_oauth_exchange_fencing.sql',
  '20261125_006_mp_oauth_operations.sql',
  '20261125_007_mp_oauth_affectation.sql',
  '20261126_001_mp_oauth_ordering.sql',
  '20261127_001_pet_booking_operations.sql',
  '20261127_002_mp_oauth_financial_principal.sql',
  '20261129_001_pet_financial_diagnostics.sql',
];
const NEW_TABLES_BY_STAGE = [
  ['mp_oauth_exchange_gates'], ['mp_oauth_operations', 'mp_oauth_operation_events'], [], [],
  ['pet_booking_operations'], [], ['pet_financial_attempt_events'],
];
const NEW_TRIGGERS_BY_STAGE = [
  [], ['mp_oauth_operation_events_no_update', 'mp_oauth_operation_events_no_delete'], [], [], [], [],
  ['pet_financial_events_no_update', 'pet_financial_events_no_delete'],
];
const PREEXISTING_NEW_TABLES = ['mp_oauth_accounts', 'mp_oauth_bindings', 'mp_oauth_events', 'mp_oauth_attempts'];
const ALL_NEW_TABLES = [...PREEXISTING_NEW_TABLES, ...NEW_TABLES_BY_STAGE.flat()];
const EXPECT = [
  { tables: ['mp_oauth_exchange_gates'],
    columns: [['mp_oauth_attempts', 'exchange_fence'], ['mp_oauth_attempts', 'exchange_deadline_at'], ['mp_oauth_attempts', 'pending_token_expires_at']],
    constraints: [['mp_oauth_attempts', 'chk_mp_oauth_exchange_window'], ['mp_oauth_attempts', 'chk_mp_oauth_token_deadline'],
      ['mp_oauth_exchange_gates', 'chk_mp_oauth_gate_environment'], ['mp_oauth_exchange_gates', 'chk_mp_oauth_gate_owner']] },
  { tables: ['mp_oauth_operations', 'mp_oauth_operation_events'],
    columns: [['mp_oauth_accounts', 'credential_state'], ['mp_oauth_exchange_gates', 'operation_id']],
    constraints: [['mp_oauth_accounts', 'chk_mp_oauth_credential_state'], ['mp_oauth_exchange_gates', 'chk_mp_oauth_gate_operation']],
    triggers: ['mp_oauth_operation_events_no_update', 'mp_oauth_operation_events_no_delete'] },
  { columns: [['mp_oauth_operations', 'impact_scope'], ['mp_oauth_operations', 'affected_seller_id'], ['mp_oauth_operations', 'association_status']],
    indexes: [['mp_oauth_operations', 'idx_mp_oauth_impact', 'application_id,environment,impact_scope,affected_seller_id']],
    constraints: [['mp_oauth_operations', 'chk_mp_oauth_impact_scope'], ['mp_oauth_operations', 'chk_mp_oauth_association']] },
  { indexes: [['mp_oauth_operations', 'idx_mp_oauth_seller_order', 'application_id,environment,seller_id,fence']] },
  { tables: ['pet_booking_operations'],
    constraints: [['pet_booking_operations', 'fk_pet_booking_local'], ['pet_booking_operations', 'fk_pet_booking_turno'],
      ['pet_booking_operations', 'fk_pet_booking_binding'], ['pet_booking_operations', 'fk_pet_booking_account'],
      ['pet_booking_operations', 'chk_pet_booking_ids'], ['pet_booking_operations', 'chk_pet_booking_flags'],
      ['pet_booking_operations', 'chk_pet_booking_time'], ['pet_booking_operations', 'chk_pet_booking_checkout'],
      ['pet_booking_operations', 'chk_pet_booking_payment'], ['pet_booking_operations', 'chk_pet_booking_cancel'],
      ['pet_booking_operations', 'chk_pet_booking_policy'], ['pet_booking_operations', 'chk_pet_booking_receiver'],
      ['pet_booking_operations', 'chk_pet_booking_payload'], ['pet_booking_operations', 'chk_pet_booking_evidence'],
      ['pet_booking_operations', 'chk_pet_booking_money'], ['pet_booking_operations', 'chk_pet_booking_review'],
      ['pet_booking_operations', 'chk_pet_booking_actor'], ['pet_booking_operations', 'chk_pet_booking_claim']],
    uniques: [['pet_booking_operations', 'local_id,cliente_original_id,request_key'], ['pet_booking_operations', 'turno_id'],
      ['pet_booking_operations', 'application_id,environment,external_reference'], ['pet_booking_operations', 'application_id,environment,order_id']] },
  { columns: [['pet_booking_operations', 'credential_revision_used'], ['mp_oauth_operations', 'principal_kind'],
      ['mp_oauth_operations', 'financial_operation_id'], ['mp_oauth_operations', 'financial_purpose']],
    uniques: [['pet_booking_operations', 'id,local_id']],
    constraints: [['pet_booking_operations', 'chk_pet_booking_credential_revision'], ['mp_oauth_operations', 'fk_mp_oauth_financial_origin'],
      ['mp_oauth_operations', 'chk_mp_oauth_principal']] },
  { tables: ['pet_financial_attempt_events'], columns: [['pet_financial_attempt_events', 'creation_slot']],
    constraints: [['pet_financial_attempt_events', 'chk_pet_financial_attempt'], ['pet_financial_attempt_events', 'chk_pet_financial_kind'],
      ['pet_financial_attempt_events', 'chk_pet_financial_phase'], ['pet_financial_attempt_events', 'chk_pet_financial_revision'],
      ['pet_financial_attempt_events', 'chk_pet_financial_facts'], ['pet_financial_attempt_events', 'fk_pet_financial_operation']],
    uniques: [['pet_financial_attempt_events', 'local_id,operation_id,creation_slot']],
    triggers: ['pet_financial_events_no_update', 'pet_financial_events_no_delete'] },
];
const META_SQL = {
  tables: `SELECT CAST(COALESCE(JSON_ARRAYAGG(JSON_OBJECT('table',TABLE_NAME,'engine',ENGINE,'collation',TABLE_COLLATION,'comment',TABLE_COMMENT)),JSON_ARRAY()) AS CHAR) FROM (SELECT * FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME) t`,
  columns: `SELECT CAST(COALESCE(JSON_ARRAYAGG(JSON_OBJECT('table',TABLE_NAME,'column',COLUMN_NAME,'position',ORDINAL_POSITION,'type',COLUMN_TYPE,'nullable',IS_NULLABLE,'defaultValue',COLUMN_DEFAULT,'extra',EXTRA,'charset',CHARACTER_SET_NAME,'collation',COLLATION_NAME,'generation',GENERATION_EXPRESSION)),JSON_ARRAY()) AS CHAR) FROM (SELECT * FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,ORDINAL_POSITION) t`,
  indexes: `SELECT CAST(COALESCE(JSON_ARRAYAGG(JSON_OBJECT('table',TABLE_NAME,'index',INDEX_NAME,'nonUnique',NON_UNIQUE,'seq',SEQ_IN_INDEX,'column',COLUMN_NAME,'subPart',SUB_PART,'type',INDEX_TYPE,'expression',EXPRESSION)),JSON_ARRAY()) AS CHAR) FROM (SELECT * FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,INDEX_NAME,SEQ_IN_INDEX) t`,
  constraints: `SELECT CAST(COALESCE(JSON_ARRAYAGG(JSON_OBJECT('table',tc.TABLE_NAME,'constraint',tc.CONSTRAINT_NAME,'type',tc.CONSTRAINT_TYPE,'enforced',tc.ENFORCED,'clause',cc.CHECK_CLAUSE)),JSON_ARRAY()) AS CHAR) FROM (SELECT * FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() ORDER BY TABLE_NAME,CONSTRAINT_NAME) tc LEFT JOIN information_schema.CHECK_CONSTRAINTS cc ON cc.CONSTRAINT_SCHEMA=tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME=tc.CONSTRAINT_NAME`,
  fks: `SELECT CAST(COALESCE(JSON_ARRAYAGG(JSON_OBJECT('table',k.TABLE_NAME,'constraint',k.CONSTRAINT_NAME,'column',k.COLUMN_NAME,'position',k.ORDINAL_POSITION,'refTable',k.REFERENCED_TABLE_NAME,'refColumn',k.REFERENCED_COLUMN_NAME,'updateRule',r.UPDATE_RULE,'deleteRule',r.DELETE_RULE)),JSON_ARRAY()) AS CHAR) FROM (SELECT * FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY TABLE_NAME,CONSTRAINT_NAME,ORDINAL_POSITION) k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME`,
  triggers: `SELECT CAST(COALESCE(JSON_ARRAYAGG(JSON_OBJECT('name',TRIGGER_NAME,'table',EVENT_OBJECT_TABLE,'timing',ACTION_TIMING,'event',EVENT_MANIPULATION,'order',ACTION_ORDER,'statement',ACTION_STATEMENT)),JSON_ARRAY()) AS CHAR) FROM (SELECT * FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() ORDER BY EVENT_OBJECT_TABLE,ACTION_ORDER,TRIGGER_NAME) t`,
};
const TABLES_SQL = `SELECT CAST(COALESCE(JSON_ARRAYAGG(TABLE_NAME),JSON_ARRAY()) AS CHAR) FROM (SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME) t`;
const TRIGGERS_SQL = `SELECT CAST(COALESCE(JSON_ARRAYAGG(TRIGGER_NAME),JSON_ARRAY()) AS CHAR) FROM (SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() ORDER BY TRIGGER_NAME) t`;
class VerificationError extends Error { constructor(code) { super(code); this.code = code; } }
class SqlExecutionError extends Error { constructor(code) { super(code); this.code = code; } }
class TransportError extends Error { constructor(code) { super(code); this.code = code; } }

// Dependency injection is for offline synthetic tests; CLI never accepts an arbitrary target or baseline.
function createVerifier({ exec = execFileSync, readMigration = name => readFileSync(resolve(__dirname, '../../migrations', name), 'utf8'),
  expectedStructure = ORIGINAL_STRUCTURE, expectedData = ORIGINAL_DATA, emit = () => {} } = {}) {
const result = { target: TARGET, containerId: TARGET_ID, status: 'starting', migrations: [] };
let phase = 'target_guard';
let operation = 'verification';
function checkpoint() {
  // JSON roundtrip prevents reporters retaining a mutable reference to past events.
  try { emit(JSON.parse(JSON.stringify({ ...result, phase, operation }))); }
  catch { throw new TransportError('REPORT_WRITE_FAILED'); }
}
function docker(args, input) {
  return exec('docker', args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
}
function inspectTarget() {
  const info = JSON.parse(docker(['inspect', TARGET]))[0];
  assertEqual(info.Id, TARGET_ID, 'TARGET_ID_CHANGED');
  assertEqual(info.Name, `/${TARGET}`, 'TARGET_NAME_MISMATCH');
  assertEqual(info.Config.Image, 'mysql:9.7.4', 'TARGET_IMAGE_MISMATCH');
  assertEqual(info.State.Running, true, 'TARGET_NOT_RUNNING');
  assertEqual(info.HostConfig.NetworkMode, 'none', 'TARGET_NETWORK_NOT_ISOLATED');
  assertEqual(JSON.stringify(info.HostConfig.PortBindings), '{}', 'TARGET_HAS_PUBLISHED_PORTS');
  assertEqual(info.Mounts.length, 1, 'TARGET_MOUNT_SET_CHANGED');
  assertEqual(info.Mounts[0].Type, 'volume', 'TARGET_DATA_MOUNT_NOT_VOLUME');
  assertEqual(info.Mounts[0].Destination, '/var/lib/mysql', 'TARGET_DATA_MOUNT_MISMATCH');
  return info;
}
function mysql(sql) {
  try {
    // The immutable ID prevents a name replacement between inspect and exec.
    return docker(['exec', '-i', TARGET_ID, 'sh', '-c', 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --protocol=socket --user=root --database=railway --batch --raw --skip-column-names'], sql).trimEnd();
  } catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr) : '';
    const code = /ERROR (\d+) \(([A-Z0-9]+)\)/.exec(stderr);
    if (code) throw new SqlExecutionError(`MYSQL_ERROR_${code[1]}_STATE_${code[2]}`);
    // Docker/timeout failures are not evidence that the server rejected a DDL.
    throw new TransportError('MYSQL_TRANSPORT_FAILURE');
  }
}
function scalar(sql) {
  const value = mysql(sql).trim();
  if (!value) throw new VerificationError('EMPTY_QUERY_RESULT');
  return value;
}
function number(sql) {
  const value = scalar(sql);
  if (!/^\d+$/.test(value)) throw new VerificationError('INVALID_NUMERIC_QUERY_RESULT');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new VerificationError('UNSAFE_NUMERIC_QUERY_RESULT');
  return parsed;
}
function json(sql) {
  const raw = scalar(sql); // Preserve SQL/transport classification before parsing.
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new VerificationError('INVALID_JSON_METADATA'); }
  if (!Array.isArray(parsed)) throw new VerificationError('METADATA_NOT_ARRAY');
  return parsed;
}
const sha = value => createHash('sha256').update(value).digest('hex');
function metadata() { return Object.fromEntries(Object.entries(META_SQL).map(([name, sql]) => [name, canonical(json(sql))])); }
function originalMetadata(current, originalTables) {
  const tableSet = new Set(originalTables);
  const tableFor = { tables: 'table', columns: 'table', indexes: 'table', constraints: 'table', fks: 'table', triggers: 'table' };
  return Object.fromEntries(Object.entries(current).map(([key, rows]) => [key, rows.filter(row => tableSet.has(String(row[tableFor[key]] ?? '')))]));
}
function dataSignatures(tables) {
  const signatures = {};
  for (const table of tables) {
    const name = `\`${table.replace(/`/g, '``')}\``;
    const count = number(`SELECT COUNT(*) FROM ${name}`);
    const output = scalar(`CHECKSUM TABLE ${name}`);
    const columns = output.split('\t');
    if (columns.length !== 2 || !/^\d+$/.test(columns[1])) throw new VerificationError(`CHECKSUM_NULL_OR_INVALID:${table}`);
    assertEqual(columns[0], `${DATABASE}.${table}`, 'CHECKSUM_TABLE_MISMATCH');
    signatures[table] = { count, checksum: columns[1] };
  }
  return signatures;
}
function assertEqual(actual, expected, code) { if (actual !== expected) throw new VerificationError(code); }
function objectExists(kind, table, name) {
  const literal = value => `'${value.replace(/'/g, "''")}'`;
  if (kind === 'table') return number(`SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' AND TABLE_NAME=${literal(name)}`);
  if (kind === 'column') return number(`SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=${literal(table)} AND COLUMN_NAME=${literal(name)}`);
  if (kind === 'constraint') return number(`SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME=${literal(table)} AND CONSTRAINT_NAME=${literal(name)}`);
  if (kind === 'trigger') return number(`SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND TRIGGER_NAME=${literal(name)}`);
  throw new VerificationError('UNKNOWN_OBJECT_KIND');
}
function indexColumns(table, index) {
  const literal = value => `'${value.replace(/'/g, "''")}'`;
  const value = scalar(`SELECT COALESCE(MAX(columns_list),'__MISSING_INDEX__') FROM (SELECT GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS columns_list FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=${literal(table)} AND INDEX_NAME=${literal(index)} GROUP BY INDEX_NAME) x`);
  return value === '__MISSING_INDEX__' ? undefined : value;
}
function uniqueCount(table, columns) {
  const lit = value => `'${value.replace(/'/g, "''")}'`;
  return number(`SELECT COUNT(*) FROM (SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=${lit(table)} AND NON_UNIQUE=0 GROUP BY INDEX_NAME HAVING GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX)=${lit(columns)}) x`);
}
function assertSet(set, present, label) {
  for (const table of set.tables ?? []) assertEqual(objectExists('table', '', table), present ? 1 : 0, `${label}_TABLE_${table}`);
  for (const [table, column] of set.columns ?? []) assertEqual(objectExists('column', table, column), present ? 1 : 0, `${label}_COLUMN_${table}.${column}`);
  for (const [table, name] of set.constraints ?? []) assertEqual(objectExists('constraint', table, name), present ? 1 : 0, `${label}_CONSTRAINT_${name}`);
  /* Match the original verifier: compare the ordered indexed columns, not STATISTICS row count. */
  for (const [table, index, expectedColumns] of set.indexes ?? []) {
    const actual = indexColumns(table, index);
    if (!present) assertEqual(actual, undefined, `${label}_INDEX_PRESENT_${index}`);
    else assertEqual(actual, expectedColumns, `${label}_INDEX_COLUMNS_${index}`);
  }
  for (const [table, columns] of set.uniques ?? []) assertEqual(uniqueCount(table, columns), present ? 1 : 0, `${label}_UNIQUE_${table}`);
  for (const trigger of set.triggers ?? []) assertEqual(objectExists('trigger', '', trigger), present ? 1 : 0, `${label}_TRIGGER_${trigger}`);
}
function checksEnforced(set, label) {
  const lit = value => `'${value.replace(/'/g, "''")}'`;
  for (const [table, name] of set.constraints ?? []) {
    if (!name.startsWith('chk_')) continue;
    assertEqual(number(`SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME=${lit(table)} AND CONSTRAINT_NAME=${lit(name)} AND CONSTRAINT_TYPE='CHECK' AND ENFORCED='YES'`), 1, `${label}_CHECK_NOT_ENFORCED_${name}`);
  }
}
function tableCount(table) { return number(`SELECT COUNT(*) FROM \`${table}\``); }
function checkNewTablesEmpty(tables) { for (const table of tables) assertEqual(tableCount(table), 0, `NEW_TABLE_NOT_EMPTY_${table}`); }
function verify003Complete() {
  const prior = {
    columns: [['mp_oauth_attempts', 'callback_status'], ['mp_oauth_attempts', 'pending_grant_ciphertext'],
      ['mp_oauth_attempts', 'pending_seller_id'], ['mp_oauth_attempts', 'pending_scopes'], ['mp_oauth_attempts', 'pending_expires_in'],
      ['mp_oauth_attempts', 'confirmation_expires_at'], ['mp_oauth_attempts', 'confirmed_at']],
    indexes: [['mp_oauth_attempts', 'idx_mp_oauth_pending_confirmation', 'local_id,actor_user_id,application_id,environment,callback_status,confirmation_expires_at,id']],
    constraints: [['mp_oauth_attempts', 'chk_mp_oauth_callback_status'], ['mp_oauth_attempts', 'chk_mp_oauth_pending_grant'],
      ['mp_oauth_attempts', 'chk_mp_oauth_confirmed_at']],
  };
  assertSet(prior, true, '003_ALREADY_COMPLETE');
  checksEnforced(prior, '003_ALREADY_COMPLETE');
}
function verify002Present() {
  const prior = { tables: PREEXISTING_NEW_TABLES, triggers: ['mp_oauth_events_no_update', 'mp_oauth_events_no_delete'],
    uniques: [['mp_oauth_accounts', 'application_id,environment,seller_id'], ['mp_oauth_accounts', 'id,application_id,environment'],
      ['mp_oauth_bindings', 'id,local_id,account_id'], ['mp_oauth_bindings', 'local_id,application_id,environment,active_marker']] };
  assertSet(prior, true, '002_ALREADY_COMPLETE');
}
function baselineSnapshot() {
  const tables = json(TABLES_SQL).map(String).sort();
  const triggers = json(TRIGGERS_SQL).map(String).sort();
  const excluded = new Set(ALL_NEW_TABLES);
  const originalTables = tables.filter(table => !excluded.has(table));
  const originalTriggers = triggers.filter(name => !name.startsWith('mp_oauth_') && !name.startsWith('pet_financial_'));
  assertEqual(tables.length, 30, 'RESUME_TABLE_COUNT_MISMATCH');
  assertEqual(triggers.length, 9, 'RESUME_TRIGGER_COUNT_MISMATCH');
  assertEqual(originalTables.length, 26, 'ORIGINAL_TABLE_SET_MISMATCH');
  assertEqual(originalTriggers.length, 7, 'ORIGINAL_TRIGGER_SET_MISMATCH');
  for (const kind of ['VIEWS', 'ROUTINES', 'EVENTS']) {
    const field = kind === 'VIEWS' ? 'TABLE_SCHEMA' : kind === 'ROUTINES' ? 'ROUTINE_SCHEMA' : 'EVENT_SCHEMA';
    assertEqual(number(`SELECT COUNT(*) FROM information_schema.${kind} WHERE ${field}=DATABASE()`), 0, `RESUME_UNEXPECTED_${kind}`);
  }
  const meta = originalMetadata(metadata(), originalTables);
  assertEqual(fingerprint(meta), expectedStructure, 'ORIGINAL_STRUCTURE_BASELINE_MISMATCH');
  const data = dataSignatures(originalTables);
  assertEqual(fingerprint(data), expectedData, 'ORIGINAL_DATA_BASELINE_MISMATCH');
  const known = { locales: 6, turnos: 345, clientes: 112, mascotas: 122, servicios: 16, pagos: 46, pagos_suscripcion: 3 };
  for (const [table, count] of Object.entries(known)) assertEqual(data[table].count, count, `KNOWN_BASELINE_COUNT_${table}`);
  verify002Present();
  verify003Complete();
  const stage004 = { constraints: [['mp_oauth_attempts', 'chk_mp_oauth_pending_payload_complete']] };
  assertSet(stage004, true, '004_ALREADY_COMPLETE');
  checksEnforced(stage004, '004_ALREADY_COMPLETE');
  checkNewTablesEmpty(PREEXISTING_NEW_TABLES);
  return { originalTables, originalTriggers, metadata: meta, data,
    structureFingerprint: fingerprint(meta), dataFingerprint: fingerprint(data) };
}

function run() {
// A second call must not mutate an already complete/stopped report or retry a DDL.
if (result.status !== 'starting') return { status: 'refused', code: 'VERIFIER_INSTANCE_ALREADY_USED', migrations: [] };
try {
  assertEqual(MIGRATIONS.length, EXPECT.length, 'INVALID_MIGRATION_MANIFEST');
  assertEqual(MIGRATIONS.length, EXPECTED_COUNTS.length, 'INVALID_STAGE_COUNTS');
  assertEqual(MIGRATIONS.length, NEW_TABLES_BY_STAGE.length, 'INVALID_TABLE_MANIFEST');
  assertEqual(MIGRATIONS.length, NEW_TRIGGERS_BY_STAGE.length, 'INVALID_TRIGGER_MANIFEST');
  const target = inspectTarget();
  result.targetGuard = { idVerified: true, image: target.Config.Image, isolatedNetwork: true, noPublishedPorts: true };
  assertEqual(scalar('SELECT CONCAT(VERSION(),"|",DATABASE(),"|",@@hostname)'), '9.7.4|railway|98cb881503f5', 'MYSQL_IDENTITY_MISMATCH');
  phase = 'resume_baseline_match';
  const baseline = baselineSnapshot();
  result.originalBaselineReused = { structureFingerprint: baseline.structureFingerprint,
    dataFingerprint: baseline.dataFingerprint, tables: 26, triggers: 7, checksumsAllNonNull: true };
  result.status = 'running';
  checkpoint();
  let addedTables = [...PREEXISTING_NEW_TABLES];
  const addedTriggers = ['mp_oauth_events_no_update', 'mp_oauth_events_no_delete'];

  for (let i = 0; i < MIGRATIONS.length; i += 1) {
    const name = MIGRATIONS[i];
    phase = `${name}:preflight`;
    operation = 'verification';
    const stage = { file: name, sqlStatus: 'not-run', verificationStatus: 'preflight' };
    result.migrations.push(stage);
    // Revalidate isolation before EACH write, not only after it.
    inspectTarget();
    assertSet(EXPECT[i], false, `PRE_${name}`);
    checkNewTablesEmpty(addedTables); // Enforce no live/new OAuth writers before backfills.
    phase = `${name}:read-file`;
    operation = 'file-read';
    const sql = readMigration(name);
    stage.sha256 = sha(sql);
    phase = `${name}:sql`;
    stage.verificationStatus = 'not-run';
    operation = 'migration-sql';
    checkpoint(); // Durable transcript BEFORE dispatch, even if SQL or verification fails.
    stage.sqlStatus = 'dispatching';
    mysql(sql);
    stage.sqlStatus = 'exit-0';
    phase = `${name}:verification`;
    operation = 'verification';
    stage.verificationStatus = 'pending';
    checkpoint(); // Never hide successful SQL behind a failed postcondition.
    assertSet(EXPECT[i], true, `POST_${name}`);
    checksEnforced(EXPECT[i], name);
    addedTables.push(...NEW_TABLES_BY_STAGE[i]);
    addedTriggers.push(...NEW_TRIGGERS_BY_STAGE[i]);
    const actualTables = json(TABLES_SQL).map(String).sort();
    const actualTriggers = json(TRIGGERS_SQL).map(String).sort();
    assertEqual(actualTables.length, EXPECTED_COUNTS[i][0], `TABLE_COUNT_${name}`);
    assertEqual(actualTriggers.length, EXPECTED_COUNTS[i][1], `TRIGGER_COUNT_${name}`);
    assertSameNames(actualTables, [...baseline.originalTables, ...addedTables], `TABLE_SET_${name}`);
    assertSameNames(actualTriggers, [...baseline.originalTriggers, ...addedTriggers], `TRIGGER_SET_${name}`);
    if (i === 1) assertEqual(objectExists('constraint', 'mp_oauth_exchange_gates', 'chk_mp_oauth_gate_owner'), 0, '006_OLD_GATE_CHECK_REMAINS');
    checkNewTablesEmpty(addedTables);
    inspectTarget();
    stage.tables = actualTables.length;
    stage.triggers = actualTriggers.length;
    stage.expectedObjectsPresent = true;
    stage.newTablesEmpty = true;
    stage.verificationStatus = 'pass';
    checkpoint();
  }

  phase = 'final_comparison';
  const actualTables = json(TABLES_SQL).map(String).sort();
  const actualTriggers = json(TRIGGERS_SQL).map(String).sort();
  assertEqual(actualTables.length, 35, 'FINAL_TABLE_COUNT');
  assertEqual(actualTriggers.length, 13, 'FINAL_TRIGGER_COUNT');
  assertEqual(number(`SELECT COUNT(*) FROM information_schema.VIEWS WHERE TABLE_SCHEMA=DATABASE()`), 0, 'FINAL_VIEWS');
  assertEqual(number(`SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=DATABASE()`), 0, 'FINAL_ROUTINES');
  assertEqual(number(`SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA=DATABASE()`), 0, 'FINAL_EVENTS');
  assertSameNames(actualTables, [...baseline.originalTables, ...ALL_NEW_TABLES], 'FINAL_TABLE_SET');
  assertSameNames(actualTriggers, [...baseline.originalTriggers, ...addedTriggers], 'FINAL_TRIGGER_SET');
  const finalMeta = originalMetadata(metadata(), baseline.originalTables);
  const finalData = dataSignatures(baseline.originalTables);
  assertEqual(fingerprint(finalMeta), expectedStructure, 'FINAL_ORIGINAL_STRUCTURE_CHANGED');
  assertEqual(fingerprint(finalData), expectedData, 'FINAL_ORIGINAL_DATA_CHANGED');
  checkNewTablesEmpty(ALL_NEW_TABLES);
  result.final = { tables: actualTables.length, triggers: actualTriggers.length,
    originalTablesAndTriggersUnchanged: true, originalDataChecksumsUnchanged: true,
    allNewTablesEmpty: true, structureFingerprint: fingerprint(finalMeta), dataFingerprint: fingerprint(finalData) };
  result.status = 'complete';
  result.completedCount = result.migrations.length;
} catch (error) {
  result.status = 'stopped';
  result.stoppedAt = phase;
  result.operation = operation;
  result.stopType = error instanceof SqlExecutionError ? 'sql' : error instanceof TransportError ? 'transport'
    : error instanceof VerificationError || error?.code === 'ERR_ASSERTION' ? 'verification' : 'execution';
  result.stopCode = error instanceof SqlExecutionError || error instanceof VerificationError || error instanceof TransportError
    ? error.code : error?.code === 'ERR_ASSERTION' && /^[A-Z0-9_.:-]+$/.test(error.message) ? error.message : 'UNEXPECTED_EXECUTION_FAILURE';
  const stage = result.migrations.at(-1);
  if (stage?.sqlStatus === 'dispatching') {
    stage.sqlStatus = error instanceof SqlExecutionError ? 'error' : 'unknown';
    stage.sqlError = result.stopCode;
  }
  // A failure in final comparison must not erase an already verified migration's result.
  if (stage && operation === 'verification' && phase.startsWith(`${stage.file}:`)) stage.verificationStatus = 'failed';
  result.completedCount = result.migrations.filter(row => row.sqlStatus === 'exit-0' && row.verificationStatus === 'pass').length;
}
return JSON.parse(JSON.stringify(result));
}
return { run, json, number, indexColumns, assertSet, dataSignatures, inspectTarget };
}

function assertSameNames(actual, expected, code) {
  if (JSON.stringify([...actual].sort()) !== JSON.stringify([...expected].sort())) throw new VerificationError(code);
}

// Same canonicalization as the ORIGINAL baseline; no changed sort/whitespace rules or rebaselining.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
function fingerprint(value) { return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex'); }

if (require.main === module) {
  if (process.argv.slice(2).join(' ') !== '--apply-from-005' || process.env.NODE_ENV === 'production') {
    console.error(JSON.stringify({ status: 'refused', code: 'EXPLICIT_LOCAL_APPLY_REQUIRED' }));
    process.exitCode = 1;
  } else {
    const result = createVerifier({ emit: event => console.log(JSON.stringify(event)) }).run();
    console.log(JSON.stringify(result));
    process.exitCode = result.status === 'complete' ? 0 : 1;
  }
}

module.exports = { createVerifier, fingerprint, VerificationError, SqlExecutionError, TransportError,
  contract: { TARGET, TARGET_ID, DATABASE, MIGRATIONS, EXPECTED_COUNTS, EXPECT, META_SQL, TABLES_SQL, TRIGGERS_SQL,
    NEW_TABLES_BY_STAGE, NEW_TRIGGERS_BY_STAGE, PREEXISTING_NEW_TABLES, ALL_NEW_TABLES, ORIGINAL_STRUCTURE, ORIGINAL_DATA } };
