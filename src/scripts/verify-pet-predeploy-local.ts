/** Offline migration verification only. Never imports config/db, dotenv, app/server or a provider.
 * Source: fixed Docker agenda_mysql/agenda_db, SELECT/SHOW only. Target: a NEW network-none container.
 * No production mode, arbitrary DB arguments, resets, reruns or automatic repair of partial DDL. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import mysql, { type RowDataPacket } from 'mysql2/promise';

const SRC='agenda_mysql',DB='agenda_db',PORT=3307;
const TGT='agenda_pet_predeploy_verify',TDB='agenda_pet_predeploy_verify';
const MIGRATIONS=[
  '20261023_001_pet_deposit_config_expiration.sql',
  '20261125_002_mp_oauth_complete.sql','20261125_003_mp_oauth_confirmation.sql',
  '20261125_004_mp_oauth_pending_integrity.sql','20261125_005_mp_oauth_exchange_fencing.sql',
  '20261125_006_mp_oauth_operations.sql','20261125_007_mp_oauth_affectation.sql',
  '20261126_001_mp_oauth_ordering.sql','20261127_001_pet_booking_operations.sql',
  '20261127_002_mp_oauth_financial_principal.sql','20261129_001_pet_financial_diagnostics.sql',
] as const;
const REMOVED:Record<string,readonly string[]>={
  locales:['pet_deposit_enabled','pet_deposit_amount','chk_locales_pet_deposit_enabled',
    'chk_locales_pet_deposit_amount','chk_locales_pet_deposit_required'],
  turnos:['pet_deposit_expires_at','idx_turnos_pet_deposit_expiration'],
};
const FORBIDDEN=/\b(?:mp_oauth_[a-z0-9_]*|pet_booking_operations|pet_financial_attempt_events|pet_deposit_enabled|pet_deposit_amount|pet_deposit_expires_at|idx_turnos_pet_deposit_expiration)\b/i;
const SLEEP=new Int32Array(new SharedArrayBuffer(4));
let phase='preflight',targetPassword='';
type AnyRow=Record<string,unknown>;

const isExcluded=(table:string)=>table.startsWith('mp_oauth_')||['pet_booking_operations','pet_financial_attempt_events'].includes(table);
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const sqlString=(value:string)=>`'${value.replace(/'/g,"''")}'`;
const migrationSql=(name:string)=>readFileSync(resolve(__dirname,'../../migrations',name),'utf8');
const canonicalDdl=(ddl:string)=>ddl.replace(/ AUTO_INCREMENT=\d+/g,'');
const sleep=(ms:number)=>Atomics.wait(SLEEP,0,0,ms);

function docker(args:string[],input?:string){
  try{return execFileSync('docker',args,{input,encoding:'utf8',stdio:['pipe','pipe','pipe'],timeout:120000,maxBuffer:16*1024*1024});}
  catch(error){
    const stderr=error&&typeof error==='object'&&'stderr'in error?String(error.stderr):'';
    if(process.env.VERIFY_DEBUG==='1'&&stderr)console.error(stderr.slice(0,500));
    const number=/ERROR (\d+) \([A-Z0-9]+\)/.exec(stderr)?.[1];
    throw new Error(number?`MYSQL_ERROR_${number}`:'DOCKER_COMMAND_FAILED');
  }
}
function inspect(name:string){
  try{return (JSON.parse(docker(['inspect',name])) as {
    Name:string;Image:string;Config:{Image:string;Hostname:string;Env:string[];Labels:Record<string,string>};
    State:{Running:boolean};HostConfig:{NetworkMode:string;PortBindings:unknown};Mounts:unknown[];
  }[])[0];}catch{return undefined;}
}
function targetMysql(sql:string){
  return docker(['exec','-i','-e',`MYSQL_PWD=${targetPassword}`,TGT,'mysql','--protocol=socket','--user=root',
    `--database=${TDB}`,'--batch','--raw','--skip-column-names','--default-character-set=utf8mb4'],sql);
}
const targetScalar=(sql:string)=>targetMysql(sql).trim();
function targetNumber(sql:string){const value=targetScalar(sql);assert.match(value,/^\d+$/,`TARGET_SCALAR_INVALID:${value}`);return Number(value);}
function targetJson<T=AnyRow>(sql:string):T[]{const value=targetScalar(sql);return value==='NULL'||value===''?[]:JSON.parse(value) as T[];}

function isDefinitionLine(line:string,name:string){
  const text=line.trim();
  return text.startsWith(`\`${name}\` `)||text.startsWith(`KEY \`${name}\` `)||
    text.startsWith(`UNIQUE KEY \`${name}\` `)||text.startsWith(`CONSTRAINT \`${name}\` `);
}
function reconstruct(table:string,ddl:string){
  const removed=REMOVED[table]??[];
  let lines=ddl.split('\n');
  for(const name of removed){
    assert.equal(lines.filter(line=>isDefinitionLine(line,name)).length,1,`BASELINE_COMPONENT_NOT_UNIQUE:${name}`);
    lines=lines.filter(line=>!isDefinitionLine(line,name));
  }
  const baseline=canonicalDdl(lines.join('\n').replace(/,\n\)/g,'\n)'));
  assert.ok(!FORBIDDEN.test(baseline),`BASELINE_HAS_TARGET_DEPENDENCY:${table}`);
  assert.ok(!baseline.includes(`\`${DB}\`.`),'BASELINE_CROSS_SCHEMA_REFERENCE');
  return baseline;
}
function topological(tables:string[],deps:Map<string,Set<string>>){
  const present=new Set(tables),indegree=new Map(tables.map(table=>[table,0])),children=new Map<string,string[]>();
  for(const [child,parents] of deps){
    if(!present.has(child))continue;
    for(const parent of parents){
      assert.ok(present.has(parent),`BASELINE_DEPENDS_ON_EXCLUDED:${child}->${parent}`);
      children.set(parent,[...(children.get(parent)??[]),child]);
      indegree.set(child,(indegree.get(child)??0)+1);
    }
  }
  const queue=tables.filter(table=>indegree.get(table)===0).sort(),order:string[]=[];
  while(queue.length){
    const table=queue.shift() as string;order.push(table);
    for(const child of children.get(table)??[]){
      const next=(indegree.get(child)??0)-1;indegree.set(child,next);
      if(next===0)queue.push(child);
    }
  }
  return order.length===tables.length?order:undefined;
}
const MD_COLUMNS=`SELECT CAST(COALESCE(JSON_ARRAYAGG(JSON_OBJECT('table',TABLE_NAME,'column',COLUMN_NAME,
 'position',ORDINAL_POSITION,'type',COLUMN_TYPE,'nullable',IS_NULLABLE,'defaultValue',COLUMN_DEFAULT,
 'extra',EXTRA,'charset',CHARACTER_SET_NAME,'collation',COLLATION_NAME,'generation',GENERATION_EXPRESSION)),JSON_ARRAY()) AS CHAR) AS json
 FROM (SELECT * FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,ORDINAL_POSITION) t`;
const MD_TABLES=`SELECT CAST(COALESCE(JSON_ARRAYAGG(JSON_OBJECT('table',TABLE_NAME,'engine',ENGINE,
 'collation',TABLE_COLLATION,'comment',TABLE_COMMENT)),JSON_ARRAY()) AS CHAR) AS json
 FROM (SELECT * FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME) t`;
const MD_INDEXES=`SELECT CAST(COALESCE(JSON_ARRAYAGG(JSON_OBJECT('table',TABLE_NAME,'index',INDEX_NAME,
 'nonUnique',NON_UNIQUE,'seq',SEQ_IN_INDEX,'column',COLUMN_NAME,'subPart',SUB_PART,'type',INDEX_TYPE,
 'expression',EXPRESSION)),JSON_ARRAY()) AS CHAR) AS json
 FROM (SELECT * FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,INDEX_NAME,SEQ_IN_INDEX) t`;
const MD_CONSTRAINTS=`SELECT CAST(COALESCE(JSON_ARRAYAGG(JSON_OBJECT('table',tc.TABLE_NAME,
 'constraint',tc.CONSTRAINT_NAME,'type',tc.CONSTRAINT_TYPE,'enforced',tc.ENFORCED,'clause',cc.CHECK_CLAUSE)),JSON_ARRAY()) AS CHAR) AS json
 FROM (SELECT * FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() ORDER BY TABLE_NAME,CONSTRAINT_NAME) tc
 LEFT JOIN information_schema.CHECK_CONSTRAINTS cc
   ON cc.CONSTRAINT_SCHEMA=tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME=tc.CONSTRAINT_NAME`;
const MD_FKS=`SELECT CAST(COALESCE(JSON_ARRAYAGG(JSON_OBJECT('table',k.TABLE_NAME,'constraint',k.CONSTRAINT_NAME,
 'column',k.COLUMN_NAME,'position',k.ORDINAL_POSITION,'refTable',k.REFERENCED_TABLE_NAME,
 'refColumn',k.REFERENCED_COLUMN_NAME,'updateRule',r.UPDATE_RULE,'deleteRule',r.DELETE_RULE)),JSON_ARRAY()) AS CHAR) AS json
 FROM (SELECT * FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE()
   AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY TABLE_NAME,CONSTRAINT_NAME,ORDINAL_POSITION) k
 JOIN information_schema.REFERENTIAL_CONSTRAINTS r
   ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME`;
const MD_TRIGGERS=`SELECT CAST(COALESCE(JSON_ARRAYAGG(JSON_OBJECT('name',TRIGGER_NAME,'table',EVENT_OBJECT_TABLE,
 'timing',ACTION_TIMING,'event',EVENT_MANIPULATION,'order',ACTION_ORDER,'statement',ACTION_STATEMENT)),JSON_ARRAY()) AS CHAR) AS json
 FROM (SELECT * FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() ORDER BY EVENT_OBJECT_TABLE,ACTION_ORDER,TRIGGER_NAME) t`;
const METADATA=[['tables',MD_TABLES],['columns',MD_COLUMNS],['indexes',MD_INDEXES],
  ['constraints',MD_CONSTRAINTS],['fks',MD_FKS],['triggers',MD_TRIGGERS]] as const;

async function sourceCatalog(){
  const info=inspect(SRC);assert.ok(info,'SOURCE_CONTAINER_MISSING');
  assert.equal(info.Config.Image,'mysql:8');assert.equal(info.State.Running,true);
  const password=info.Config.Env.find(value=>value.startsWith('MYSQL_ROOT_PASSWORD='))?.slice('MYSQL_ROOT_PASSWORD='.length);
  assert.ok(password,'LOCAL_SOURCE_PASSWORD_UNAVAILABLE');
  const db=await mysql.createConnection({host:'127.0.0.1',port:PORT,user:'root',password,database:DB,multipleStatements:false,timezone:'Z'});
  const read=async(sql:string)=>{assert.match(sql,/^(SELECT|SHOW)\b/);return (await db.query<RowDataPacket[]>(sql))[0];};
  try{
    await db.query('START TRANSACTION READ ONLY');
    const identity=(await read('SELECT DATABASE() AS db,@@hostname AS host,VERSION() AS version'))[0];
    assert.equal(identity.db,DB);assert.equal(identity.host,info.Config.Hostname);
    const tableRows=await read("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME");
    const triggerRows=await read(`SELECT TRIGGER_NAME,EVENT_OBJECT_TABLE FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() ORDER BY EVENT_OBJECT_TABLE,TRIGGER_NAME`);
    const otherObjects=await read(`SELECT 'view' AS kind,TABLE_NAME AS name FROM information_schema.VIEWS WHERE TABLE_SCHEMA=DATABASE()
      UNION ALL SELECT 'routine',ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=DATABASE()
      UNION ALL SELECT 'event',EVENT_NAME FROM information_schema.EVENTS WHERE EVENT_SCHEMA=DATABASE()`);
    assert.equal(otherObjects.length,0,'UNREVIEWED_BASELINE_OBJECT');
    const allTables=tableRows.map(row=>String(row.TABLE_NAME));
    const original=new Map<string,string>(),baseline=new Map<string,string>();
    for(const table of allTables){
      const [result]=await read(`SHOW CREATE TABLE \`${table}\``);
      const ddl=String(result['Create Table']);original.set(table,ddl);
      if(!isExcluded(table))baseline.set(table,reconstruct(table,ddl));
    }
    const baselineTriggers=new Map<string,string>(),excludedTriggers:{name:string;table:string}[]=[];
    for(const row of triggerRows){
      const name=String(row.TRIGGER_NAME),table=String(row.EVENT_OBJECT_TABLE);
      const [result]=await read(`SHOW CREATE TRIGGER \`${name}\``);
      const statement=String(result['SQL Original Statement']);
      if(isExcluded(table)){excludedTriggers.push({name,table});continue;}
      assert.ok(baseline.has(table),`BASELINE_TRIGGER_PARENT_MISSING:${name}`);
      assert.ok(!FORBIDDEN.test(statement),`BASELINE_TRIGGER_HAS_TARGET_DEPENDENCY:${name}`);
      assert.ok(!statement.includes(`\`${DB}\`.`),'BASELINE_TRIGGER_CROSS_SCHEMA_REFERENCE');
      baselineTriggers.set(name,statement);
    }
    const fkRows=await read(`SELECT TABLE_NAME,REFERENCED_TABLE_NAME FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA=DATABASE() AND REFERENCED_TABLE_SCHEMA=DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL`);
    const fkDeps=new Map<string,Set<string>>();
    for(const row of fkRows){
      const child=String(row.TABLE_NAME),parent=String(row.REFERENCED_TABLE_NAME);
      if(isExcluded(child))continue;
      assert.ok(baseline.has(parent),`BASELINE_DEPENDS_ON_EXCLUDED:${child}->${parent}`);
      const parents=fkDeps.get(child)??new Set<string>();parents.add(parent);fkDeps.set(child,parents);
    }
    const metadata:Record<string,AnyRow[]>={};
    for(const [name,sql] of METADATA){const rows=await read(sql);metadata[name]=JSON.parse(String(rows[0].json)) as AnyRow[];}
    return {version:String(identity.version),baseline,baselineTriggers,excludedTables:allTables.filter(isExcluded),
      excludedTriggers,fkDeps,fingerprint:hash(JSON.stringify([...original].map(([table,ddl])=>[table,canonicalDdl(ddl)]))),metadata};
  }finally{await db.rollback();await db.end();}
}
type SourceCatalog=Awaited<ReturnType<typeof sourceCatalog>>;

function targetMetadata(){
  const result:Record<string,AnyRow[]>={};
  for(const [name,sql] of METADATA)result[name]=targetJson(sql);
  return result;
}
function stableStringify(value:unknown):string{
  if(Array.isArray(value))return `[${value.map(stableStringify).join(',')}]`;
  if(value&&typeof value==='object'){
    const record=value as Record<string,unknown>;
    return `{${Object.keys(record).sort().map(key=>`${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
function filteredSource(md:Record<string,AnyRow[]>){
  const removed=(table:string,name:string)=>(REMOVED[table]??[]).includes(name);
  const removedColumns=new Map<string,number[]>();
  for(const row of md.columns){
    const table=String(row.table),column=String(row.column);
    if(removed(table,column))removedColumns.set(table,[...(removedColumns.get(table)??[]),Number(row.position)]);
  }
  const adjust=(row:AnyRow)=>{
    const position=Number(row.position),before=(removedColumns.get(String(row.table))??[]).filter(value=>value<position).length;
    return {...row,position:position-before};
  };
  return {
    tables:md.tables.filter(row=>!isExcluded(String(row.table))),
    columns:md.columns.filter(row=>!isExcluded(String(row.table))&&!removed(String(row.table),String(row.column))).map(adjust),
    indexes:md.indexes.filter(row=>!isExcluded(String(row.table))&&!removed(String(row.table),String(row.index))),
    constraints:md.constraints.filter(row=>!isExcluded(String(row.table))&&!removed(String(row.table),String(row.constraint))),
    fks:md.fks.filter(row=>!isExcluded(String(row.table))),
    triggers:md.triggers.filter(row=>!isExcluded(String(row.table))),
  };
}
function canonicalMetadata(md:Record<string,AnyRow[]>){
  const result:Record<string,string[]>={};
  for(const [name,rows] of Object.entries(md)){
    result[name]=rows.map(row=>stableStringify(name==='triggers'?{...row,statement:String(row.statement).replace(/\s+/g,' ').trim()}:row)).sort();
  }
  return result;
}
function assertMetadataEqual(source:Record<string,AnyRow[]>,target:Record<string,AnyRow[]>){
  const expected=canonicalMetadata(filteredSource(source)),actual=canonicalMetadata(target);
  for(const name of Object.keys(expected))assert.deepEqual(actual[name],expected[name],`BASELINE_MISMATCH_${name.toUpperCase()}`);
}

function createTarget(){
  assert.equal(inspect(TGT),undefined,'TARGET_ALREADY_EXISTS');
  targetPassword=randomBytes(24).toString('hex');
  docker(['run','-d','--name',TGT,'--network','none','--label','agendaok.verification=pet-predeploy',
    '-e',`MYSQL_ROOT_PASSWORD=${targetPassword}`,'-e',`MYSQL_DATABASE=${TDB}`,'mysql:8','--skip-log-bin']);
  let ready=false;
  for(let attempt=0;attempt<90;attempt+=1){
    try{targetMysql('SELECT 1');ready=true;break;}catch{sleep(1000);}
  }
  assert.ok(ready,'TARGET_NOT_READY');
  const info=inspect(TGT);assert.ok(info);
  assert.equal(info.Config.Image,'mysql:8');assert.equal(info.HostConfig.NetworkMode,'none');
  assert.deepEqual(info.HostConfig.PortBindings,{});
  const identity=targetScalar('SELECT CONCAT(DATABASE(),"|",@@hostname,"|",VERSION())').split('|');
  assert.equal(identity[0],TDB,'TARGET_DB_MISMATCH');assert.equal(identity[1],info.Config.Hostname,'TARGET_HOST_MISMATCH');
  return {version:identity[2]};
}

function createBaseline(source:SourceCatalog){
  assert.equal(targetNumber(`SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()`),0,'TARGET_NOT_EMPTY');
  const tables=[...source.baseline.keys()],order=topological(tables,source.fkDeps),cyclic=order===undefined;
  for(const table of order??tables)targetMysql(`${cyclic?'SET FOREIGN_KEY_CHECKS=0;\n':''}${source.baseline.get(table)}`);
  for(const statement of source.baselineTriggers.values()){
    const body=statement.replace(/CREATE\s+DEFINER\s*=\s*`[^`]*`@`[^`]*`\s+/i,'CREATE ');
    assert.ok(!body.includes('$$'),`BASELINE_TRIGGER_DELIMITER_CONFLICT:${statement.slice(0,40)}`);
    targetMysql(`DELIMITER $$\n${body}\n$$\nDELIMITER ;\n`);
  }
  const installedTables=targetJson<string>(`SELECT CAST(COALESCE(JSON_ARRAYAGG(TABLE_NAME),JSON_ARRAY()) AS CHAR) AS json FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()`).map(String);
  assert.deepEqual(installedTables.sort(),[...tables].sort(),'BASELINE_TABLE_SET_MISMATCH');
  const installedTriggers=targetJson<string>(`SELECT CAST(COALESCE(JSON_ARRAYAGG(TRIGGER_NAME),JSON_ARRAY()) AS CHAR) AS json FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()`).map(String);
  assert.deepEqual(installedTriggers.sort(),[...source.baselineTriggers.keys()].sort(),'BASELINE_TRIGGER_SET_MISMATCH');
  const names=targetJson<{kind:string;name:string;table:string}>(`SELECT CAST(COALESCE(JSON_ARRAYAGG(JSON_OBJECT('kind',kind,'name',name,'table',table_name)),JSON_ARRAY()) AS CHAR) AS json FROM (
    SELECT 'column' AS kind,COLUMN_NAME AS name,TABLE_NAME AS table_name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
    UNION ALL SELECT 'index',INDEX_NAME,TABLE_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE()
    UNION ALL SELECT 'constraint',CONSTRAINT_NAME,TABLE_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE()) x`);
  assert.equal(names.filter(row=>FORBIDDEN.test(String(row.name))).length,0,'BASELINE_HAS_TARGET_COMPONENT');
  const fks=targetJson<{table:string;refTable:string}>(`SELECT CAST(COALESCE(JSON_ARRAYAGG(JSON_OBJECT('table',TABLE_NAME,'refTable',REFERENCED_TABLE_NAME)),JSON_ARRAY()) AS CHAR) AS json
    FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL`);
  for(const row of fks)assert.ok(source.baseline.has(String(row.refTable)),`BASELINE_FK_TARGET:${row.table}->${row.refTable}`);
  assertMetadataEqual(source.metadata,targetMetadata());
  return {tables:tables.length,triggers:source.baselineTriggers.size,cyclic,excludedTables:source.excludedTables,
    excludedTriggers:source.excludedTriggers,removedComponents:REMOVED};
}
function tableCount(table:string){return targetNumber(`SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=${sqlString(table)}`);}
function columnCount(table:string,column:string){return targetNumber(`SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=${sqlString(table)} AND COLUMN_NAME=${sqlString(column)}`);}
function constraintCount(table:string,name:string){return targetNumber(`SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME=${sqlString(table)} AND CONSTRAINT_NAME=${sqlString(name)}`);}
function triggerCount(name:string){return targetNumber(`SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND TRIGGER_NAME=${sqlString(name)}`);}
function uniqueCount(table:string,columns:string){
  return targetNumber(`SELECT COUNT(*) FROM (SELECT INDEX_NAME FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=${sqlString(table)} AND NON_UNIQUE=0
    GROUP BY INDEX_NAME HAVING GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX)=${sqlString(columns)}) x`);
}
function indexColumns(table:string,index:string){
  const rows=targetJson<{columns_list:string|null}>(`SELECT CAST(COALESCE(JSON_ARRAYAGG(JSON_OBJECT('columns_list',columns_list)),JSON_ARRAY()) AS CHAR) AS json FROM (
    SELECT GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS columns_list FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=${sqlString(table)} AND INDEX_NAME=${sqlString(index)} GROUP BY INDEX_NAME) x`);
  return rows[0]?.columns_list??undefined;
}
function targetOauthObjects(){return targetNumber(`SELECT (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME REGEXP '^mp_oauth_')
  +(SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND TRIGGER_NAME REGEXP '^mp_oauth_')`);}
function rowCount(table:string){return targetNumber(`SELECT COUNT(*) FROM \`${table}\``);}

type ObjSet={tables?:string[];columns?:Array<[string,string]>;indexes?:Array<[string,string,string|null]>;
  constraints?:Array<[string,string]>;uniques?:Array<[string,string]>;triggers?:string[]};
function assertSet(set:ObjSet,present:boolean,label:string){
  const mode=present?'MISSING':'PARTIAL';
  for(const table of set.tables??[])assert.equal(tableCount(table),present?1:0,`${label}_${mode}_TABLE_${table}`);
  for(const [table,column] of set.columns??[])assert.equal(columnCount(table,column),present?1:0,`${label}_${mode}_COLUMN_${table}.${column}`);
  for(const [table,name] of set.constraints??[])assert.equal(constraintCount(table,name),present?1:0,`${label}_${mode}_CONSTRAINT_${name}`);
  for(const [table,columns] of set.uniques??[])assert.equal(uniqueCount(table,columns),present?1:0,`${label}_${mode}_UNIQUE_${table}(${columns})`);
  for(const name of set.triggers??[])assert.equal(triggerCount(name),present?1:0,`${label}_${mode}_TRIGGER_${name}`);
  for(const [table,index,columns] of set.indexes??[]){
    const installed=indexColumns(table,index);
    if(!present){assert.equal(installed,undefined,`${label}_PARTIAL_INDEX_${index}`);continue;}
    assert.ok(installed,`${label}_MISSING_INDEX_${index}`);
    if(columns!==null)assert.equal(installed,columns,`${label}_MISSING_INDEX_COLUMNS_${index}`);
  }
}

const EXPECT:ObjSet[]=[
  {columns:[['locales','pet_deposit_enabled'],['locales','pet_deposit_amount'],['turnos','pet_deposit_expires_at']],
    constraints:[['locales','chk_locales_pet_deposit_enabled'],['locales','chk_locales_pet_deposit_amount'],['locales','chk_locales_pet_deposit_required']],
    indexes:[['turnos','idx_turnos_pet_deposit_expiration','local_id,estado,pet_deposit_expires_at']]},
  {tables:['mp_oauth_accounts','mp_oauth_bindings','mp_oauth_events','mp_oauth_attempts'],
    triggers:['mp_oauth_events_no_update','mp_oauth_events_no_delete'],
    uniques:[['mp_oauth_accounts','application_id,environment,seller_id'],['mp_oauth_accounts','id,application_id,environment'],
      ['mp_oauth_bindings','id,local_id,account_id'],['mp_oauth_bindings','local_id,application_id,environment,active_marker']]},
  {columns:[['mp_oauth_attempts','callback_status'],['mp_oauth_attempts','pending_grant_ciphertext'],['mp_oauth_attempts','pending_seller_id'],
      ['mp_oauth_attempts','pending_scopes'],['mp_oauth_attempts','pending_expires_in'],['mp_oauth_attempts','confirmation_expires_at'],
      ['mp_oauth_attempts','confirmed_at']],
    indexes:[['mp_oauth_attempts','idx_mp_oauth_pending_confirmation',null]],
    constraints:[['mp_oauth_attempts','chk_mp_oauth_callback_status'],['mp_oauth_attempts','chk_mp_oauth_pending_grant'],['mp_oauth_attempts','chk_mp_oauth_confirmed_at']]},
  {constraints:[['mp_oauth_attempts','chk_mp_oauth_pending_payload_complete']]},
  {tables:['mp_oauth_exchange_gates'],columns:[['mp_oauth_attempts','exchange_fence'],['mp_oauth_attempts','exchange_deadline_at'],['mp_oauth_attempts','pending_token_expires_at']],
    constraints:[['mp_oauth_attempts','chk_mp_oauth_exchange_window'],['mp_oauth_attempts','chk_mp_oauth_token_deadline'],
      ['mp_oauth_exchange_gates','chk_mp_oauth_gate_environment'],['mp_oauth_exchange_gates','chk_mp_oauth_gate_owner']]},
  {tables:['mp_oauth_operations','mp_oauth_operation_events'],
    columns:[['mp_oauth_accounts','credential_state'],['mp_oauth_exchange_gates','operation_id']],
    constraints:[['mp_oauth_accounts','chk_mp_oauth_credential_state'],['mp_oauth_exchange_gates','chk_mp_oauth_gate_operation']],
    triggers:['mp_oauth_operation_events_no_update','mp_oauth_operation_events_no_delete']},
  {columns:[['mp_oauth_operations','impact_scope'],['mp_oauth_operations','affected_seller_id'],['mp_oauth_operations','association_status']],
    indexes:[['mp_oauth_operations','idx_mp_oauth_impact','application_id,environment,impact_scope,affected_seller_id']],
    constraints:[['mp_oauth_operations','chk_mp_oauth_impact_scope'],['mp_oauth_operations','chk_mp_oauth_association']]},
  {indexes:[['mp_oauth_operations','idx_mp_oauth_seller_order','application_id,environment,seller_id,fence']]},
  {tables:['pet_booking_operations'],
    constraints:[['pet_booking_operations','fk_pet_booking_local'],['pet_booking_operations','fk_pet_booking_turno'],
      ['pet_booking_operations','fk_pet_booking_binding'],['pet_booking_operations','fk_pet_booking_account'],
      ['pet_booking_operations','chk_pet_booking_ids'],['pet_booking_operations','chk_pet_booking_flags'],
      ['pet_booking_operations','chk_pet_booking_time'],['pet_booking_operations','chk_pet_booking_checkout'],
      ['pet_booking_operations','chk_pet_booking_payment'],['pet_booking_operations','chk_pet_booking_cancel'],
      ['pet_booking_operations','chk_pet_booking_policy'],['pet_booking_operations','chk_pet_booking_receiver'],
      ['pet_booking_operations','chk_pet_booking_payload'],['pet_booking_operations','chk_pet_booking_evidence'],
      ['pet_booking_operations','chk_pet_booking_money'],['pet_booking_operations','chk_pet_booking_review'],
      ['pet_booking_operations','chk_pet_booking_actor'],['pet_booking_operations','chk_pet_booking_claim']],
    uniques:[['pet_booking_operations','local_id,cliente_original_id,request_key'],['pet_booking_operations','turno_id'],
      ['pet_booking_operations','application_id,environment,external_reference'],['pet_booking_operations','application_id,environment,order_id']]},
  {columns:[['pet_booking_operations','credential_revision_used'],['mp_oauth_operations','principal_kind'],
      ['mp_oauth_operations','financial_operation_id'],['mp_oauth_operations','financial_purpose']],
    uniques:[['pet_booking_operations','id,local_id']],
    constraints:[['pet_booking_operations','chk_pet_booking_credential_revision'],['mp_oauth_operations','fk_mp_oauth_financial_origin'],
      ['mp_oauth_operations','chk_mp_oauth_principal']]},
  {tables:['pet_financial_attempt_events'],columns:[['pet_financial_attempt_events','creation_slot']],
    constraints:[['pet_financial_attempt_events','chk_pet_financial_attempt'],['pet_financial_attempt_events','chk_pet_financial_kind'],
      ['pet_financial_attempt_events','chk_pet_financial_phase'],['pet_financial_attempt_events','chk_pet_financial_revision'],
      ['pet_financial_attempt_events','chk_pet_financial_facts'],['pet_financial_attempt_events','fk_pet_financial_operation']],
    uniques:[['pet_financial_attempt_events','local_id,operation_id,creation_slot']],
    triggers:['pet_financial_events_no_update','pet_financial_events_no_delete']},
];
function migrate(){
  const applied:string[]=[];
  const run=(index:number)=>{
    phase=MIGRATIONS[index];
    assertSet(EXPECT[index],false,MIGRATIONS[index]);
    targetMysql(migrationSql(MIGRATIONS[index]));
    assertSet(EXPECT[index],true,MIGRATIONS[index]);
    applied.push(MIGRATIONS[index]);
  };

  run(0);
  assert.equal(targetOauthObjects(),0,'PRE_OAUTH_OBJECTS_PRESENT');
  run(1);run(2);run(3);run(4);

  phase='fixtures_before_20261125_006';
  targetMysql(`INSERT INTO mp_oauth_exchange_gates
    (application_id,environment,generation,phase,owner_local_id,owner_attempt_id,deadline_at,updated_at) VALUES
    ('1','test',0,'idle',NULL,NULL,NULL,UTC_TIMESTAMP(3)),
    ('2','test',1,'uncertain',1,1,UTC_TIMESTAMP(3)+INTERVAL 10 MINUTE,UTC_TIMESTAMP(3))`);
  run(5);
  assert.equal(constraintCount('mp_oauth_exchange_gates','chk_mp_oauth_gate_owner'),0,'OLD_GATE_OWNER_CHECK_REMAINS');
  assert.equal(targetNumber(`SELECT COUNT(*) FROM mp_oauth_operations WHERE application_id='2' AND environment='test'
    AND state='uncertain' AND fence=1 AND oauth_attempt_id=1 AND local_id=1`),1,'MIGRATION_006_IMPORT_MISSING');
  assert.equal(targetNumber(`SELECT COUNT(*) FROM mp_oauth_operations WHERE application_id='1'`),0,'MIGRATION_006_IMPORTED_IDLE');
  assert.equal(targetScalar(`SELECT phase FROM mp_oauth_exchange_gates WHERE application_id='2' AND environment='test'`),'uncertain','MIGRATION_006_GATE_PHASE');
  assert.equal(targetNumber(`SELECT COUNT(*) FROM mp_oauth_exchange_gates g JOIN mp_oauth_operations o ON o.id=g.operation_id
    WHERE g.application_id='2' AND g.environment='test'`),1,'MIGRATION_006_GATE_OPERATION');
  assert.equal(targetNumber(`SELECT COUNT(*) FROM mp_oauth_operation_events WHERE event_type='uncertain' AND reason_code='legacy_import'`),1,'MIGRATION_006_LEGACY_EVENT');

  phase='fixtures_before_20261125_007';
  targetMysql(`INSERT INTO mp_oauth_operations
    (id,application_id,environment,local_id,actor_user_id,kind,state,fence,account_id,binding_id,seller_id,
     base_revision,result_revision,prepared_at,deadline_at,verified_at,finished_at) VALUES
    ('11111111-1111-4111-8111-111111111111','3','test',1,1,'authorization_code','committed',1,1,1,'1',1,2,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
    ('22222222-2222-4222-8222-222222222222','4','test',1,1,'authorization_code','committed',1,NULL,NULL,NULL,NULL,NULL,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
    ('33333333-3333-4333-8333-333333333333','5','test',1,NULL,'refresh','prepared',1,1,1,'1',1,NULL,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),NULL,NULL)`);
  run(6);
  assert.equal(targetScalar(`SELECT CONCAT(impact_scope,'|',association_status) FROM mp_oauth_operations WHERE id='11111111-1111-4111-8111-111111111111'`),
    'none|complete','MIGRATION_007_COMPLETE_BACKFILL');
  assert.equal(targetScalar(`SELECT CONCAT(impact_scope,'|',association_status) FROM mp_oauth_operations WHERE id='22222222-2222-4222-8222-222222222222'`),
    'none|legacy_unresolved','MIGRATION_007_LEGACY_BACKFILL');
  assert.equal(targetScalar(`SELECT CONCAT(impact_scope,'|',affected_seller_id) FROM mp_oauth_operations WHERE id='33333333-3333-4333-8333-333333333333'`),
    'seller|1','MIGRATION_007_REFRESH_IMPACT');
  assert.equal(targetNumber(`SELECT COUNT(*) FROM mp_oauth_operation_events WHERE operation_id='22222222-2222-4222-8222-222222222222' AND reason_code='no_safe_backfill'`),
    1,'MIGRATION_007_LEGACY_EVENT');

  phase='fixtures_before_20261126_001';
  targetMysql(`INSERT INTO mp_oauth_operations
    (id,application_id,environment,local_id,actor_user_id,kind,state,fence,seller_id,
     impact_scope,affected_seller_id,association_status,prepared_at,deadline_at) VALUES
    ('44444444-4444-4444-8444-444444444444','6','test',1,NULL,'authorization_code','prepared',1,NULL,
     'seller','9','unresolved',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`);
  run(7);
  assert.equal(targetScalar(`SELECT seller_id FROM mp_oauth_operations WHERE id='44444444-4444-4444-8444-444444444444'`),'9','MIGRATION_008_SUBJECT_BACKFILL');
  assert.equal(targetScalar(`SELECT seller_id FROM mp_oauth_operations WHERE id='11111111-1111-4111-8111-111111111111'`),'1','MIGRATION_008_KNOWN_SUBJECT_CHANGED');
  assert.equal(targetScalar(`SELECT seller_id FROM mp_oauth_operations WHERE id='33333333-3333-4333-8333-333333333333'`),'1','MIGRATION_008_REFRESH_SUBJECT_CHANGED');

  run(8);
  assert.equal(uniqueCount('turnos','id,local_id'),1,'MISSING_PREREQ_TURNOS_TENANT');
  assert.equal(uniqueCount('mp_oauth_bindings','id,local_id,account_id'),1,'MISSING_PREREQ_BINDING_TENANT');
  assert.equal(uniqueCount('mp_oauth_accounts','id,application_id,environment'),1,'MISSING_PREREQ_ACCOUNT_SCOPE');
  assert.equal(rowCount('pet_booking_operations'),0,'MIGRATION_20261127_001_BACKFILLED_ROWS');

  run(9);run(10);
  assert.equal(rowCount('pet_financial_attempt_events'),0,'MIGRATION_20261129_001_BACKFILLED_ROWS');
  assert.match(targetScalar(`SELECT EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
    AND TABLE_NAME='pet_financial_attempt_events' AND COLUMN_NAME='creation_slot'`),/STORED GENERATED/,'MISSING_20261129_001_GENERATED_SLOT');
  return applied;
}

async function main(){
  assert.notEqual(process.env.NODE_ENV,'production','PRODUCTION_PROCESS_FORBIDDEN');
  assert.ok(['--inspect-source','--verify'].includes(process.argv.slice(2).join(' ')),'INVALID_ARGUMENTS');
  const source=await sourceCatalog();
  console.log(JSON.stringify({step:'source_preflight',sourceReadOnly:true,sourceVersion:source.version,
    sourceDdlHash:source.fingerprint,baselineTables:[...source.baseline.keys()],baselineTableCount:source.baseline.size,
    baselineTriggers:[...source.baselineTriggers.keys()],excludedTables:source.excludedTables,excludedTriggers:source.excludedTriggers,
    removedComponents:REMOVED,migrations:MIGRATIONS.map(name=>({name,sha256:hash(migrationSql(name))}))}));
  if(process.argv[2]==='--inspect-source')return;
  const target=createTarget();
  const baseline=createBaseline(source);
  console.log(JSON.stringify({step:'baseline_verified',targetVersion:target.version,...baseline,
    noTargetTables:true,noTargetDependencies:true,metadataMatchesSourceMinusTarget:true}));
  const applied=migrate();
  docker(['rm','-f',TGT]);
  console.log(JSON.stringify({step:'complete',sourceVersion:source.version,targetVersion:target.version,
    baselineTableCount:baseline.tables,migrations:applied,fixtures:['006_legacy_gate_import','007_complete_legacy_refresh_backfill','008_known_subject_backfill'],
    containerRemoved:true,financialGatesEnabled:false}));
}
if(require.main===module)void main().catch(error=>{
  if(process.env.VERIFY_DEBUG==='1')console.error(error);
  const message=error instanceof Error?error.message:'VERIFICATION_STOPPED';
  const code=/^[A-Z0-9_]+$/.test(message)?message:'VERIFICATION_STOPPED';
  try{const info=inspect(TGT);if(info?.State.Running)docker(['stop',TGT]);}catch{}
  console.error(JSON.stringify({step:'stopped',phase,code,detail:message.slice(0,500),target:TGT,
    preservedForInspection:true,noAutomaticRetry:true}));
  process.exitCode=1;
});
