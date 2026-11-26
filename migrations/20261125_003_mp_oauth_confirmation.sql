-- OAuth stage 2: durable one-time callback exchange and same-admin confirmation.
-- Apply only to the fully installed 1A schema; DDL is non-transactional and not rerunnable.
ALTER TABLE mp_oauth_attempts
  ADD COLUMN callback_status VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'pending',
  ADD COLUMN pending_grant_ciphertext TEXT CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN pending_seller_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN pending_scopes VARCHAR(2048) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN pending_expires_in INT UNSIGNED NULL,
  ADD COLUMN confirmation_expires_at DATETIME(3) NULL,
  ADD COLUMN confirmed_at DATETIME(3) NULL,
  ADD KEY idx_mp_oauth_pending_confirmation
    (local_id, actor_user_id, application_id, environment, callback_status, confirmation_expires_at, id),
  ADD CONSTRAINT chk_mp_oauth_callback_status
    CHECK (callback_status IN ('pending', 'exchanging', 'awaiting_confirmation', 'confirmed', 'denied', 'failed')),
  ADD CONSTRAINT chk_mp_oauth_pending_grant
    CHECK (
      (callback_status = 'awaiting_confirmation'
        AND pending_grant_ciphertext IS NOT NULL AND pending_seller_id IS NOT NULL
        AND pending_scopes IS NOT NULL AND pending_expires_in BETWEEN 1 AND 31622400
        AND confirmation_expires_at IS NOT NULL AND confirmed_at IS NULL)
      OR
      (callback_status <> 'awaiting_confirmation'
        AND pending_grant_ciphertext IS NULL AND pending_seller_id IS NULL
        AND pending_scopes IS NULL AND pending_expires_in IS NULL
        AND confirmation_expires_at IS NULL)
    ),
  ADD CONSTRAINT chk_mp_oauth_confirmed_at
    CHECK ((callback_status = 'confirmed' AND confirmed_at IS NOT NULL)
      OR (callback_status <> 'confirmed' AND confirmed_at IS NULL));
