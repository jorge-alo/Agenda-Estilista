-- ARCHIVED INCIDENT ARTIFACT — NOT AN EXECUTABLE MIGRATION.
-- MP OAuth 1A draft; it was partially applied only in local Docker and is retained as evidence.
-- Use server/migrations/20261125_002_mp_oauth_complete.sql for fresh installs.
-- The historical SQL below is retained verbatim after this archive header. DO NOT EXECUTE.
CREATE TABLE mp_oauth_accounts (
  id INT NOT NULL AUTO_INCREMENT,
  application_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  environment VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  seller_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  credentials_ciphertext TEXT CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  scopes VARCHAR(2048) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  credential_revision INT UNSIGNED NOT NULL,
  credential_updated_at DATETIME(3) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_mp_oauth_seller (application_id, environment, seller_id),
  UNIQUE KEY uq_mp_oauth_account_scope (id, application_id, environment),
  CONSTRAINT chk_mp_oauth_account_environment CHECK (environment IN ('test', 'production')),
  CONSTRAINT chk_mp_oauth_account_ids CHECK (application_id REGEXP '^[1-9][0-9]{0,31}$' AND seller_id REGEXP '^[1-9][0-9]{0,31}$'),
  CONSTRAINT chk_mp_oauth_account_revision CHECK (credential_revision > 0),
  CONSTRAINT chk_mp_oauth_account_time CHECK (credential_updated_at >= created_at AND expires_at > credential_updated_at)
) ENGINE=InnoDB;

CREATE TABLE mp_oauth_bindings (
  id INT NOT NULL AUTO_INCREMENT,
  local_id INT NOT NULL,
  account_id INT NOT NULL,
  application_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  environment VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  connected_by INT NOT NULL,
  connected_at DATETIME(3) NOT NULL,
  disconnected_at DATETIME(3) NULL,
  active_local_id INT GENERATED ALWAYS AS (CASE WHEN disconnected_at IS NULL THEN local_id ELSE NULL END) STORED,
  PRIMARY KEY (id),
  UNIQUE KEY uq_mp_oauth_active_binding (active_local_id, application_id, environment),
  UNIQUE KEY uq_mp_oauth_binding_tenant_account (id, local_id, account_id),
  KEY idx_mp_oauth_binding_history (local_id, application_id, environment, id),
  CONSTRAINT fk_mp_oauth_binding_local FOREIGN KEY (local_id) REFERENCES locales(id) ON DELETE CASCADE,
  CONSTRAINT fk_mp_oauth_binding_account FOREIGN KEY (account_id, application_id, environment)
    REFERENCES mp_oauth_accounts(id, application_id, environment),
  CONSTRAINT chk_mp_oauth_binding_actor CHECK (connected_by > 0),
  CONSTRAINT chk_mp_oauth_binding_time CHECK (disconnected_at IS NULL OR disconnected_at >= connected_at)
) ENGINE=InnoDB;

CREATE TABLE mp_oauth_events (
  id INT NOT NULL AUTO_INCREMENT,
  local_id INT NOT NULL,
  binding_id INT NOT NULL,
  account_id INT NOT NULL,
  actor_user_id INT NOT NULL,
  event_type VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  credential_revision INT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  KEY idx_mp_oauth_events_tenant (local_id, binding_id, id),
  CONSTRAINT fk_mp_oauth_event_binding FOREIGN KEY (binding_id, local_id, account_id)
    REFERENCES mp_oauth_bindings(id, local_id, account_id) ON DELETE CASCADE,
  CONSTRAINT chk_mp_oauth_event_type CHECK (event_type IN ('connected', 'reconnected', 'disconnected', 'key_rotated')),
  CONSTRAINT chk_mp_oauth_event_actor CHECK (actor_user_id > 0 AND credential_revision > 0)
) ENGINE=InnoDB;

CREATE TABLE mp_oauth_attempts (
  id INT NOT NULL AUTO_INCREMENT,
  local_id INT NOT NULL,
  actor_user_id INT NOT NULL,
  application_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  environment VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  state_hash BINARY(32) NOT NULL,
  verifier_ciphertext TEXT CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  redirect_uri VARCHAR(2048) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at DATETIME(3) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  consumed_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_mp_oauth_state (state_hash),
  KEY idx_mp_oauth_attempt_actor (local_id, actor_user_id, application_id, environment),
  CONSTRAINT fk_mp_oauth_attempt_local FOREIGN KEY (local_id) REFERENCES locales(id) ON DELETE CASCADE,
  CONSTRAINT chk_mp_oauth_attempt_environment CHECK (environment IN ('test', 'production')),
  CONSTRAINT chk_mp_oauth_attempt_actor CHECK (actor_user_id > 0 AND application_id REGEXP '^[1-9][0-9]{0,31}$'),
  CONSTRAINT chk_mp_oauth_attempt_time CHECK (expires_at > created_at AND (consumed_at IS NULL OR (consumed_at >= created_at AND consumed_at < expires_at)))
) ENGINE=InnoDB;

-- Append-only history; InnoDB FK cascades on local hard deletion do not run these triggers.
CREATE TRIGGER mp_oauth_events_no_update BEFORE UPDATE ON mp_oauth_events
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'MP_OAUTH_HISTORY_IMMUTABLE';

CREATE TRIGGER mp_oauth_events_no_delete BEFORE DELETE ON mp_oauth_events
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'MP_OAUTH_HISTORY_IMMUTABLE';
