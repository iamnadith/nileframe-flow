import {z} from 'zod';
import {nativeJavSource,sourceMetadataProvider,verifiedSourceMetadata} from './metadata-source';
import {normalizeReferenceCode} from '../lib/reference-code';
import {customGroupAssignmentsInput} from './panel-groups';
import {nonContentTagReason} from '../lib/metadata-tags';
import {preserveManualPerformerNames} from './metadata-performer-name';

const list=z.array(z.string().trim().min(1).max(80)).max(24);
const performers=z.array(z.string().trim().min(1).max(80)).max(128);
export const editorialPatch=z.object({title:z.string().trim().min(1).max(255).optional(),release:z.string().trim().max(255).optional(),referenceCode:z.string().trim().max(255).optional(),caption:z.string().max(1000).optional(),semanticDescription:z.string().max(1000).optional(),tags:list.optional(),categories:list.optional(),studio:z.string().max(255).optional(),performers:performers.optional(),contentType:list.optional(),hidden:z.boolean().optional(),excludeFromFeeds:z.boolean().optional(),customGroups:customGroupAssignmentsInput.optional()}).strict();
export const metadataProvenance=z.record(z.string().max(100),z.object({provider:z.string().max(100),referenceCode:z.string().max(255),sourceUrl:z.string().url().max(2048).optional(),fetchedAt:z.string().datetime()}));
export const metadataCandidate=z.object({provider:z.string().min(1).max(100),referenceCode:z.string().max(255),patch:editorialPatch,provenance:metadataProvenance,projectData:z.record(z.string().max(100),z.unknown()).default({})}).refine(value=>!!value.referenceCode.trim()||sourceMetadataProvider(value.provider),{message:'Catalogue metadata requires a release code.'});
export type MetadataCandidate=z.infer<typeof metadataCandidate>;
const normalized=normalizeReferenceCode;
function sourceBackedNativeCast(value:MetadataCandidate,referenceCode:string,providers:Record<string,string[]>){
  const names=value.patch.performers,cast=value.projectData.cast;
  if(!names?.some(name=>/\p{Letter}/u.test(name)&&!/[\p{Script=Latin}]/u.test(name)))return true;
  if(!Array.isArray(cast)||cast.length!==names.length||cast.length>1024)return false;
  const castNames:string[]=[];
  for(const item of cast){
    if(!item||typeof item!=='object'||Array.isArray(item))return false;
    const person=item as Record<string,unknown>;
    if(typeof person.name!=='string'||!Array.isArray(person.sources)||!person.sources.length)return false;
    castNames.push(person.name);
    const variants=Array.isArray(person.nameVariants)?person.nameVariants.filter((row):row is Record<string,unknown>=>!!row&&typeof row==='object'&&!Array.isArray(row)):[];
    const originals=[...(Array.isArray(person.originalNames)?person.originalNames:[]),...(Array.isArray(person.aliases)?person.aliases:[])];
    if(!variants.some(row=>row.value===person.name)&&!originals.includes(person.name))return false;
    const backed=person.sources.some(source=>{
      if(!source||typeof source!=='object'||Array.isArray(source))return false;
      const proof=source as Record<string,unknown>,hosts=providers[String(proof.provider)];
      if(!hosts||normalized(String(proof.referenceCode??''))!==normalized(referenceCode)||typeof proof.sourceUrl!=='string')return false;
      const fetched=Date.parse(String(proof.fetchedAt??''));
      if(!Number.isFinite(fetched)||fetched>Date.now())return false;
      try{const url=new URL(proof.sourceUrl);return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&hosts.includes(url.hostname);}catch{return false;}
    });
    if(!backed)return false;
  }
  const key=(name:string)=>name.normalize('NFKC').trim().replace(/\s+/g,' ').toLocaleLowerCase();
  const expected=names.map(key).sort(),actual=castNames.map(key).sort();
  return expected.length===actual.length&&expected.every((name,index)=>name===actual[index]);
}
function distributorProof(provider:string,code:string,url:URL){
  if(url.search||url.hash)return false;
  if(provider==='fc2'){
    const id=/^FC2-PPV-(\d{5,10})$/.exec(code)?.[1];
    return !!id&&url.pathname==='/article/'+id+'/';
  }
  const match=(provider==='10musume'?/^MUSUME-(\d{6})-(\d{2})$/:/^PACOPACOMAMA-(\d{6})-(\d{3})$/).exec(code);
  return !!match&&url.pathname==='/dyn/phpauto/movie_details/movie_id/'+match[1]+'_'+match[2]+'.json';
}
// Keep the raw candidate intact. An empty unproven list is absence of
// evidence, not a request to erase an existing Panel field.
export function automaticFields(value:MetadataCandidate):MetadataCandidate{
  if(value.patch.tags?.length!==0||value.provenance.tags)return value;
  const patch={...value.patch};delete patch.tags;
  return {...value,patch};
}
export function verifiedCandidate(value:z.infer<typeof metadataCandidate>,referenceCode:string,sourceUrl?:string){
  if(sourceMetadataProvider(value.provider))return value.referenceCode===referenceCode&&verifiedSourceMetadata(value,sourceUrl);
  const provider=value.provider.trim().toLowerCase();
  const providers:Record<string,string[]>={avdanyu:['avdanyuwiki.com','www.avdanyuwiki.com'],jav321:['jav321.com','www.jav321.com','jp.jav321.com'],avchecker:['av-checker.com','www.av-checker.com'],javdatabase:['javdatabase.com','www.javdatabase.com'],javmost:['javmost.ws','www.javmost.ws','javmost.com','www.javmost.com'],javguru:['jav.guru','www.jav.guru'],javbus:['javbus.com','www.javbus.com'],javdb:['javdb.com','www.javdb.com'],r18dev:['r18.dev','www.r18.dev'],javlibrary:['javlibrary.com','www.javlibrary.com'],libredmm:['libredmm.com','www.libredmm.com'],javtrailers:['javtrailers.com','www.javtrailers.com']};
  const distributors:Record<string,string[]>={fc2:['adult.contents.fc2.com'],'10musume':['www.10musume.com'],pacopacomama:['www.pacopacomama.com']};
  Object.assign(providers,distributors);
  if(sourceUrl&&provider==='multi-source'){
    for(const proof of Object.values(value.provenance)){
      const name=proof.provider.trim().toLowerCase();
      if(!name.startsWith('source-'))continue;
      if(!nativeJavSource(sourceUrl,name,proof.sourceUrl))return false;
      providers[name]=[new URL(sourceUrl).hostname];
    }
  }
  const presentation=value.projectData.presentation as {language?:string;formatVersion?:number;untranslatedFields?:unknown}|undefined;
  if(presentation?.language!=='en'||![2,3,4,5,6,7].includes(presentation.formatVersion??0))return false;
  if(Number(presentation.formatVersion)>=6){
    const englishPatch={...value.patch};delete englishPatch.performers;
    if([...JSON.stringify(englishPatch)].some(character=>/\p{Letter}/u.test(character)&&!/\p{Script=Latin}/u.test(character)))return false;
    if(!sourceBackedNativeCast(value,referenceCode,providers))return false;
  }
  // Proper names retain their verified native spelling when no authoritative
  // Romanized alias exists. Narrative and taxonomy fields still use English.
  const english={...value.patch};delete english.performers;delete english.studio;
  if(Array.isArray(presentation.untranslatedFields)&&presentation.untranslatedFields.includes('title'))delete english.title;
  if(/[\u3040-\u30fa\u30fc-\u30ff\u3400-\u9fff\uac00-\ud7af]/u.test(JSON.stringify(english)))return false;
  const fields=Object.keys(value.patch);
  if((!providers[provider]&&provider!=='multi-source')||!fields.some(field=>field!=='release'&&field!=='referenceCode')||normalized(value.referenceCode)!==normalized(referenceCode))return false;
  return fields.every(field=>{
    const source=value.provenance[field];
    if(!source||normalized(source.referenceCode)!==normalized(referenceCode)||!source.sourceUrl)return false;
    const sourceProvider=source.provider.trim().toLowerCase(),hosts=providers[sourceProvider];
    if(!hosts||(provider!=='multi-source'&&sourceProvider!==provider))return false;
    const time=Date.parse(source.fetchedAt);
    if(!Number.isFinite(time)||time>Date.now())return false;
    try{
      const url=new URL(source.sourceUrl);
      return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&hosts.includes(url.hostname)&&
        (!Object.hasOwn(distributors,sourceProvider)||distributorProof(sourceProvider,normalized(referenceCode),url));
    }catch{return false;}
  });
}
// Supplemental lookups may contribute independently verified English fields.
// Keep the original candidate untouched in storage for source comparison.
export function englishSupplement(value:MetadataCandidate):MetadataCandidate{
  const patch={...value.patch},provenance={...value.provenance};
  const presentation=value.projectData.presentation as {untranslatedFields?:unknown[]}|undefined;
  const providers:Record<string,string[]>={avdanyu:['avdanyuwiki.com','www.avdanyuwiki.com'],jav321:['jav321.com','www.jav321.com','jp.jav321.com'],avchecker:['av-checker.com','www.av-checker.com'],javdatabase:['javdatabase.com','www.javdatabase.com'],javmost:['javmost.ws','www.javmost.ws','javmost.com','www.javmost.com'],javguru:['jav.guru','www.jav.guru'],javbus:['javbus.com','www.javbus.com'],javdb:['javdb.com','www.javdb.com'],r18dev:['r18.dev','www.r18.dev'],javlibrary:['javlibrary.com','www.javlibrary.com'],libredmm:['libredmm.com','www.libredmm.com'],javtrailers:['javtrailers.com','www.javtrailers.com']};
  const nativeCastSupported=sourceBackedNativeCast(value,value.referenceCode,providers);
  for(const field of Object.keys(patch) as (keyof typeof patch)[]){
    if(field==='release'||field==='referenceCode')continue;
    const englishCast=field==='performers'&&Array.isArray(patch.performers)&&patch.performers.length>0;
    const nonLatin=field==='performers'&&nativeCastSupported?false:[...JSON.stringify(patch[field])].some(character=>/\p{Letter}/u.test(character)&&!/\p{Script=Latin}/u.test(character));
    if((presentation?.untranslatedFields?.includes(field)&&!englishCast)||nonLatin){delete patch[field];delete provenance[field];}
  }
  return {...value,patch,provenance};
}

