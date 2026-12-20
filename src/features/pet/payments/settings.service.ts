import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { pool } from "../../../config/db";
import { PetDepositSettingsError, type PetDepositSettings, type PetDepositSettingsWrite } from "./settings.types";
import { readDepositIntegration } from './booking.policy';
import { isPetRolloutLocal } from '../shared/rolloutScope';
import type { CommercialPolicy } from './commercial.policy';
import type { CommercialSettingsAccess } from './commercialAccess';
import { readLocalOAuthMetadata } from '../../mercadopago/oauth/oauth.metadata';

interface LocalRow extends RowDataPacket {
  id: number;
  slug: string;
  business_type: string;
  activo: number;
  pet_deposit_enabled: number;
  pet_deposit_amount: string | null;
  legacy_configured: number;
}

async function presentation(connection:PoolConnection,localId:number,access:CommercialSettingsAccess) {
  const metadata = access.metadataScope && await readLocalOAuthMetadata(connection,localId,access.metadataScope);
  // Without an application context we can only confirm absence, never assert another app's binding.
  const noBinding = metadata ? !metadata.linked : (await connection.query<RowDataPacket[]>(
    'SELECT 1 FROM mp_oauth_bindings WHERE local_id=? AND disconnected_at IS NULL LIMIT 1',[localId]))[0].length===0;
  const readiness:NonNullable<PetDepositSettings['depositReadiness']> = noBinding ? 'not_linked'
    : !metadata || metadata.metadataAvailable ? 'integration_unavailable' : 'credential_unavailable';
  return {mpConfigured:metadata?.linked ?? false,serviceAvailable:false,
    readiness,
    credentialStatus:metadata?.credentialStatus ?? 'unknown_or_review',
    connection:noBinding ? 'not_linked' as const : !metadata ? 'unknown' as const
      : metadata.credentialStatus==='reconnect_required' || metadata.accountInReview ? 'reconnect_required' as const : 'linked' as const};
}

async function estado(connection:PoolConnection,localId:number,row:LocalRow,commercial?:CommercialPolicy,access?:CommercialSettingsAccess):Promise<PetDepositSettings> {
  const saved={pet_deposit_enabled:row.pet_deposit_enabled===1,pet_deposit_amount:row.pet_deposit_amount,currency:'ARS' as const};
  if(!access&&!commercial&&!isPetRolloutLocal(row))return {...saved,mpConfigured:row.legacy_configured===1};
  const integration=access?await presentation(connection,localId,access)
    :commercial?await commercial.integration(connection,localId):await readDepositIntegration(connection,localId);
  const serviceAvailable = saved.pet_deposit_enabled && saved.pet_deposit_amount !== null
    && /^(?:0|[1-9]\d{0,7})\.\d{2}$/.test(saved.pet_deposit_amount) && saved.pet_deposit_amount !== '0.00'
    && integration.serviceAvailable;
  const effectiveStatus = integration.connection === 'not_linked' ? 'not_linked'
    : integration.connection === 'reconnect_required' ? 'reconnect_required'
    : integration.connection === 'linked' && !saved.pet_deposit_enabled ? 'disabled'
    : serviceAvailable ? 'active' : 'temporarily_unavailable';
  return {
    ...saved,
    mpConfigured:integration.mpConfigured,
    depositReadiness:integration.readiness,
    commercial:{version:1,connection:integration.connection,credentialStatus:integration.credentialStatus,serviceAvailable,effectiveStatus},
  };
}

function localPet(rows: LocalRow[]): LocalRow {
  if (!rows.length) throw new PetDepositSettingsError(404, "PET_LOCAL_NOT_FOUND");
  if (rows[0].business_type !== "PET_GROOMING") {
    throw new PetDepositSettingsError(403, "PET_BUSINESS_REQUIRED");
  }
  return rows[0];
}

const selectLocal = `SELECT business_type, activo, pet_deposit_enabled, pet_deposit_amount,
                      id, slug, (mp_access_token IS NOT NULL AND LENGTH(TRIM(mp_access_token)) > 0) AS legacy_configured
                      FROM locales WHERE id = ?`;

function assertCommercialAccess(local: LocalRow, access?: CommercialSettingsAccess) {
  if (access && !access.availability.allows(local)) throw new PetDepositSettingsError(403, 'PET_COMMERCIAL_UNAVAILABLE');
}

export async function obtener(localId: number,commercial?:CommercialPolicy,access?:CommercialSettingsAccess): Promise<PetDepositSettings> {
  const connection=await pool.getConnection();
  try{
    await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');await connection.beginTransaction();
    const [rows]=await connection.query<LocalRow[]>(`${selectLocal} FOR SHARE`,[localId]);
    const local=localPet(rows);assertCommercialAccess(local,access);
    const result=await estado(connection,localId,local,commercial,access);await connection.commit();return result;
  }catch(error){try{await connection.rollback();}catch{/* HTTP controller sanitizes errors */}throw error;}
  finally{connection.release();}
}

export async function guardar(localId: number, payload: PetDepositSettingsWrite,commercial?:CommercialPolicy,access?:CommercialSettingsAccess): Promise<PetDepositSettings> {
  const connection = await pool.getConnection();
  try {
    await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await connection.beginTransaction();
    // Same local lock as OAuth binding admission/unlink; this write changes policy only.
    const [rows] = await connection.query<LocalRow[]>(`${selectLocal} FOR UPDATE`, [localId]);
    const local = localPet(rows);
    assertCommercialAccess(local,access);
    if (payload.pet_deposit_enabled && !(await estado(connection,localId,local,commercial,access)).mpConfigured) {
      throw new PetDepositSettingsError(409, "PET_DEPOSIT_MP_REQUIRED");
    }
    const amount = (access||commercial||isPetRolloutLocal(local)) && !payload.pet_deposit_enabled && payload.pet_deposit_amount === null
      ? local.pet_deposit_amount : payload.pet_deposit_amount;
    await connection.query(
      "UPDATE locales SET pet_deposit_enabled = ?, pet_deposit_amount = ? WHERE id = ?",
      [payload.pet_deposit_enabled ? 1 : 0, amount, localId],
    );
    const result=await estado(connection,localId,{...local,pet_deposit_enabled:payload.pet_deposit_enabled?1:0,pet_deposit_amount:amount},commercial,access);
    await connection.commit();
    return result;
  } catch (error: unknown) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}
