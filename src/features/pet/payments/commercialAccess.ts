import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { PetCommercialAvailability } from '../shared/commercialAvailability';
import { oauthMetadataScope } from '../../mercadopago/oauth/oauth.metadata';

export interface CommercialSettingsAccess {
  availability: PetCommercialAvailability;
  metadataScope: ReturnType<typeof oauthMetadataScope>;
}

export async function readCommercialAccess(reader: Pick<PoolConnection, 'query'>, localId: number | undefined,
  availability: PetCommercialAvailability) {
  if (localId === undefined || !Number.isInteger(localId) || localId < 1 || localId > 2147483647) return false;
  const [rows] = await reader.query<(RowDataPacket & { id: number; business_type: string; activo: number })[]>(
    'SELECT id, business_type, activo FROM locales WHERE id = ?', [localId]);
  return rows.length === 1 && rows[0].id === localId && availability.allows(rows[0]);
}
