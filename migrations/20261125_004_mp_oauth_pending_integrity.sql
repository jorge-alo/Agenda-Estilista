-- Stage 2 defense-in-depth: make the complete pending OAuth grant mandatory when awaiting confirmation.
-- Apply only after 003; never edit/re-run prior migration files.
ALTER TABLE mp_oauth_attempts
  ADD CONSTRAINT chk_mp_oauth_pending_payload_complete
  CHECK (
    callback_status <> 'awaiting_confirmation'
    OR (
      pending_grant_ciphertext IS NOT NULL
      AND pending_seller_id IS NOT NULL
      AND pending_seller_id REGEXP '^[1-9][0-9]{0,31}$'
      AND pending_scopes IS NOT NULL
      AND pending_scopes <> ''
      AND LOCATE(' offline_access ', CONCAT(' ', pending_scopes, ' ')) > 0
      AND pending_expires_in IS NOT NULL
      AND pending_expires_in BETWEEN 1 AND 31622400
      AND consumed_at IS NOT NULL
      AND confirmation_expires_at IS NOT NULL
      AND confirmation_expires_at > consumed_at
    )
  );
