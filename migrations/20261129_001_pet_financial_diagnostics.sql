-- Additive only: no backfill or UPDATE of operations/payloads/keys/OAuth.
-- Reuses uq_pet_booking_id_local from 20261127_002: no ALTER of a central table.

CREATE TABLE pet_financial_attempt_events (
  attempt_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  phase VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  local_id INT NOT NULL,
  operation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  kind VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  credential_revision INT UNSIGNED NOT NULL,
  payload_hash BINARY(32) NULL,
  facts JSON NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  -- Do not generate from FK columns: MySQL disallows CASCADE on their generated-column dependencies.
  creation_slot TINYINT GENERATED ALWAYS AS (IF(kind='create' AND phase='started',1,NULL)) STORED,
  PRIMARY KEY (attempt_id,phase),
  UNIQUE KEY uq_pet_financial_create (local_id,operation_id,creation_slot),
  KEY idx_pet_financial_operation (local_id,operation_id,kind,created_at),
  CONSTRAINT fk_pet_financial_operation FOREIGN KEY (operation_id,local_id)
    REFERENCES pet_booking_operations(id,local_id) ON DELETE CASCADE,
  CONSTRAINT chk_pet_financial_attempt CHECK
    (attempt_id REGEXP '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  CONSTRAINT chk_pet_financial_kind CHECK (kind IN ('create','get','search','cancel')),
  CONSTRAINT chk_pet_financial_phase CHECK (phase IN ('started','headers','result','association','application')),
  CONSTRAINT chk_pet_financial_revision CHECK (credential_revision>0),
  CONSTRAINT chk_pet_financial_facts CHECK (JSON_TYPE(facts)='OBJECT' AND OCTET_LENGTH(CAST(facts AS CHAR))<=8192)
) ENGINE=InnoDB;

-- Single statements, no custom delimiter needed by migration runners.
CREATE TRIGGER pet_financial_events_no_update BEFORE UPDATE ON pet_financial_attempt_events
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='PET_FINANCIAL_DIAGNOSTICS_IMMUTABLE';
CREATE TRIGGER pet_financial_events_no_delete BEFORE DELETE ON pet_financial_attempt_events
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='PET_FINANCIAL_DIAGNOSTICS_IMMUTABLE';
