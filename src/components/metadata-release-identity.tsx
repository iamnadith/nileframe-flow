import {Alert,AlertDescription,AlertTitle} from './ui/alert';

export function ambiguousRelease(project:Record<string,unknown>|undefined){
  const cohort=project?.releaseCohort;
  return !!cohort&&typeof cohort==='object'&&!Array.isArray(cohort)&&'status' in cohort&&cohort.status==='ambiguous';
}

export function MetadataReleaseIdentity({projectData}:{projectData:Record<string,unknown>|undefined}){
  const cohort=projectData?.releaseCohort;
  if(!cohort||typeof cohort!=='object'||Array.isArray(cohort))return null;
  if(ambiguousRelease(projectData))return <Alert variant="destructive">
    <AlertTitle>Different releases use this reference code</AlertTitle>
    <AlertDescription>These sources do not identify one release. Flow has held their metadata for review and preserved the saved record. Confirm the product identity before applying fields or cast.</AlertDescription>
  </Alert>;
  const conflicts='conflicts' in cohort&&Array.isArray(cohort.conflicts)?cohort.conflicts:[];
  if(!conflicts.length)return null;
  return <Alert>
    <AlertTitle>Unrelated release evidence excluded</AlertTitle>
    <AlertDescription>{conflicts.length} source {conflicts.length===1?'record was':'records were'} kept outside this release. Their fields and cast are excluded from the metadata below.</AlertDescription>
  </Alert>;
}
