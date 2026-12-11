import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertBookingOffer, bookingOfferCapability, bookingOfferVersion } from './bookingOffer';
import { BookingOperationError } from './bookingOperation';

const scope = { localId: 11, clienteId: 22 };
const free = { required: false, amount: null };
const paid = { required: true, amount: '100.00' };
const code = (status: number, expected: string) => (error: unknown) =>
  error instanceof BookingOperationError && error.status === status && error.code === expected;

test('2A offer marker binds obligation, effective amount and identity', () => {
  const expected = bookingOfferVersion(scope, paid);
  assert.doesNotThrow(() => assertBookingOffer({ ...scope }, { ...paid }, expected, true));
  for (const [identity, deposit] of [
    [scope, free], [scope, { ...paid, amount: '101.00' }],
    [{ ...scope, localId: 12 }, paid], [{ ...scope, clienteId: 23 }, paid],
  ] as const) {
    assert.throws(() => assertBookingOffer(identity, deposit, expected, false), code(409, 'PET_BOOKING_OFFER_CHANGED'));
  }
  assert.throws(() => assertBookingOffer(scope, paid, bookingOfferVersion(scope, free), false), code(409, 'PET_BOOKING_OFFER_CHANGED'));
});

test('2A offer accepts omitted marker during compatibility; strict contract also covers free offers', () => {
  assert.doesNotThrow(() => assertBookingOffer(scope, free, undefined, bookingOfferCapability().required));
  assert.throws(() => assertBookingOffer(scope, free, undefined, true), code(400, 'PET_BOOKING_CLIENT_OUTDATED'));
});
