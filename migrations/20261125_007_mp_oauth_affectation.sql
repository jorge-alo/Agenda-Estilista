-- 3B REVIEW only. Upgrade 006 with OAuth workers stopped; do not rewrite prior migrations.
-- New impact metadata is deliberately NOT part of the existing ciphertext AAD.
ALTER TABLE mp_oauth_operations
  ADD COLUMN impact_scope VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'unknown',
  ADD COLUMN affected_seller_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN association_status VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'unresolved',
  ADD KEY idx_mp_oauth_impact (application_id,environment,impact_scope,affected_seller_id);

-- Completed commits and demonstrably unsent failures have no outstanding credential impact.
UPDATE mp_oauth_operations SET impact_scope='none'
WHERE state='committed' OR (state='failed_before_dispatch' AND dispatched_at IS NULL);

-- A refresh's subject is known before HTTP. A legacy authorization-code subject is NOT inferred.
UPDATE mp_oauth_operations SET impact_scope='seller',affected_seller_id=seller_id
WHERE kind='refresh' AND impact_scope<>'none';

-- Record only associations supported by existing evidence; never invent old authorization IDs.
UPDATE mp_oauth_operations SET association_status='complete'
WHERE state='committed' AND account_id IS NOT NULL AND account_id>0 AND binding_id IS NOT NULL AND binding_id>0
  AND seller_id IS NOT NULL AND seller_id REGEXP '^[1-9][0-9]{0,31}$'
  AND base_revision IS NOT NULL AND result_revision IS NOT NULL AND result_revision=base_revision+1;

UPDATE mp_oauth_operations SET association_status='legacy_unresolved'
WHERE state='committed' AND association_status='unresolved';

INSERT INTO mp_oauth_operation_events(operation_id,event_type,reason_code,fence,created_at)
SELECT id,'legacy_association_unknown','no_safe_backfill',fence,UTC_TIMESTAMP(3)
FROM mp_oauth_operations WHERE association_status='legacy_unresolved';

ALTER TABLE mp_oauth_operations
  ADD CONSTRAINT chk_mp_oauth_impact_scope CHECK (
    (impact_scope='seller' AND affected_seller_id IS NOT NULL AND affected_seller_id REGEXP '^[1-9][0-9]{0,31}$')
    OR (impact_scope IN ('none','unknown') AND affected_seller_id IS NULL)
  ),
  ADD CONSTRAINT chk_mp_oauth_association CHECK (
    association_status IN ('unresolved','complete','legacy_unresolved')
    AND (state<>'committed' OR association_status IN ('complete','legacy_unresolved'))
    AND (association_status<>'legacy_unresolved' OR state='committed')
    AND (association_status<>'complete' OR (state='committed'
      AND account_id IS NOT NULL AND account_id>0 AND binding_id IS NOT NULL AND binding_id>0
      AND seller_id IS NOT NULL AND seller_id REGEXP '^[1-9][0-9]{0,31}$'
      AND base_revision IS NOT NULL AND result_revision IS NOT NULL AND result_revision=base_revision+1))
  );