export function preserveVerifiedEnglish(incoming:z.infer<typeof metadataCandidate>,saved:string,referenceCode:string){
  let previous:Record<string,unknown>;
  try{previous=JSON.parse(saved);}catch{return incoming;}
  if(!previous||typeof previous!=='object'||previous.automatic!==true)return incoming;
  const parsed=metadataCandidate.safeParse({...previous,provider:'multi-source',referenceCode});
  if(!parsed.success||!verifiedCandidate(parsed.data,referenceCode))return incoming;
  const prior=parsed.data,display=prior.projectData.presentation as Record<string,unknown>;
  const nextDisplay=incoming.projectData.presentation as Record<string,unknown>;
  if(Number(prior.projectData.tagPolicyVersion??0)>Number(incoming.projectData.tagPolicyVersion??0))return prior;
  // Old finite runners can finish after an installation upgrade. Their legacy
  // record must not replace a verified full-cast record from the newer pipeline.
  if(Number(display.formatVersion)>=4&&Number(nextDisplay.formatVersion)<Math.min(7,Number(display.formatVersion)))return prior;
  const creditKeys=(person:unknown)=>{
    if(!person||typeof person!=='object'||!('sources' in person)||!Array.isArray(person.sources))return [];
    return person.sources.flatMap(source=>source&&typeof source==='object'&&typeof source.provider==='string'&&typeof source.sourceId==='string'?[JSON.stringify([source.provider,source.sourceId])]:[]);
  };
  const priorCast=Array.isArray(prior.projectData.cast)?prior.projectData.cast:[];
  const nextCast=Array.isArray(incoming.projectData.cast)?incoming.projectData.cast:[];
  const nextCredits=new Set(nextCast.flatMap(creditKeys));
  const keepCast=Number(display.formatVersion)>=7&&(priorCast.some(person=>{const keys=creditKeys(person);return keys.length>0&&!keys.some(key=>nextCredits.has(key));})||
    (prior.patch.performers?.length??0)>(incoming.patch.performers?.length??0));
  if(keepCast){
    const summary=prior.projectData.castSummary&&typeof prior.projectData.castSummary==='object'?prior.projectData.castSummary:{};
    const note='Previous verified cast retained because this lookup omitted existing credits.';
    const castSummary={...summary,needsIdentityReview:true};
    if(!prior.patch.performers?.length||prior.projectData.contentId!==incoming.projectData.contentId)
      return {...prior,projectData:{...prior.projectData,castSummary,presentation:{...display,
        notes:[...new Set([...(Array.isArray(display.notes)?display.notes:[]),note])].slice(-50)}}};
    // A weaker cast result must not discard independently verified text or tags.
    // Keep the complete credit graph together with its original field proof.
    incoming={...incoming,projectData:{...incoming.projectData,cast:priorCast,castSummary,
      performerLookups:prior.projectData.performerLookups}};
  }
  const currentFullCast=Number(nextDisplay.formatVersion)>=4&&Array.isArray(incoming.projectData.cast)&&incoming.projectData.cast.length>0;
  const missing=new Set(Array.isArray(nextDisplay.untranslatedFields)?nextDisplay.untranslatedFields:[]);
  const priorMissing=new Set(Array.isArray(display.untranslatedFields)?display.untranslatedFields:[]);
  const patch:Record<string,unknown>={...incoming.patch},proof={...incoming.provenance},kept=new Set<string>();
  if(keepCast){
    patch.performers=prior.patch.performers;proof.performers=prior.provenance.performers;
    kept.add('performers');
    if(priorMissing.has('performers'))missing.add('performers');else missing.delete('performers');
  }
  const oldDisplay=prior.projectData.titleDisplay as {method?:string;fullTitle?:string}|undefined;
  const oldCleanup=prior.projectData.titleCleanup as {originalTitle?:string}|undefined;
  const repairingExcerpt=Number(nextDisplay.formatVersion)>=6&&oldDisplay?.method==='source-excerpt';
  const derivedDescription=repairingExcerpt&&typeof prior.patch.semanticDescription==='string'&&
    [oldDisplay?.fullTitle,oldCleanup?.originalTitle].includes(prior.patch.semanticDescription);
  if(derivedDescription&&patch.semanticDescription===undefined){
    patch.semanticDescription='';proof.semanticDescription=prior.provenance.semanticDescription;
    incoming={...incoming,projectData:{...incoming.projectData,repairedFields:['semanticDescription']}};
  }
  for(const [field,value] of Object.entries(prior.patch)){
    if(Number(nextDisplay.formatVersion)>=6&&[...JSON.stringify(value)].some(character=>/\p{Letter}/u.test(character)&&!/\p{Script=Latin}/u.test(character)))continue;
    if(field==='referenceCode'||field==='title'&&typeof value==='string'&&normalized(value)===normalized(referenceCode))continue;
    if(repairingExcerpt&&field==='title'||derivedDescription&&field==='semanticDescription')continue;
    // A complete cast can contain names whose English spelling is unavailable.
    // An older English subset must not replace those additional verified actors.
    if(field==='performers'&&(currentFullCast||Array.isArray(value)&&Array.isArray(patch[field])&&patch[field].length>value.length))continue;
    if(patch[field]===undefined||missing.has(field)&&!priorMissing.has(field)){
      patch[field]=value;proof[field]=prior.provenance[field];
      if(priorMissing.has(field))missing.add(field);else missing.delete(field);
      kept.add(field);
    }
  }
  if(!kept.size)return metadataCandidate.parse({...incoming,patch,provenance:proof});
  const kinds:Record<string,string>={performer:'performers',studio:'studio',tag:'tags',series:'series',director:'director',label:'label'};
  const entities=new Map<string,unknown>();
  for(const [records,old] of [[incoming.projectData.entities,false],[prior.projectData.entities,true]] as const){
    for(const entry of Array.isArray(records)?records:[]){
      if(!entry||typeof entry!=='object'||old&&!kept.has(kinds[entry.kind])||keepCast&&!old&&entry.kind==='performer')continue;
      const key=JSON.stringify([entry.kind,entry.provider,entry.sourceId]);
      if(old||!entities.has(key))entities.set(key,entry);
    }
  }
  const completeness=incoming.projectData.completeness;
  const summary=completeness&&typeof completeness==='object'&&!Array.isArray(completeness)?{...completeness as Record<string,unknown>}:null;
  if(summary){
    for(const [name,include] of [['availableFields',true],['missingFields',false],['englishFields',null],['partialEnglishFields',null]] as const){
      const fields=new Set(Array.isArray(summary[name])?summary[name].filter((value):value is string=>typeof value==='string'):[]);
      for(const field of kept){
        const contains=include??(name==='englishFields'?!missing.has(field):missing.has(field));
        if(contains)fields.add(field);else fields.delete(field);
      }
      summary[name]=[...fields];
    }
  }
  const mergedProject={...prior.projectData,...incoming.projectData};
  const presentation={...nextDisplay};
  if(keepCast){
    const originals=(current:unknown,previous:unknown)=>({...current as object,performers:(previous as {performers?:unknown})?.performers});
    mergedProject.original=originals(incoming.projectData.original,prior.projectData.original);
    presentation.original=originals(nextDisplay.original,display.original);
    presentation.notes=[...new Set([...(Array.isArray(nextDisplay.notes)?nextDisplay.notes:[]),'Previous verified cast retained because this lookup omitted existing credits.'])].slice(-50);
  }
  mergedProject.translationPending=(Array.isArray(incoming.projectData.translationPending)?incoming.projectData.translationPending:[])
    .filter(field=>typeof field==='string'&&(!kept.has(field)||missing.has(field)));
  if((repairingExcerpt||incoming.patch.title&&!kept.has('title'))&&!incoming.projectData.titleDisplay)delete mergedProject.titleDisplay;
  return metadataCandidate.parse({...incoming,provider:'multi-source',patch,provenance:proof,projectData:{...mergedProject,
    ...(summary?{completeness:summary}:{}),entities:[...entities.values()].slice(0,1024),presentation:{...presentation,untranslatedFields:[...missing],
      notes:(Array.isArray(presentation.notes)?presentation.notes:[]).filter(note=>typeof note==='string'&&(!kept.has('title')||!/(?:English.*title.*unavailable|retains the original source video title)/i.test(note))&&(!kept.has('semanticDescription')||!/^English semanticDescription is pending/i.test(note)))}}});
}

