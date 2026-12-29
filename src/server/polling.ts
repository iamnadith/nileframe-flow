// Older clients still receive the original flat list. A revision is only
// meaningful inside the requesting tab and never substitutes for authorization.
export function pollRevision(value?:string){
  return value!==undefined&&/^(?:[a-f0-9]{64})?$/.test(value)?value:undefined;
}
export function pollRows(results:Record<string,unknown>[],revision?:string){
  if(revision===undefined)return {jobs:results};
  const row=results[0];
  return {revision:row.revision,jobs:row.payload};
}
