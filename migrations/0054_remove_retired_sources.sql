-- Retain historical records and registered media; stop retired integrations.
UPDATE watchers SET enabled=0,scan_token=NULL,scan_account=NULL,scan_until=NULL,scan_run_id=NULL
  WHERE provider IN ('Hanime1','Huangguo');
UPDATE source_pages SET status='failed',error='This source has been removed.',claim_hash=NULL,lease_until=NULL
  WHERE provider IN ('Hanime1','Huangguo') AND status IN ('queued','running');
UPDATE watcher_configuration_targets SET active=0 WHERE watcher_id IN (
  SELECT id FROM watchers WHERE provider IN ('Hanime1','Huangguo'));
WITH cleaned AS (
  SELECT id,settings||jsonb_build_object(
    'sites',coalesce((SELECT jsonb_agg(site ORDER BY position) FROM jsonb_array_elements(settings->'sites') WITH ORDINALITY AS entries(site,position)
      WHERE site#>>'{}' NOT IN ('Hanime1','Huangguo')),'[]'::jsonb),
    'metadataMappingIdsBySite',coalesce(settings->'metadataMappingIdsBySite','{}'::jsonb)-'Hanime1'-'Huangguo',
    'sourceTargets',coalesce(settings->'sourceTargets','{}'::jsonb)-'Hanime1'-'Huangguo') AS settings
  FROM transfer_configurations WHERE settings->'sites' ?| ARRAY['Hanime1','Huangguo']
    OR settings->'metadataMappingIdsBySite' ?| ARRAY['Hanime1','Huangguo'] OR settings->'sourceTargets' ?| ARRAY['Hanime1','Huangguo'])
UPDATE transfer_configurations target SET settings=CASE WHEN jsonb_array_length(cleaned.settings->'sites')=0
  THEN jsonb_set(cleaned.settings,'{siteMode}','"ask"'::jsonb) ELSE cleaned.settings END,
  revision=target.revision+1,updated_at=extract(epoch FROM now())::bigint FROM cleaned WHERE target.id=cleaned.id;
WITH cleaned AS (
  SELECT id,coalesce((SELECT jsonb_agg(site ORDER BY position)
    FROM jsonb_array_elements(settings->'sites') WITH ORDINALITY AS entries(site,position)
    WHERE site->>'provider' NOT IN ('Hanime1','Huangguo')),'[]'::jsonb) AS sites
  FROM watcher_configurations WHERE EXISTS(SELECT 1 FROM jsonb_array_elements(settings->'sites') site
    WHERE site->>'provider' IN ('Hanime1','Huangguo')))
UPDATE watcher_configurations target SET settings=jsonb_set(target.settings,'{sites}',cleaned.sites),
  enabled=CASE WHEN jsonb_array_length(cleaned.sites)=0 THEN 0 ELSE target.enabled END,
  revision=target.revision+1,updated_at=extract(epoch FROM now())::bigint FROM cleaned WHERE target.id=cleaned.id;
UPDATE jobs SET status=CASE WHEN status='running' THEN 'pause_requested' ELSE 'paused' END,
  error='This source has been removed.'
  WHERE source_url ~ '^https://(www[.])?(hanime1[.]me|huangguoai[.]com)/'
    AND media_id IS NULL AND status IN ('queued','running');
