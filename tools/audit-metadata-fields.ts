import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {nonContentTagReason,tagKey} from '../src/lib/metadata-tags';

// Local read-only snapshots only. Never connects to a service or edits media.
const paths=process.argv.slice(2);
assert.equal(paths.length,4,'Pass Flow, primary catalog, extra catalog and Panel snapshot paths.');
const [flow,primary,extra,panel]=await Promise.all(paths.map(async path=>JSON.parse(await readFile(path,'utf8'))));
const fields=['referenceCode','title','semanticDescription','caption','performers','tags','studio','label','series','director','releaseDate','durationMinutes'];
const direct:Record<string,string>={referenceCode:'reference_code',semanticDescription:'semantic_description',title:'title',caption:'caption',performers:'performers',tags:'tags',studio:'studio'};
type Row=Record<string,unknown>;
const object=(value:unknown):Row=>value&&typeof value==='object'&&!Array.isArray(value)?value as Row:{};
const present=(value:unknown)=>Array.isArray(value)?value.length>0:typeof value==='string'?value.trim().length>0:typeof value==='number'&&Number.isFinite(value);
const english=(value:unknown)=>typeof value==='number'||(Array.isArray(value)?value.length>0&&value.every(english):typeof value==='string'&&/\p{Script=Latin}/u.test(value)&&![...value].some(c=>/\p{Letter}/u.test(c)&&!/\p{Script=Latin}/u.test(c)));
const canonical=(value:unknown):string=>Array.isArray(value)?JSON.stringify(value.map(canonical).sort()):typeof value==='string'?value.normalize('NFKC').replace(/\s+/g,' ').trim():JSON.stringify(value);
const pick=(metadata:Row,field:string)=>object(metadata.patch)[field]??object(metadata.projectData)[field];
const reports=[];
for(const job of flow){
  const bound=panel.records.filter((row:Row)=>row.asset_id===job.asset_id&&row.upload_id===job.upload_id&&row.media_id===job.media_id);
  assert.equal(bound.length,1,'Missing/ambiguous exact Panel binding for '+job.reference_code);
  const saved=object(typeof job.metadata==='string'?JSON.parse(job.metadata):job.metadata),registered=bound[0];
  const sourceRecords=[...primary.records,...extra.records].filter(row=>row.referenceCode.toUpperCase()===job.reference_code.toUpperCase());
  assert.equal(sourceRecords.length,2,'Both source passes required for '+job.reference_code);
  const candidates=sourceRecords.flatMap(row=>row.providers.filter((p:{status:string;candidate:Row})=>p.status==='matched').map((p:{candidate:Row})=>p.candidate));
  const results=fields.map(field=>{
    const savedValue=pick(saved,field),panelValue=direct[field]?registered[direct[field]]:object(registered.project_data)[field];
    const evidence=candidates.flatMap(candidate=>{
      const value=pick(candidate,field),original=object(object(candidate.projectData).original)[field];
      return [value,original].filter(present).map(value=>({provider:candidate.provider,english:['referenceCode','releaseDate','durationMinutes'].includes(field)||english(value)}));
    });
    const flowEnglish=['referenceCode','releaseDate','durationMinutes'].includes(field)||english(savedValue);
    const status=present(savedValue)?!flowEnglish?'non_english_saved':!present(panelValue)?'not_on_panel':(field==='referenceCode'?String(savedValue).toUpperCase()===String(panelValue).toUpperCase():canonical(savedValue)===canonical(panelValue))?'stored':'panel_differs':evidence.some(value=>value.english)?'available_not_saved':evidence.length?'english_missing':'not_found';
    return {field,status,flowEnglish,flowPresent:present(savedValue),panelPresent:present(panelValue),checkedSources:[...new Set(evidence.map(value=>value.provider))]};
  });
  const tags=object(saved.patch).tags,keys=Array.isArray(tags)?tags.filter((v):v is string=>typeof v==='string').map(tagKey):[];
  reports.push({referenceCode:job.reference_code,exactBinding:true,fields:results,titleEqualsDescription:present(object(saved.patch).title)&&present(object(saved.patch).semanticDescription)&&canonical(object(saved.patch).title)===canonical(object(saved.patch).semanticDescription),duplicateExactTags:keys.length-new Set(keys).size,technicalOrRetailTags:Array.isArray(tags)?tags.filter(tag=>nonContentTagReason(tag)).length:0});
}
console.log(JSON.stringify({records:reports.length,fieldChecks:reports.length*fields.length,legend:{non_english_saved:'A saved field still contains non-Latin text',stored:'Values agree, not a claim of semantic correctness',panel_differs:'May be a preserved manual edit; investigate',not_on_panel:'Saved in Flow but absent on Panel',available_not_saved:'A checked source has an English value',english_missing:'Checked source evidence exists in another language',not_found:'Not found in the checked source results; not proof that it does not exist'},reports},null,2));
