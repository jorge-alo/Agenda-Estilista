import { createHash } from 'node:crypto';
import { BookingOperationError } from './bookingOperation';

type OfferScope = { localId: number; clienteId: number };
type EffectiveDeposit = { required: boolean; amount: string | null };

export function bookingOfferCapability(): { version: 1; required: boolean } {
  // Compatibility phase: exercise strict mode with a fixture, never via a deployment gate.
  return { version: 1, required: false };
}

export function bookingOfferVersion(scope: OfferScope, deposit: EffectiveDeposit): string {
  // Equality marker, not a credential or a promise of availability.
  return createHash('sha256').update(JSON.stringify([
    'pet-booking-offer-v1', scope.localId, scope.clienteId, 'ARS', deposit.required, deposit.amount,
  ])).digest('base64url');
}

export function assertBookingOffer(scope: OfferScope, deposit: EffectiveDeposit, expected: string | undefined, required: boolean): void {
  if (expected === undefined) {
    if (required) throw new BookingOperationError(400, 'PET_BOOKING_CLIENT_OUTDATED');
    return;
  }
  if (expected !== bookingOfferVersion(scope, deposit)) {
    throw new BookingOperationError(409, 'PET_BOOKING_OFFER_CHANGED');
  }
}
