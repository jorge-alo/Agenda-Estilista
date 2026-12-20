import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPetCommercialAvailability } from './commercialAvailability';

const pelu2 = { id: 8, business_type: 'PET_GROOMING', activo: 1 };
const newPet = { ...pelu2, id: 99 };

test('PET activos tienen disponibilidad por defecto sin selector, importe ni vínculo', () => {
  for (const raw of [undefined, '']) {
    const policy = createPetCommercialAvailability(raw);
    assert.equal(policy.allows(pelu2), true);
    assert.equal(policy.allows(newPet), true);
    assert.equal(policy.allows(null), false);
    assert.equal(policy.allows({ ...newPet, activo: 0 }), false);
    assert.equal(policy.allows({ ...newPet, business_type: 'BEAUTY' }), false);
  }
});

test('excluir o reincorporar un local no afecta a otro local ni requiere cambiar la fila', () => {
  const snapshot = { ...newPet };
  const withExclusion = createPetCommercialAvailability(' 99, 101 ');
  assert.equal(withExclusion.allows(newPet), false);
  assert.equal(withExclusion.allows(pelu2), true);
  assert.equal(createPetCommercialAvailability('101').allows(newPet), true);
  assert.deepEqual(newPet, snapshot);
});

test('una entrada inválida cierra también la disponibilidad de un PET no listado', () => {
  for (const raw of [' ', '99,', ',99', '99,,101', '99,abc', '99,0', '99,-1', '99,008', '99,8.0', '99,1e2', '99,2147483648']) {
    assert.equal(createPetCommercialAvailability(raw).allows(pelu2), false, raw);
  }
});