// Automation can update source-backed fields, but cannot infer consent to
// replace an authored Flow field. Missing provenance is a manual edit too.
export function mergeAutomaticMetadata(incoming:MetadataCandidate,saved:string,referenceCode:string,options:{supplemental?:boolean}={}):MetadataCandidate|null{
  let previous:Record<string,unknown>;
  try{previous=JSON.parse(saved);}catch{return null;}
  if(!previous||typeof previous!=='object'||Array.isArray(previous))return null;
  const parsed=editorialPatch.safeParse(previous.patch??{});
  if(!parsed.success)return null;
  const priorPatch=parsed.data,priorProof=metadataProvenance.safeParse(previous.provenance??{});
  if(priorPatch.referenceCode&&normalized(priorPatch.referenceCode)!==normalized(referenceCode))return null;
  const proof=priorProof.success?priorProof.data:{};
  const project=previous.projectData&&typeof previous.projectData==='object'&&!Array.isArray(previous.projectData)?previous.projectData as Record<string,unknown>:{};
  if(options.supplemental)return mergeSupplement(incoming,priorPatch,proof,project);
  const automaticPatch:Record<string,unknown>={},automaticProof:MetadataCandidate['provenance']={};
  for(const [field,value] of Object.entries(priorPatch)){
    const source=proof[field];
    if(source&&source.provider.trim().toLowerCase()!=='manual'){
      automaticPatch[field]=value;automaticProof[field]=source;
    }
  }
  const retained=preserveVerifiedEnglish(incoming,JSON.stringify({automatic:true,patch:automaticPatch,provenance:automaticProof,projectData:project}),referenceCode);
  const patch:Record<string,unknown>={...retained.patch},provenance={...retained.provenance};
  const retainTitle=!!priorPatch.title&&normalized(priorPatch.title)!==normalized(referenceCode)&&
    (retained.projectData.titleDisplay as {method?:string})?.method==='panel-preview'&&
    !['source-excerpt','panel-preview'].includes((project.titleDisplay as {method?:string})?.method??'');
  const preview=(retained.projectData.translations as {semanticDescription?:{panelPreview?:unknown}}|undefined)?.semanticDescription?.panelPreview;
  for(const [field,value] of Object.entries(priorPatch)){
    const keepDescription=field==='semanticDescription'&&!!value&&typeof preview==='string'&&preview===patch[field];
    if(retainTitle&&field==='title'||keepDescription||!proof[field]||proof[field].provider.trim().toLowerCase()==='manual'||patch[field]===undefined){
      patch[field]=value;
      if(proof[field])provenance[field]=proof[field];else delete provenance[field];
    }
  }
  // Apply the current content-tag policy even when an older admitted runner
  // returns stale labels. Authored tag fields retain their exact values.
  if(Array.isArray(patch.tags)&&provenance.tags&&provenance.tags.provider.trim().toLowerCase()!=='manual')
    patch.tags=patch.tags.filter(value=>!nonContentTagReason(value));
  const mergeProject=(old:Record<string,unknown>,next:Record<string,unknown>):Record<string,unknown>=>{
    const output={...old,...next};
    for(const [key,value] of Object.entries(next)){
      const before=old[key];
      if(value&&before&&typeof value==='object'&&typeof before==='object'&&!Array.isArray(value)&&!Array.isArray(before))
        output[key]=mergeProject(before as Record<string,unknown>,value as Record<string,unknown>);
    }
    return output;
  };
  const projectData=preserveManualPerformerNames(project,mergeProject(project,retained.projectData));
  const cast=Array.isArray(projectData.cast)?projectData.cast:[];
  if(Array.isArray(patch.performers)&&provenance.performers?.provider.trim().toLowerCase()!=='manual'&&cast.length>0&&cast.length<=128&&cast.every(person=>person&&typeof person==='object'&&!Array.isArray(person)&&typeof (person as Record<string,unknown>).name==='string'))
    patch.performers=cast.map(person=>(person as Record<string,string>).name);
  if(retainTitle){
    delete projectData.titleDisplay;
    for(const key of ['englishTitleSource','titleTranslationStatus','titleCleanup']){
      if(key in project)projectData[key]=project[key];else delete projectData[key];
    }
  }
  // Complete lookups can omit the empty pending list. Do not reintroduce
  // resolved language flags from the previous version and trigger a second sync.
  if(Array.isArray(projectData.translationPending)){
    const pending=Array.isArray(retained.projectData.translationPending)?retained.projectData.translationPending:[];
    const untranslated=(retained.projectData.presentation as {untranslatedFields?:unknown[]})?.untranslatedFields;
    projectData.translationPending=projectData.translationPending.filter(field=>
      !['title','semanticDescription','caption'].includes(field)||pending.includes(field)||
      Array.isArray(untranslated)&&untranslated.includes(field)||!retained.patch[field as keyof MetadataCandidate['patch']]);
  }
  // A later complete translation must not inherit the previous preview marker.
  const translations=retained.projectData.translations as Record<string,unknown>|undefined;
  if(translations?.semanticDescription)projectData.translations={...(projectData.translations as Record<string,unknown>),semanticDescription:translations.semanticDescription};
  if(Array.isArray(project.textSources)&&Array.isArray(retained.projectData.textSources)){
    const texts=new Map<string,unknown>();
    for(const entry of [...project.textSources,...retained.projectData.textSources]){
      if(!entry||typeof entry!=='object'||Array.isArray(entry))continue;
      const record=entry as Record<string,unknown>;
      texts.set(JSON.stringify([record.field,record.language,record.provider,record.sourceUrl]),entry);
    }
    projectData.textSources=[...texts.values()].slice(-60);
  }
  // The explicit title-excerpt repair intentionally removes this obsolete
  // display derivation; preserving unrelated missing fields must not revive it.
  if(!retained.projectData.titleDisplay&&(retained.patch.title||Array.isArray(retained.projectData.repairedFields)&&retained.projectData.repairedFields.includes('semanticDescription')))delete projectData.titleDisplay;
  return metadataCandidate.parse({...retained,patch,provenance,projectData});
}

