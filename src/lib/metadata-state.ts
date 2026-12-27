import type {Job} from './api';
import {normalizeReferenceCode,sourceReferenceCode} from './reference-code';

type Status = Pick<Job,'lookup_status'|'metadata_status'> & Partial<Pick<Job,'source_url'|'reference_code'|'metadata_title'>>;
export function conflictingRoute(job:Status){
  const route=job.source_url&&sourceReferenceCode(job.source_url);
  return route&&job.reference_code&&route!==normalizeReferenceCode(job.reference_code)?route:null;
}

// The saved version and the latest fetch have separate lifetimes.
export function metadataState(job:Status){
  if(conflictingRoute(job))return 'code_conflict';
  const lookup=job.lookup_status;
  if(lookup==='queued'||lookup==='running'||lookup==='review')return lookup;
  if(job.metadata_status==='conflict')return 'conflict';
  if(lookup==='lookup_failed'||lookup==='no_match')return lookup;
  return job.metadata_status??'pending';
}

export const metadataLabels:Record<string,string>={
  code_conflict:'Check Release',mapping_required:'Choose metadata mapping',
  queued:'Fetch queued',running:'Fetching sources',review:'Needs review',pending:'Not fetched',
  approved:'Sync queued',synced:'Synced',partial:'Synced with gaps',conflict:'Panel edits preserved',
  lookup_failed:'Fetch failed',no_match:'No match',
};

export function metadataLabel(job:Status){
  const state=metadataState(job);
  if(state==='code_conflict')return 'Source shows '+conflictingRoute(job);
  if((state==='partial'||state==='synced')&&job.metadata_title===null)return 'Title missing';
  const label=metadataLabels[state]??state.replaceAll('_',' ');
  if(['synced','partial'].includes(job.metadata_status??'')&&['lookup_failed','no_match','review'].includes(state))
    return label+' · previous version retained';
  return label;
}
