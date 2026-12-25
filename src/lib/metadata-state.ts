import type {Job} from './api';

type Status = Pick<Job,'lookup_status'|'metadata_status'>;

// The saved version and the latest fetch have separate lifetimes.
export function metadataState(job:Status){
  const lookup=job.lookup_status;
  if(lookup==='queued'||lookup==='running'||lookup==='review')return lookup;
  if(job.metadata_status==='conflict')return 'conflict';
  if(lookup==='lookup_failed'||lookup==='no_match')return lookup;
  return job.metadata_status??'pending';
}

export const metadataLabels:Record<string,string>={
  queued:'Fetch queued',running:'Fetching sources',review:'Needs review',pending:'Not fetched',
  approved:'Sync queued',synced:'Synced',partial:'Synced with gaps',conflict:'Panel edits preserved',
  lookup_failed:'Fetch failed',no_match:'No match',
};

export function metadataLabel(job:Status){
  const state=metadataState(job);
  const label=metadataLabels[state]??state.replaceAll('_',' ');
  if(['synced','partial'].includes(job.metadata_status??'')&&['lookup_failed','no_match','review'].includes(state))
    return label+' · previous version retained';
  return label;
}
