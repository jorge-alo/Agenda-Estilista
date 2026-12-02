import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { validId } from '../../mercadopago/oauth/oauth.types';

type Environment = Readonly<Record<string, string | undefined>>;
export interface PetRolloutLocal { id: number; slug: string; business_type: string }

/** Rollout identity only: never authorizes money or requires an existing OAuth binding. */
export function resolvePetRolloutLocalId(env: Environment = process.env): number | null {
  const value = env.PET_FINANCIAL_PILOT_LOCAL_ID;
  const id = Number(value);
  return validId(id) && String(id) === value ? id : null;
}

/** Call with a persisted local row. Public context may precheck, but writers recheck under local X. */
export function isPetRolloutLocal(local: PetRolloutLocal | null | undefined, env: Environment = process.env): boolean {
  const id = resolvePetRolloutLocalId(env);
  return id !== null && local?.id === id && local.slug === 'pelu2' && local.business_type === 'PET_GROOMING';
}

/** For entry points without an existing local read; other tenants do not incur this query. */
export async function readPetRolloutLocal(
  reader: Pick<PoolConnection, 'query'>, localId: number, env: Environment = process.env,
  lockLocal = false,
): Promise<PetRolloutLocal | null> {
  if (localId !== resolvePetRolloutLocalId(env)) return null;
  const [rows] = await reader.query<(RowDataPacket & PetRolloutLocal)[]>(
    `SELECT id, slug, business_type FROM locales WHERE id = ?${lockLocal ? ' FOR UPDATE' : ''}`, [localId]);
  return rows.length === 1 ? rows[0]! : null;
}
