/** Read-only forensic check. Uses inherited process.env only; it never loads dotenv or performs HTTP. */
import { createPool } from 'mysql2/promise';
import type { RowDataPacket } from 'mysql2/promise';
import type { OAuthOperation } from '../features/mercadopago/oauth/oauth.journal';
import { createOAuthJournal } from '../features/mercadopago/oauth/oauth.journal';
import { credentialCipherFromEnvironment } from '../features/mercadopago/oauth/credentialCipher';
import { validMpId } from '../features/mercadopago/oauth/oauth.types';
import { inspectRetainedScopes } from '../features/mercadopago/oauth/oauth.retained-inspection';

async function inspect(attemptId:number){
  const env=process.env;
  if(!validMpId(env.MP_DEPOSITS_CLIENT_ID)||env.MP_DEPOSITS_ENVIRONMENT!=='production'||env.MP_DEPOSITS_LOCAL_SANDBOX!=='true'
    ||!['development','test'].includes(env.NODE_ENV??'')||!['localhost','127.0.0.1','::1'].includes(env.DB_HOST??'')
    ||env.DB_PORT!=='3307'||env.DB_NAME!=='agenda_db'||!env.DB_USER||env.DB_PASSWORD===undefined)throw new Error('LOCAL_SCOPE');
  const cipher=credentialCipherFromEnvironment(env);
  const pool=createPool({host:env.DB_HOST,port:Number(env.DB_PORT),user:env.DB_USER,password:env.DB_PASSWORD,
    database:env.DB_NAME,connectionLimit:1,connectTimeout:5000,multipleStatements:false});
  const connection=await pool.getConnection();
  try{
    await connection.query('SET TRANSACTION READ ONLY');await connection.beginTransaction();
    const[attempts]=await connection.query<RowDataPacket[]>(`SELECT id,local_id,actor_user_id,application_id,environment
      FROM mp_oauth_attempts WHERE id=?`,[attemptId]);
    if(attempts.length!==1)throw new Error('ATTEMPT_NOT_FOUND');
    const attempt=attempts[0];
    const[operations]=await connection.query<OAuthOperation[]>(`SELECT o.*,
      DATE_FORMAT(o.token_expires_at,'%Y-%m-%d %H:%i:%s.%f') AS token_expires_at
      FROM mp_oauth_operations o WHERE o.oauth_attempt_id=? AND o.local_id=? AND o.actor_user_id=?
        AND o.application_id=? AND o.environment=? AND o.kind='authorization_code'`,
      [attemptId,attempt.local_id,attempt.actor_user_id,attempt.application_id,attempt.environment]);
    if(operations.length!==1||!operations[0].result_ciphertext)throw new Error('RESULT_NOT_RETAINED');
    const result=createOAuthJournal(cipher).readResult(operations[0]);
    return inspectRetainedScopes(result);
  }finally{try{await connection.rollback();}catch{/* read-only transaction */}connection.release();await pool.end();}
}
if(require.main===module){
  const raw=process.argv[2],attemptId=typeof raw==='string'&&/^[1-9][0-9]{0,9}$/.test(raw)?Number(raw):0;
  if(!Number.isSafeInteger(attemptId)||attemptId<1){console.error('Retained scope inspection unavailable.');process.exitCode=2;}
  else void inspect(attemptId).then(report=>console.log(JSON.stringify(report))).catch(()=>{
    console.error('Retained scope inspection unavailable.');process.exitCode=1;
  });
}