type CastRecord=Record<string,unknown>;
const castRecords=(value:unknown):CastRecord[]=>Array.isArray(value)?value.filter((entry):entry is CastRecord=>!!entry&&typeof entry==='object'&&!Array.isArray(entry)):[];
const castNameKey=(value:unknown)=>typeof value==='string'?value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' '):'';
function syntheticReleaseCredit(person:CastRecord,referenceCode:string){
  const sources=castRecords(person.sources),reference=normalized(referenceCode);
  if(!reference||!sources.length||!Array.isArray(person.sources)||sources.length!==person.sources.length||person.nameProvenance!==undefined)return false;
  return sources.every(source=>{
    if(source.provider!=='jav321'||normalized(String(source.referenceCode??''))!==reference||typeof source.sourceId!=='string')return false;
    const parts=source.sourceId.split('/');
    if(parts.length!==3||parts[0]!=='credit'||normalized(parts[1])!==reference||!/^([a-f0-9]{24})$/.test(parts[2]))return false;
    try{const url=new URL(String(source.sourceUrl??''));return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&['jav321.com','www.jav321.com','jp.jav321.com'].includes(url.hostname);}catch{return false;}
  });
}
function independentlyIdentified(person:CastRecord,referenceCode:string){
  if(person.identityVerified!==true)return false;
  return castRecords(person.sources).some(source=>{
    const id=String(source.sourceId??'');
    const hosts:Record<string,string[]>={libredmm:['libredmm.com','www.libredmm.com'],r18dev:['r18.dev','www.r18.dev'],javdb:['javdb.com','www.javdb.com'],javdatabase:['javdatabase.com','www.javdatabase.com'],javtrailers:['javtrailers.com','www.javtrailers.com']};
    if(typeof source.provider!=='string'||!hosts[source.provider]||!id||id.startsWith('credit/')||normalized(String(source.referenceCode??''))!==normalized(referenceCode))return false;
    if(['libredmm','r18dev'].includes(source.provider)&&!/^\d+$/.test(id))return false;
    try{const url=new URL(String(source.sourceUrl??''));return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&hosts[source.provider].includes(url.hostname);}catch{return false;}
  });
}
function unlinkedCollision(person:CastRecord,cast:CastRecord[],referenceCode:string){
  const name=castNameKey(person.name);
  return !!name&&syntheticReleaseCredit(person,referenceCode)&&cast.some(other=>other!==person&&castNameKey(other.name)===name&&independentlyIdentified(other,referenceCode));
}
// A release-local name hash is not evidence of another person. Preserve its
// complete source object for review; never merge verified homonyms by name.
export function deferUnlinkedSupplementalCast(project:Record<string,unknown>,referenceCode:string):Record<string,unknown>|null{
  const cast=castRecords(project.cast);
  if(!Array.isArray(project.cast)||cast.length!==project.cast.length||cast.length>1024||project.unresolvedCastCredits!==undefined&&(!Array.isArray(project.unresolvedCastCredits)||castRecords(project.unresolvedCastCredits).length!==project.unresolvedCastCredits.length)||project.castSummary!==undefined&&(!project.castSummary||typeof project.castSummary!=='object'||Array.isArray(project.castSummary)))return null;
  const deferred=cast.filter(person=>unlinkedCollision(person,cast,referenceCode));
  if(!deferred.length)return null;
  const confirmed=cast.filter(person=>!deferred.includes(person));
  const unresolved=[...new Map([...castRecords(project.unresolvedCastCredits),...deferred].map(person=>[JSON.stringify(person),person])).values()];
  if(unresolved.length>1024)return null;
  return {...project,cast:confirmed,unresolvedCastCredits:unresolved,castSummary:{...((project.castSummary??{}) as Record<string,unknown>),count:confirmed.length,englishNames:confirmed.filter(person=>person.englishAvailable!==false).length,needsIdentityReview:true}};
}

