export const commercialPayloadInput = {
  operationId: 'a88a7ca6-bc57-41aa-b41d-167a7e33c13c', amount: '100.00', slug: 'pelu2', frontendOrigin: 'https://fixture.test',
};

// Snapshot of the original serialized contract, independent of the production builders.
export function legacyCommercialPayload(input = commercialPayloadInput): string {
  const back = `${input.frontendOrigin}/${input.slug}?pet_operation=${input.operationId}`;
  return `{
  "type": "online",
  "processing_mode": "manual",
  "capture_mode": "automatic",
  "currency": "ARS",
  "total_amount": "${input.amount}",
  "external_reference": "${input.operationId}",
  "expiration_time": "PT15M",
  "items": [
    {
      "title": "Seña de reserva PET",
      "quantity": 1,
      "unit_price": "${input.amount}"
    }
  ],
  "config": {
    "online": {
      "success_url": "${back}",
      "failure_url": "${back}",
      "pending_url": "${back}",
      "retries": {
        "allowed": false
      }
    },
    "payment_method": {
      "max_installments": 1,
      "not_allowed_types": [
        "ticket",
        "atm",
        "bank_transfer",
        "digital_currency",
        "voucher",
        "consumer_credits"
      ]
    }
  }
}`;
}
