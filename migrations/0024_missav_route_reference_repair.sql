-- Repair only the demonstrated dmNN routing-prefix bug, not arbitrary IDs.
-- Never touch edited metadata, active metadata claims, transfer leases or bytes.
CREATE TEMP TABLE flow_route_repairs ON COMMIT DROP AS
SELECT id,reference_code,upper(parts[2]) AS corrected,source_url
FROM (
  SELECT j.*,regexp_match(source_url,'^https://(?:www\.)?(?:missav\.(?:ai|ws|live)|missav123\.com)/dm([0-9]+)/(?:(?:en|ja|zh|cn|tw)/)?([a-zA-Z]{2,12}-[0-9]{2,8})/?(?:\?[^#]*)?$') AS parts
  FROM jobs j WHERE metadata_version=0 AND coalesce(metadata::jsonb->'patch','{}'::jsonb)='{}'::jsonb
  AND NOT EXISTS(SELECT 1 FROM metadata_tasks t WHERE t.job_id=j.id AND (t.status='queued' OR t.status='running' AND t.lease_until>extract(epoch FROM now())))
) candidates
WHERE parts IS NOT NULL AND upper(reference_code)='DM-'||parts[1];

SELECT t.id FROM metadata_tasks t JOIN flow_route_repairs r ON r.id=t.job_id FOR UPDATE OF t;

UPDATE jobs j SET reference_code=r.corrected,metadata_version=metadata_version+1,
metadata=jsonb_build_object('requestId',gen_random_uuid()::text,'referenceOnly',true,'projectData',jsonb_build_object('sourceReference',jsonb_build_object('referenceCode',r.corrected,'sourceUrl',r.source_url,'evidence',jsonb_build_array('source-route.missav'),'repair','dm-routing-prefix')))::text,
metadata_receipt=NULL,metadata_status='pending',updated_at=extract(epoch FROM now())::bigint
 ,status=CASE WHEN j.status='completed' AND j.media_id IS NOT NULL THEN 'queued' ELSE j.status END
 ,attempts=CASE WHEN j.status='completed' AND j.media_id IS NOT NULL THEN 0 ELSE j.attempts END
 ,available_at=CASE WHEN j.status='completed' AND j.media_id IS NOT NULL THEN extract(epoch FROM now())::bigint ELSE j.available_at END
FROM flow_route_repairs r WHERE j.id=r.id AND j.metadata_version=0 AND j.reference_code=r.reference_code
AND coalesce(j.metadata::jsonb->'patch','{}'::jsonb)='{}'::jsonb
AND NOT EXISTS(SELECT 1 FROM metadata_tasks t WHERE t.job_id=j.id AND (t.status='queued' OR t.status='running' AND t.lease_until>extract(epoch FROM now())));

UPDATE metadata_tasks t SET status='not_requested',error=NULL,claim_hash=NULL,account_id=NULL,lease_until=NULL,next_retry_at=0,require_review=0
FROM jobs j JOIN flow_route_repairs r ON r.id=j.id
WHERE t.job_id=j.id AND j.reference_code=r.corrected AND j.metadata::jsonb->'projectData'->'sourceReference'->>'repair'='dm-routing-prefix';

UPDATE metadata_candidates c SET status='rejected'
FROM jobs j JOIN flow_route_repairs r ON r.id=j.id
WHERE c.job_id=j.id AND j.reference_code=r.corrected AND j.metadata::jsonb->'projectData'->'sourceReference'->>'repair'='dm-routing-prefix';
