-- Additive stage 2 only. No backfill, payment admission or changes to OAuth/legacy tables.
-- Parent keys must already exist; use the guarded local runner before any deployment.
CREATE TABLE pet_booking_operations (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  local_id INT NOT NULL,
  turno_id INT NOT NULL,
  cliente_original_id INT NOT NULL,
  request_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_payload_hash BINARY(32) NOT NULL,
  request_contract VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'pet-public-create-v1',
  deposit_required TINYINT NOT NULL DEFAULT 0,
  amount DECIMAL(10,2) NULL,
  currency CHAR(3) CHARACTER SET ascii COLLATE ascii_bin NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  expires_at DATETIME(3) NULL,
  application_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  environment VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NULL,
  account_id INT NULL,
  binding_id INT NULL,
  seller_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  external_reference VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  mp_idempotency_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  order_payload TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  order_payload_hash BINARY(32) NULL,
  create_admitted_at DATETIME(3) NULL,
  cancel_idempotency_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  order_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  checkout_url VARCHAR(4096) NULL,
  provider_status VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  provider_status_detail VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  provider_updated_at DATETIME(3) NULL,
  checkout_state VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'not_required',
  payment_state VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'none',
  cancellation_reason VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NULL,
  financial_evidence JSON NULL,
  accredited_amount DECIMAL(10,2) NOT NULL DEFAULT 0,
  refunded_amount DECIMAL(10,2) NOT NULL DEFAULT 0,
  verified_at DATETIME(3) NULL,
  paid_at DATETIME(3) NULL,
  requires_review TINYINT NOT NULL DEFAULT 0,
  review_reason VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NULL,
  review_opened_at DATETIME(3) NULL,
  review_acknowledged_at DATETIME(3) NULL,
  review_actor_user_id INT NULL,
  review_resolved_at DATETIME(3) NULL,
  next_reconcile_at DATETIME(3) NULL,
  reconcile_generation BIGINT UNSIGNED NOT NULL DEFAULT 0,
  claim_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  claim_action VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NULL,
  claim_expires_at DATETIME(3) NULL,
  last_attempt_at DATETIME(3) NULL,
  last_error_code VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  version BIGINT UNSIGNED NOT NULL DEFAULT 1,
  PRIMARY KEY (id),
  UNIQUE KEY uq_pet_booking_request (local_id, cliente_original_id, request_key),
  UNIQUE KEY uq_pet_booking_turno (turno_id),
  UNIQUE KEY uq_pet_booking_reference (application_id, environment, external_reference),
  UNIQUE KEY uq_pet_booking_order (application_id, environment, order_id),
  KEY idx_pet_booking_due (next_reconcile_at, id),
  KEY idx_pet_booking_local (local_id, id),
  KEY idx_pet_booking_review (local_id, requires_review, review_opened_at, id),
  CONSTRAINT fk_pet_booking_local FOREIGN KEY (local_id) REFERENCES locales(id) ON DELETE RESTRICT,
  CONSTRAINT fk_pet_booking_turno FOREIGN KEY (turno_id, local_id) REFERENCES turnos(id, local_id) ON DELETE RESTRICT,
  CONSTRAINT fk_pet_booking_binding FOREIGN KEY (binding_id, local_id, account_id)
    REFERENCES mp_oauth_bindings(id, local_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT fk_pet_booking_account FOREIGN KEY (account_id, application_id, environment)
    REFERENCES mp_oauth_accounts(id, application_id, environment) ON DELETE RESTRICT,
  CONSTRAINT chk_pet_booking_ids CHECK (
    id REGEXP '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    AND request_key REGEXP '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    AND cliente_original_id > 0 AND request_contract = 'pet-public-create-v1'),
  CONSTRAINT chk_pet_booking_flags CHECK (deposit_required IN (0,1) AND requires_review IN (0,1) AND version > 0),
  CONSTRAINT chk_pet_booking_time CHECK (updated_at >= created_at),
  CONSTRAINT chk_pet_booking_checkout CHECK (checkout_state IN ('not_required','prepared','dispatched','ready','rejected','uncertain')),
  CONSTRAINT chk_pet_booking_payment CHECK (payment_state IN ('none','pending','processing','paid','closed_unpaid','refunded','disputed')),
  CONSTRAINT chk_pet_booking_cancel CHECK (cancellation_reason IS NULL OR cancellation_reason IN ('expired','admin','provider')),
  CONSTRAINT chk_pet_booking_policy CHECK (
    (deposit_required = 0 AND amount IS NULL AND currency IS NULL AND expires_at IS NULL
      AND application_id IS NULL AND environment IS NULL AND account_id IS NULL AND binding_id IS NULL
      AND seller_id IS NULL AND external_reference IS NULL AND mp_idempotency_key IS NULL
      AND order_payload IS NULL AND order_payload_hash IS NULL AND order_id IS NULL AND checkout_url IS NULL
      AND create_admitted_at IS NULL AND cancel_idempotency_key IS NULL
      AND checkout_state = 'not_required' AND payment_state = 'none' AND accredited_amount = 0 AND refunded_amount = 0
      AND financial_evidence IS NULL AND next_reconcile_at IS NULL AND claim_id IS NULL AND requires_review = 0)
    OR (deposit_required = 1 AND amount IS NOT NULL AND amount > 0 AND currency IS NOT NULL AND currency = 'ARS'
      AND expires_at IS NOT NULL AND expires_at = TIMESTAMPADD(SECOND,900,created_at)
      AND application_id IS NOT NULL AND environment IS NOT NULL AND account_id IS NOT NULL AND binding_id IS NOT NULL
      AND seller_id IS NOT NULL AND external_reference IS NOT NULL AND mp_idempotency_key IS NOT NULL
      AND order_payload IS NOT NULL AND order_payload_hash IS NOT NULL AND checkout_state <> 'not_required')),
  CONSTRAINT chk_pet_booking_receiver CHECK (
    deposit_required = 0 OR (environment IN ('test','production')
      AND application_id REGEXP '^[1-9][0-9]{0,31}$' AND seller_id REGEXP '^[1-9][0-9]{0,31}$')),
  CONSTRAINT chk_pet_booking_payload CHECK (order_payload IS NULL OR JSON_VALID(order_payload)),
  CONSTRAINT chk_pet_booking_evidence CHECK (financial_evidence IS NULL OR JSON_TYPE(financial_evidence) = 'OBJECT'),
  CONSTRAINT chk_pet_booking_money CHECK (accredited_amount >= 0 AND refunded_amount >= 0 AND refunded_amount <= accredited_amount),
  CONSTRAINT chk_pet_booking_review CHECK (
    (requires_review = 0 AND review_reason IS NULL) OR (requires_review = 1 AND review_opened_at IS NOT NULL
      AND review_reason IS NOT NULL AND review_reason IN ('PAYMENT_LATE','PAYMENT_WITHOUT_ACTIVE_RESERVATION',
        'FINANCIAL_MISMATCH','REMOTE_UNCERTAIN','CREDENTIAL_UNAVAILABLE','DISPUTED','PARTIAL_REFUND','UNKNOWN_PROVIDER_STATE'))),
  CONSTRAINT chk_pet_booking_actor CHECK (review_actor_user_id IS NULL OR review_actor_user_id > 0),
  CONSTRAINT chk_pet_booking_claim CHECK (
    (claim_id IS NULL AND claim_action IS NULL AND claim_expires_at IS NULL)
    OR (claim_id IS NOT NULL AND claim_action IS NOT NULL AND claim_expires_at IS NOT NULL
      AND claim_action IN ('create','get','search','cancel')))
) ENGINE=InnoDB;
