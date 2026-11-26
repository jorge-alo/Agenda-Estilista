-- OAuth 3B. Additive upgrade after 002-005, with OAuth workers stopped during application.
-- No live attempts/prepared exchanges allowed by runner. Preserve legacy uncertain fences.
CREATE TABLE mp_oauth_operations (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  application_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  environment VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  local_id INT NOT NULL,
  actor_user_id INT NULL,
  kind VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  state VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  fence INT UNSIGNED NOT NULL,
  account_id INT NULL,
  binding_id INT NULL,
  oauth_attempt_id INT NULL,
  base_revision INT UNSIGNED NULL,
  result_revision INT UNSIGNED NULL,
  seller_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  result_ciphertext TEXT CHARACTER SET ascii COLLATE ascii_bin NULL,
  prepared_at DATETIME(3) NOT NULL,
  dispatched_at DATETIME(3) NULL,
  deadline_at DATETIME(3) NOT NULL,
  result_received_at DATETIME(3) NULL,
  token_expires_at DATETIME(3) NULL,
  verified_at DATETIME(3) NULL,
  finished_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_mp_oauth_operation_fence (application_id,environment,fence),
  KEY idx_mp_oauth_operation_account (account_id,state),
  KEY idx_mp_oauth_operation_tenant (local_id,actor_user_id,application_id,environment,id),
  CONSTRAINT chk_mp_oauth_operation_identity CHECK (
    application_id REGEXP '^[1-9][0-9]{0,31}$' AND environment IN ('test','production')
    AND local_id>0 AND (actor_user_id IS NULL OR actor_user_id>0) AND fence>0
  ),
  CONSTRAINT chk_mp_oauth_operation_kind CHECK (
    kind IN ('authorization_code','refresh') AND
    (kind<>'refresh' OR (account_id IS NOT NULL AND account_id>0 AND binding_id IS NOT NULL AND binding_id>0
      AND seller_id IS NOT NULL AND base_revision IS NOT NULL AND base_revision>0))
  ),
  CONSTRAINT chk_mp_oauth_operation_state CHECK (state IN
    ('prepared','dispatched','result_retained','committed','failed_before_dispatch','closed_unconfirmed','uncertain')),
  CONSTRAINT chk_mp_oauth_operation_result CHECK (
    (state<>'result_retained' OR (result_ciphertext IS NOT NULL AND dispatched_at IS NOT NULL
      AND result_received_at IS NOT NULL AND token_expires_at IS NOT NULL))
    AND (state NOT IN ('committed','failed_before_dispatch','closed_unconfirmed') OR result_ciphertext IS NULL)
  )
) ENGINE=InnoDB;

CREATE TABLE mp_oauth_operation_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  operation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_user_id INT NULL,
  event_type VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  reason_code VARCHAR(48) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  fence INT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  KEY idx_mp_oauth_operation_event (operation_id,id),
  CONSTRAINT fk_mp_oauth_operation_event FOREIGN KEY(operation_id) REFERENCES mp_oauth_operations(id) ON DELETE CASCADE,
  CONSTRAINT chk_mp_oauth_operation_event CHECK (fence>0 AND (actor_user_id IS NULL OR actor_user_id>0))
) ENGINE=InnoDB;

ALTER TABLE mp_oauth_accounts
  ADD COLUMN credential_state VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'ready',
  ADD CONSTRAINT chk_mp_oauth_credential_state CHECK (credential_state IN ('ready','refreshing','reconnect_required','review_required'));

ALTER TABLE mp_oauth_exchange_gates ADD COLUMN operation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL;

-- Snapshot legacy unresolved authorization operations without clearing/resetting any generation.
INSERT INTO mp_oauth_operations
  (id,application_id,environment,local_id,actor_user_id,kind,state,fence,oauth_attempt_id,prepared_at,deadline_at)
SELECT UUID(),application_id,environment,owner_local_id,NULL,'authorization_code','uncertain',generation,
  owner_attempt_id,updated_at,deadline_at FROM mp_oauth_exchange_gates WHERE phase<>'idle';

UPDATE mp_oauth_exchange_gates g JOIN mp_oauth_operations o
  ON o.application_id=g.application_id AND o.environment=g.environment AND o.fence=g.generation
SET g.operation_id=o.id,g.phase='uncertain' WHERE g.phase<>'idle';

INSERT INTO mp_oauth_operation_events(operation_id,event_type,reason_code,fence,created_at)
SELECT id,'uncertain','legacy_import',fence,UTC_TIMESTAMP(3) FROM mp_oauth_operations;

ALTER TABLE mp_oauth_exchange_gates DROP CHECK chk_mp_oauth_gate_owner,
  ADD CONSTRAINT chk_mp_oauth_gate_operation CHECK (
    (phase='idle' AND operation_id IS NULL AND owner_local_id IS NULL AND owner_attempt_id IS NULL AND deadline_at IS NULL)
    OR (phase IN ('prepared','exchanging','awaiting_confirmation','uncertain') AND generation>0
      AND operation_id IS NOT NULL AND owner_local_id IS NOT NULL AND owner_local_id>0
      AND (owner_attempt_id IS NULL OR owner_attempt_id>0) AND deadline_at IS NOT NULL)
  );

CREATE TRIGGER mp_oauth_operation_events_no_update BEFORE UPDATE ON mp_oauth_operation_events
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='MP_OAUTH_OPERATION_HISTORY_IMMUTABLE';

CREATE TRIGGER mp_oauth_operation_events_no_delete BEFORE DELETE ON mp_oauth_operation_events
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='MP_OAUTH_OPERATION_HISTORY_IMMUTABLE';