// Only the server's durable lookup scope may select supplementation. A new
// catalog fills gaps without replacing existing editorial/narrative decisions.
function mergeSupplement(incoming:MetadataCandidate,priorPatch:z.infer<typeof editorialPatch>,proof:MetadataCandidate['provenance'],project:Record<string,unknown>):MetadataCandidate|null{
  const patch={...incoming.patch,...priorPatch},provenance={...incoming.provenance,...proof};
  for(const field of Object.keys(priorPatch))if(!proof[field])delete provenance[field];
  const manual=(field:keyof typeof priorPatch)=>Object.hasOwn(priorPatch,field)&&(!proof[field]||proof[field].provider.trim().toLowerCase()==='manual');
  for(const field of ['title','semanticDescription','caption'] as const){
    const previous=priorPatch[field],next=incoming.patch[field];
    const needsEnglish=typeof previous==='string'&&(/[\u3040-\u30ff\u3400-\u9fff]/u.test(previous)||field==='title'&&/(?:\*{2,}|\u25cf{2,}|\u25a0{2,}|\[(?:censored|redacted)\])/i.test(previous));
    if(needsEnglish&&!manual(field)&&next&&!/[\u3040-\u30ff\u3400-\u9fff]/u.test(next)){
      patch[field]=next;provenance[field]=incoming.provenance[field];
    }
  }
  const records=(value:unknown):Record<string,unknown>[]=>Array.isArray(value)?value.filter((entry):entry is Record<string,unknown>=>!!entry&&typeof entry==='object'&&!Array.isArray(entry)):[];
  const strings=(value:unknown):string[]=>Array.isArray(value)?value.filter((entry):entry is string=>typeof entry==='string'):[];
  const unique=(value:unknown[])=>[...new Map(value.map(entry=>[JSON.stringify(entry),entry])).values()];
  const nativeNames=(person:Record<string,unknown>)=>[...new Set(strings(person.originalNames).filter(name=>/[\u3040-\u30ff\u3400-\u9fff]/u.test(name)).map(name=>name.normalize('NFKC').trim()))];
  const oldCast=records(project.cast),newCast=records(incoming.projectData.cast);
  const countNative=(people:Record<string,unknown>[],name:string)=>people.filter(person=>nativeNames(person).includes(name)).length;
  const keys=(person:Record<string,unknown>)=>[
    ...records(person.sources).filter(source=>typeof source.provider==='string'&&typeof source.sourceId==='string').map(source=>'id:'+JSON.stringify([source.provider,source.sourceId])),
    ...nativeNames(person).filter(name=>countNative(oldCast,name)===1&&countNative(newCast,name)===1).map(name=>'native:'+name),
  ];
  const cast=oldCast.map(person=>({...person}));
  const addedNames:string[]=[];
  const deferredCredits:Record<string,unknown>[]=[];
  let identityReview=!!(project.castSummary as Record<string,unknown>|undefined)?.needsIdentityReview;
  const covered=(priorPatch.performers??[]).every(name=>cast.some(person=>person.name===name));
  const profileIdentity=(person:Record<string,unknown>)=>{
    const evidence=person.nameProvenance as {provider?:string;sourceId?:string;sourceUrl?:string}|undefined;
    if(!evidence?.sourceUrl||!evidence.sourceId)return false;
    try{const url=new URL(evidence.sourceUrl);return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&(
      evidence.provider==='wikidata'&&url.hostname.replace(/^www\./,'')==='wikidata.org'&&/^Q\d+$/.test(evidence.sourceId)||
      evidence.provider==='r18dev'&&url.hostname==='r18.dev'&&/^\d+$/.test(evidence.sourceId));}catch{return false;}
  };
  for(const person of newCast){
    const identity=keys(person),matches=cast.filter(old=>keys(old).some(key=>identity.includes(key)));
    if(matches.length!==1){
      if(matches.length===0&&unlinkedCollision(person,cast,incoming.referenceCode)){deferredCredits.push({...person});identityReview=true;continue;}
      cast.push({...person});
      if(matches.length===0&&identity.length>0&&covered&&profileIdentity(person)&&person.englishAvailable!==false&&typeof person.name==='string'&&incoming.patch.performers?.includes(person.name))addedNames.push(person.name);
      else identityReview=true;
      continue;
    }
    const old=matches[0];
    old.sources=unique([...records(old.sources),...records(person.sources)]);
    old.originalNames=unique([...strings(old.originalNames),...strings(person.originalNames)]);
    old.aliases=unique([...strings(old.aliases),...strings(person.aliases),...(typeof person.name==='string'?[person.name]:[])]);
  }
  if(!manual('performers')){
    const names=[...new Set([...(priorPatch.performers??[]),...(priorPatch.performers?.length?addedNames:incoming.patch.performers??[])])];
    if(names.length>128)return null;
    if(names.length){patch.performers=names;provenance.performers=incoming.provenance.performers??proof.performers;}
    else{delete patch.performers;delete provenance.performers;}
  }
  if(Array.isArray(patch.tags)&&provenance.tags&&provenance.tags.provider.trim().toLowerCase()!=='manual')patch.tags=patch.tags.filter(value=>!nonContentTagReason(value));
  const projectData={...incoming.projectData,...project};
  const oldFieldProof=(project.fieldProvenance??{}) as Record<string,{provider?:string}>,newFieldProof=(incoming.projectData.fieldProvenance??{}) as Record<string,unknown>;
  const fieldProvenance={...newFieldProof,...oldFieldProof};
  for(const key of ['director','series','label','releaseDate','durationMinutes']){
    if((projectData[key]===undefined||projectData[key]===null||projectData[key]==='')&&oldFieldProof[key]?.provider!=='manual'){
      projectData[key]=incoming.projectData[key];if(newFieldProof[key])fieldProvenance[key]=newFieldProof[key];
    }
  }
  projectData.fieldProvenance=fieldProvenance;
  projectData.providerData={...((project.providerData??{}) as Record<string,unknown>),...((incoming.projectData.providerData??{}) as Record<string,unknown>)};
  projectData.originals={...((project.originals??{}) as Record<string,unknown>),...((incoming.projectData.originals??{}) as Record<string,unknown>)};
  projectData.textSources=unique([...records(project.textSources),...records(incoming.projectData.textSources)]).slice(-60);
  const entities=unique([...records(project.entities),...records(incoming.projectData.entities)]);
  if(entities.length>1024||cast.length>1024)return null;
  projectData.entities=entities;projectData.cast=cast;
  const unresolved=unique([...records(project.unresolvedCastCredits),...records(incoming.projectData.unresolvedCastCredits),...deferredCredits]);
  if(unresolved.length>1024)return null;
  if(unresolved.length)projectData.unresolvedCastCredits=unresolved;
  projectData.castSummary={count:cast.length,englishNames:cast.filter(person=>person.englishAvailable!==false).length,needsIdentityReview:identityReview||cast.some(person=>person.englishAvailable===false)};
  const missing=strings((incoming.projectData.completeness as Record<string,unknown>|undefined)?.missingFields).filter(field=>!(field in patch)&&!projectData[field]);
  projectData.completeness={...((incoming.projectData.completeness??{}) as Record<string,unknown>),missingFields:missing};
  const oldPresentation=(project.presentation??{}) as Record<string,unknown>,newPresentation=(incoming.projectData.presentation??{}) as Record<string,unknown>;
  const resolved=new Set(['title','semanticDescription','caption'].filter(field=>{
    const key=field as 'title'|'semanticDescription'|'caption';
    return typeof patch[key]==='string'&&!!patch[key]&&patch[key]===incoming.patch[key]&&
      JSON.stringify(provenance[key])===JSON.stringify(incoming.provenance[key])&&!strings(newPresentation.untranslatedFields).includes(field);
  }));
  const retained=new Set(['title','semanticDescription','caption'].filter(field=>{
    const key=field as 'title'|'semanticDescription'|'caption';
    return typeof priorPatch[key]==='string'&&!!priorPatch[key]&&patch[key]===priorPatch[key]&&JSON.stringify(provenance[key])===JSON.stringify(proof[key]);
  }));
  const untranslated=unique([...strings(oldPresentation.untranslatedFields),...strings(newPresentation.untranslatedFields)]).filter(field=>!resolved.has(String(field))&&(!retained.has(String(field))||strings(oldPresentation.untranslatedFields).includes(String(field))));
  projectData.translationPending=unique([...strings(project.translationPending),...strings(incoming.projectData.translationPending)]).filter(field=>!resolved.has(String(field))&&(!retained.has(String(field))||strings(project.translationPending).includes(String(field))));
  projectData.presentation={...newPresentation,...oldPresentation,untranslatedFields:untranslated};
  return metadataCandidate.parse({...incoming,provider:'multi-source',patch,provenance,projectData});
}
