-- Preserve existing registered media while explaining why follow-up work stopped.
UPDATE jobs j SET status='blocked',error='dashboard_authorization_required'
WHERE j.status IN ('queued','failed') AND (j.error IS NULL OR j.error='request_failed')
AND EXISTS(SELECT 1 FROM panels p JOIN connections c ON c.id=p.connection_id
  WHERE p.id=j.panel_id AND c.status='reauthorize');
