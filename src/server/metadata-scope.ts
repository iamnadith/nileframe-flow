// Capability negotiation is compatibility fencing, never authorization.
// Only these literals can enter SQL; unknown advertised values grant nothing.
export const metadataScopeHeader='X-Flow-Metadata-Scopes';
export function metadataScopes(header:string|undefined):string[]{
  const advertised=new Set((header??'').split(',').map(value=>value.trim()));
  return ['jav321','saved-text','avdanyu','release-cohort'].filter(value=>advertised.has(value));
}
export function metadataClaimableSql(header:string|undefined,alias='t'){
  const scopes=metadataScopes(header).map(value=>"'"+value+"'").join(',');
  return `(${alias}.provider_scope IS NULL AND (${alias}.status='queued' OR ${alias}.status='running' AND ${alias}.lease_until<?)${scopes?` OR ${alias}.provider_scope IN (${scopes}) AND (${alias}.status='scoped_queued' OR ${alias}.status='scoped_running' AND ${alias}.lease_until<?)`:''})`;
}
export function metadataClaimableTimes(header:string|undefined,time:number){return metadataScopes(header).length?[time,time]:[time];}
export function metadataPublicStatusSql(column:string){return `CASE ${column} WHEN 'scoped_queued' THEN 'queued' WHEN 'scoped_running' THEN 'running' WHEN 'scoped_approved' THEN 'approved' WHEN 'scoped_review' THEN 'review' WHEN 'scoped_no_match' THEN 'no_match' WHEN 'scoped_lookup_failed' THEN 'lookup_failed' ELSE ${column} END`;}
export function metadataRunningSql(header:string|undefined,alias='t'){
  const scopes=metadataScopes(header).map(value=>"'"+value+"'").join(',');
  return `(${alias}.provider_scope IS NULL AND ${alias}.status='running'${scopes?` OR ${alias}.provider_scope IN (${scopes}) AND ${alias}.status='scoped_running'`:''})`;
}
