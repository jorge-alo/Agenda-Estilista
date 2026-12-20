type Local = { id: number; business_type: string; activo: number };
const validId = (id: number) => Number.isInteger(id) && id > 0 && id <= 2147483647;

/** Only for commercial access. Does not confer financial or OAuth authority. */
export function createPetCommercialAvailability(raw: string | undefined) {
  const entries = raw === undefined || raw === '' ? [] : raw.split(',').map(id => id.trim());
  const valid = entries.every(id => /^[1-9]\d{0,9}$/.test(id) && validId(Number(id)));
  const excluded = new Set(entries.map(Number));

  return {
    allows(local: Local | null | undefined): boolean {
      return valid && !!local && validId(local.id) && local.business_type === 'PET_GROOMING'
        && local.activo === 1 && !excluded.has(local.id);
    },
  };
}

export type PetCommercialAvailability = ReturnType<typeof createPetCommercialAvailability>;
