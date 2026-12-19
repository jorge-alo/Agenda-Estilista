import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { impactForAccount } from './oauth.store';
import { validId, validMpId, type MpEnvironment } from './oauth.types';

export interface OAuthMetadataScope { applicationId:string; environment:MpEnvironment }
export interface OAuthMetadataReceiver extends OAuthMetadataScope { accountId:number; bindingId:number; sellerId:string }
export function oauthMetadataScope(env:Readonly<Record<string,string|undefined>>):OAuthMetadataScope|null{
  const applicationId=env.MP_DEPOSITS_CLIENT_ID,environment=env.MP_DEPOSITS_ENVIRONMENT;
  return validMpId(applicationId)&&(environment==='test'||environment==='production')?{applicationId,environment}:null;
}
/** Advisory local metadata only. No secret column, decryption, refresh, gate or network call. */
export async function readLocalOAuthMetadata(connection:Pick<PoolConnection,'query'>,localId:number,scope:OAuthMetadataScope){
  const [rows]=await connection.query<RowDataPacket[]>(`SELECT a.id AS account_id,b.id AS binding_id,a.seller_id,a.credential_state,a.scopes,
    (a.expires_at>UTC_TIMESTAMP(3)) AS unexpired,
    EXISTS(SELECT 1 FROM mp_oauth_operations o WHERE ${impactForAccount}) AS affected
    FROM mp_oauth_bindings b JOIN mp_oauth_accounts a
      ON a.id=b.account_id AND a.application_id=b.application_id AND a.environment=b.environment
    WHERE b.local_id=? AND b.application_id=? AND b.environment=? AND b.disconnected_at IS NULL`,
    [localId,scope.applicationId,scope.environment]);
  const row=rows[0];
  const receiver:OAuthMetadataReceiver|null=rows.length===1&&validId(row.account_id)&&validId(row.binding_id)&&validMpId(row.seller_id)
    ?{...scope,accountId:row.account_id,bindingId:row.binding_id,sellerId:row.seller_id}:null;
  const credentialStatus: 'usable'|'expired_refresh_candidate'|'reconnect_required'|'unknown_or_review' =
    !receiver || row.affected !== 0 ? 'unknown_or_review'
    : row.credential_state === 'reconnect_required' ? 'reconnect_required'
    : row.credential_state !== 'ready' || typeof row.scopes !== 'string'
      || !['read','write','offline_access'].every(value=>row.scopes.split(' ').includes(value)) ? 'unknown_or_review'
    : row.unexpired === 1 ? 'usable' : row.unexpired === 0 ? 'expired_refresh_candidate' : 'unknown_or_review';
  return {receiver,linked:rows.length===1,credentialStatus,metadataAvailable:credentialStatus==='usable',
    accountInReview:Boolean(receiver && row.affected===0 && row.credential_state==='review_required')};
}
