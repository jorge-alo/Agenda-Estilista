import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { impactForAccount } from './oauth.store';
import { validMpId, type MpEnvironment } from './oauth.types';

export interface OAuthMetadataScope { applicationId:string; environment:MpEnvironment }
export function oauthMetadataScope(env:Readonly<Record<string,string|undefined>>):OAuthMetadataScope|null{
  const applicationId=env.MP_DEPOSITS_CLIENT_ID,environment=env.MP_DEPOSITS_ENVIRONMENT;
  return validMpId(applicationId)&&(environment==='test'||environment==='production')?{applicationId,environment}:null;
}
/** Advisory local metadata only. No secret column, decryption, refresh, gate or network call. */
export async function readLocalOAuthMetadata(connection:PoolConnection,localId:number,scope:OAuthMetadataScope){
  const [rows]=await connection.query<RowDataPacket[]>(`SELECT a.credential_state,a.scopes,
    (a.expires_at>UTC_TIMESTAMP(3)) AS unexpired,
    EXISTS(SELECT 1 FROM mp_oauth_operations o WHERE ${impactForAccount}) AS affected
    FROM mp_oauth_bindings b JOIN mp_oauth_accounts a
      ON a.id=b.account_id AND a.application_id=b.application_id AND a.environment=b.environment
    WHERE b.local_id=? AND b.application_id=? AND b.environment=? AND b.disconnected_at IS NULL`,
    [localId,scope.applicationId,scope.environment]);
  const row=rows[0];
  return {linked:rows.length===1,metadataAvailable:rows.length===1&&row.credential_state==='ready'
    &&row.unexpired===1&&row.affected===0&&typeof row.scopes==='string'
    &&['read','write','offline_access'].every(value=>row.scopes.split(' ').includes(value))};
}
