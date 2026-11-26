-- Stage 2 review: additive durable fencing BEFORE remote exchange (seller initially unknown).
-- Requires 002-004 complete and no live OAuth attempts; do not rerun or edit prior migrations.
-- No FK to a local/attempt: deletion of a local must NEVER silently release an uncertain exchange.
CREATE TABLE mp_oauth_exchange_gates (
  application_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  environment VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  generation INT UNSIGNED NOT NULL DEFAULT 0,
  phase VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'idle',
  owner_local_id INT NULL,
  owner_attempt_id INT NULL,
  deadline_at DATETIME(3) NULL,
  updated_at DATETIME(3) NOT NULL,
  PRIMARY KEY (application_id, environment),
  CONSTRAINT chk_mp_oauth_gate_environment CHECK (environment IN ('test', 'production')),
  CONSTRAINT chk_mp_oauth_gate_owner CHECK (
    (phase = 'idle' AND owner_local_id IS NULL AND owner_attempt_id IS NULL AND deadline_at IS NULL)
    OR (phase IN ('exchanging', 'awaiting_confirmation', 'uncertain') AND generation > 0
      AND owner_local_id IS NOT NULL AND owner_local_id > 0
      AND owner_attempt_id IS NOT NULL AND owner_attempt_id > 0 AND deadline_at IS NOT NULL)
  )
) ENGINE=InnoDB;

ALTER TABLE mp_oauth_attempts
  ADD COLUMN exchange_fence INT UNSIGNED NULL,
  ADD COLUMN exchange_deadline_at DATETIME(3) NULL,
  ADD COLUMN pending_token_expires_at DATETIME(3) NULL,
  ADD CONSTRAINT chk_mp_oauth_exchange_window CHECK (
    callback_status NOT IN ('exchanging', 'awaiting_confirmation')
    OR (exchange_fence IS NOT NULL AND exchange_fence > 0 AND consumed_at IS NOT NULL
      AND exchange_deadline_at IS NOT NULL AND exchange_deadline_at > consumed_at)
  ),
  ADD CONSTRAINT chk_mp_oauth_token_deadline CHECK (
    (callback_status = 'awaiting_confirmation' AND pending_token_expires_at IS NOT NULL
      AND pending_token_expires_at > consumed_at AND confirmation_expires_at <= pending_token_expires_at)
    OR (callback_status <> 'awaiting_confirmation' AND pending_token_expires_at IS NULL)
  );
