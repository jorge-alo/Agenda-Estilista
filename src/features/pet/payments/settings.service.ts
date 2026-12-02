import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { pool } from "../../../config/db";
import { PetDepositSettingsError, type PetDepositSettings, type PetDepositSettingsWrite } from "./settings.types";
import { readDepositIntegration } from './booking.policy';
import { isPetRolloutLocal } from '../shared/rolloutScope';

interface LocalRow extends RowDataPacket {
  id: number;
  slug: string;
  business_type: string;
  pet_deposit_enabled: number;
  pet_deposit_amount: string | null;
  legacy_configured: number;
}

async function estado(connection:PoolConnection,localId:number,row:LocalRow):Promise<PetDepositSettings> {
  const saved={pet_deposit_enabled:row.pet_deposit_enabled===1,pet_deposit_amount:row.pet_deposit_amount,currency:'ARS' as const};
  if(!isPetRolloutLocal(row))return {...saved,mpConfigured:row.legacy_configured===1};
  // Missing central scope is an operational/configuration blocker, not a request to fall back
  // to another application/environment or a manually stored token. Never claim money readiness here.
  const integration=await readDepositIntegration(connection,localId);
  return {
    ...saved,
    mpConfigured:integration.mpConfigured,
    depositReadiness:integration.readiness,
  };
}

function localPet(rows: LocalRow[]): LocalRow {
  if (!rows.length) throw new PetDepositSettingsError(404, "PET_LOCAL_NOT_FOUND");
  if (rows[0].business_type !== "PET_GROOMING") {
    throw new PetDepositSettingsError(403, "PET_BUSINESS_REQUIRED");
  }
  return rows[0];
}

const selectLocal = `SELECT business_type, pet_deposit_enabled, pet_deposit_amount,
                      id, slug, (mp_access_token IS NOT NULL AND LENGTH(TRIM(mp_access_token)) > 0) AS legacy_configured
                      FROM locales WHERE id = ?`;

export async function obtener(localId: number): Promise<PetDepositSettings> {
  const connection=await pool.getConnection();
  try{
    await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');await connection.beginTransaction();
    const [rows]=await connection.query<LocalRow[]>(`${selectLocal} FOR SHARE`,[localId]);
    const result=await estado(connection,localId,localPet(rows));await connection.commit();return result;
  }catch(error){try{await connection.rollback();}catch{/* HTTP controller sanitizes errors */}throw error;}
  finally{connection.release();}
}

export async function guardar(localId: number, payload: PetDepositSettingsWrite): Promise<PetDepositSettings> {
  const connection = await pool.getConnection();
  try {
    await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await connection.beginTransaction();
    // Same local lock as OAuth binding admission/unlink; this write changes policy only.
    const [rows] = await connection.query<LocalRow[]>(`${selectLocal} FOR UPDATE`, [localId]);
    const local = localPet(rows);
    const current=await estado(connection,localId,local);
    if (payload.pet_deposit_enabled && !current.mpConfigured) {
      throw new PetDepositSettingsError(409, "PET_DEPOSIT_MP_REQUIRED");
    }
    await connection.query(
      "UPDATE locales SET pet_deposit_enabled = ?, pet_deposit_amount = ? WHERE id = ?",
      [payload.pet_deposit_enabled ? 1 : 0, payload.pet_deposit_amount, localId],
    );
    const result:PetDepositSettings={...current,...payload};
    await connection.commit();
    return result;
  } catch (error: unknown) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}
