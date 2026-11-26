-- Short token-exchange mutex + seller-scoped impact, after 007. OAuth workers must be stopped.
-- No new tables/counters. Preserve generation, operation AAD, envelopes and account revisions.
ALTER TABLE mp_oauth_operations
  ADD KEY idx_mp_oauth_seller_order (application_id,environment,seller_id,fence);

-- Preserve known subject evidence after impact is resolved. seller_id is NOT part of operation AAD.
-- Never infer a subject for an unknown/legacy operation and never decrypt/backfill token payloads.
UPDATE mp_oauth_operations SET seller_id=affected_seller_id
WHERE kind='authorization_code' AND seller_id IS NULL AND impact_scope='seller';
