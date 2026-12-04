/** Complete JSON shape, strict value/path allowlist. Unknown/personal fields are redacted, never truncated. */
const REDACTED = '[REDACTED]';
const knownKeys = new Set(('id type processing_mode capture_mode currency total_amount external_reference expiration_time items title quantity unit_price '
  + 'config online success_url failure_url pending_url retries allowed payment_method max_installments not_allowed_types '
  + 'user_id integration_data application_id status status_detail checkout_url last_updated_date created_date live_mode '
  + 'total_paid_amount transactions payments refunds chargebacks amount paid_amount refunded_amount reference_id payment_id transaction_id '
  + 'payer email first_name last_name identification number phone address card token access_token refresh_token authorization '
  + 'errors error code message cause details field path description').split(' '));
const states = new Set(('created processed accredited approved rejected canceled cancelled expired refunded charged_back '
  + 'processing in_process pending failed partially_refunded refunded pending_waiting_payment created_pending '
  + 'rejected_by_issuer rejected_by_bank online manual automatic ARS PT15M ticket '
  + 'cc_rejected_bad_filled_card_number cc_rejected_bad_filled_date cc_rejected_bad_filled_other '
  + 'cc_rejected_bad_filled_security_code cc_rejected_blacklist cc_rejected_call_for_authorize '
  + 'cc_rejected_card_disabled cc_rejected_card_error cc_rejected_duplicated_payment cc_rejected_high_risk '
  + 'cc_rejected_insufficient_amount cc_rejected_invalid_installments cc_rejected_max_attempts '
  + 'cc_rejected_other_reason cc_rejected_time_out').split(' '));

export function sanitizeProbeJson(input: unknown): unknown {
  function walk(value: unknown, path: string[], depth: number): unknown {
    if (depth > 64) throw new Error('PROBE_EVIDENCE_DEPTH');
    if (Array.isArray(value)) return value.map(item => walk(item, [...path, '*'], depth + 1));
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, child], index) => [knownKeys.has(key) ? key : `[FIELD_${index}_REDACTED]`,
        walk(child, [...path, key], depth + 1)]));
    }
    const p = path.join('.');
    if (value === null) return null;
    if (['live_mode', 'config.online.retries.allowed'].includes(p) && typeof value === 'boolean') return value;
    if (['items.*.quantity', 'config.payment_method.max_installments'].includes(p)
      && typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 100) return value;
    if (typeof value !== 'string') return REDACTED;
    if (['type','processing_mode','capture_mode','currency','expiration_time','status','status_detail',
      'config.payment_method.not_allowed_types.*'].includes(p) && states.has(value)) return value;
    if (/^transactions\.(payments|refunds|chargebacks)\.\*\.(status|status_detail|currency)$/.test(p) && states.has(value)) return value;
    if (['total_amount', 'total_paid_amount','items.*.unit_price'].includes(p)
      || /^transactions\.(payments|refunds|chargebacks)\.\*\.(amount|paid_amount|refunded_amount)$/.test(p)) {
      return /^(0|[1-9][0-9]{0,7})(\.[0-9]{1,2})?$/.test(value) ? value : REDACTED;
    }
    if (p === 'id' && /^ORD(?:TST)?[0-9A-Z]{26}$/.test(value)) return value;
    if (['user_id','integration_data.application_id'].includes(p) && /^[1-9][0-9]{0,31}$/.test(value)) return value;
    if (p === 'external_reference' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)) return value;
    if (p === 'items.*.title' && value === 'Seña de reserva PET') return value;
    return REDACTED;
  }
  return walk(input, [], 0);
}
