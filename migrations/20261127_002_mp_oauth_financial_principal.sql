-- Additive stage 4. No reset, re-encryption or backfill of existing OAuth operations/results.
ALTER TABLE pet_booking_operations
  ADD UNIQUE KEY uq_pet_booking_id_local (id,local_id),
  ADD COLUMN credential_revision_used INT UNSIGNED NULL,
  ADD CONSTRAINT chk_pet_booking_credential_revision CHECK
    (credential_revision_used IS NULL OR (deposit_required=1 AND credential_revision_used>0));

ALTER TABLE mp_oauth_operations
  ADD COLUMN principal_kind VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'admin',
  ADD COLUMN financial_operation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN financial_purpose VARCHAR(14) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD CONSTRAINT fk_mp_oauth_financial_origin FOREIGN KEY (financial_operation_id,local_id)
    REFERENCES pet_booking_operations(id,local_id) ON DELETE RESTRICT,
  ADD CONSTRAINT chk_mp_oauth_principal CHECK (
    (principal_kind='admin' AND financial_operation_id IS NULL AND financial_purpose IS NULL)
    OR (principal_kind='pet_financial_operation' AND actor_user_id IS NULL AND kind='refresh'
      AND financial_operation_id IS NOT NULL AND financial_purpose IS NOT NULL
      AND financial_purpose IN ('creation','reconciliation')));
