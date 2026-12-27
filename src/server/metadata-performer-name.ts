export type PerformerSourceIdentity={provider:string;sourceId:string};
type ObjectValue=Record<string,unknown>;
const object=(value:unknown):ObjectValue|null=>value&&typeof value==='object'&&!Array.isArray(value)?value as ObjectValue:null;
const text=(value:unknown)=>typeof value==='string'?value.trim():'';
const key=(value:string)=>value.normalize('NFKC').replace(/\s+/g,' ').toLocaleLowerCase();
const englishName=(value:unknown)=>{const name=text(value);return !!name&&/\p{Script=Latin}/u.test(name)&&![...name].some(character=>/\p{Letter}/u.test(character)&&!/\p{Script=Latin}/u.test(character));};
const exactSource=(value:unknown,identity:PerformerSourceIdentity)=>{
  const source=object(value);
  return !!source&&String(source.provider??'').toLowerCase()===identity.provider.toLowerCase()&&String(source.sourceId??'')===identity.sourceId;
};

/** Apply a reviewed English alias only to the exact source-backed performer. */
export function applyManualPerformerName(saved:unknown,identity:PerformerSourceIdentity,name:string,updatedAt:string){
  const metadata=object(saved),patch=object(metadata?.patch),project=object(metadata?.projectData);
  if(!metadata||!patch||!project||!Array.isArray(project.cast))return null;
  const matches=project.cast.map((value,index)=>({person:object(value),index})).filter(({person})=>
    !!person&&Array.isArray(person.sources)&&person.sources.some(source=>exactSource(source,identity)));
  if(matches.length!==1)return null;
  const {person,index}=matches[0];
  if(!person)return null;
  const oldName=text(person.name);
  if(!oldName)return null;
  const performers=Array.isArray(patch.performers)?patch.performers.filter((value):value is string=>typeof value==='string'):[];
  const nameIndex=performers.findIndex(value=>key(value)===key(oldName));
  const performerProof=object(object(metadata.provenance)?.performers);
  const manualPerformers=String(performerProof?.provider??'').toLowerCase()==='manual';
  if(nameIndex<0&&key(oldName)!==key(name)&&manualPerformers)return null;

  const originalNames=Array.isArray(person.originalNames)?person.originalNames.filter((value):value is string=>typeof value==='string'):[];
  const aliases=Array.isArray(person.aliases)?person.aliases.filter((value):value is string=>typeof value==='string'):[];
  const nameVariants=Array.isArray(person.nameVariants)?person.nameVariants.map(object).filter((value):value is ObjectValue=>value!==null):[];
  const variants:ObjectValue[]=nameVariants.map(variant=>({...variant,preferred:variant.value===name}));
  const manualSource={provider:'manual',sourceId:identity.provider+':'+identity.sourceId,referenceCode:text(project.referenceCode)||text(patch.referenceCode),fetchedAt:updatedAt};
  if(!variants.some(variant=>variant.value===name&&variant.language==='en'))variants.push({value:name,language:'en',script:'Latn',preferred:true,source:manualSource});
  else for(const variant of variants)if(variant.value===name&&variant.language==='en')variant.preferred=true;
  const review={value:name,language:'en',identity:{provider:identity.provider,sourceId:identity.sourceId},updatedAt};
  const nextPerson={...person,name,englishAvailable:true,originalNames:[...new Set([...originalNames,...(oldName!==name?[oldName]:[])])],
    aliases:[...new Set([...aliases,...(oldName!==name?[oldName]:[])])],nameVariants:variants,manualNameReview:review};
  const cast=[...project.cast];cast[index]=nextPerson;
  const entities=Array.isArray(project.entities)?project.entities.map(value=>{
    const entity=object(value);
    if(!entity||entity.kind!=='performer'||String(entity.provider??'').toLowerCase()!==identity.provider.toLowerCase()||String(entity.sourceId??'')!==identity.sourceId)return value;
    const aliases=Array.isArray(entity.aliases)?entity.aliases.filter((item):item is string=>typeof item==='string'):[];
    return {...entity,name,aliases:[...new Set([...aliases,...(text(entity.name)!==name?[text(entity.name)]:[])])],manualNameReview:review};
  }):project.entities;
  const nextPerformers=[...performers];
  if(nameIndex>=0)nextPerformers[nameIndex]=name;
  else if(!nextPerformers.some(value=>key(value)===key(name)))nextPerformers.push(name);
  const castNames=cast.map(value=>text(object(value)?.name)).filter(Boolean);
  if(cast.length<=128&&castNames.length===cast.length&&performers.length===cast.length){
    const performerKeys=performers.map(key).sort(),castKeys=castNames.map(key).sort();
    const sameCredits=performerKeys.every((value,index)=>value===castKeys[index]);
    if(sameCredits)nextPerformers.splice(0,nextPerformers.length,...castNames);
  }
  return {...metadata,requestId:crypto.randomUUID(),patch:{...patch,performers:nextPerformers},projectData:{...project,cast,...(entities?{entities}:{}),
    castSummary:{...object(project.castSummary),count:cast.length,englishNames:cast.filter(value=>object(value)?.englishAvailable===true||englishName(object(value)?.name)).length}}};
}

/** Keep user-reviewed aliases when a later provider result refreshes the cast. */
export function preserveManualPerformerNames(previous:unknown,next:Record<string,unknown>):Record<string,unknown>{
  const oldProject=object(previous),nextProject=object(next);
  if(!oldProject||!nextProject||!Array.isArray(oldProject.cast))return {...next};
  const oldCast=oldProject.cast.map(object).filter((value):value is ObjectValue=>value!==null);
  const manual=oldCast.flatMap(person=>{
    const review=object(person.manualNameReview),identity=object(review?.identity),value=text(review?.value),provider=text(identity?.provider),sourceId=text(identity?.sourceId);
    if(!value||!provider||!sourceId||!Array.isArray(person.sources)||!person.sources.some(source=>exactSource(source,{provider,sourceId})))return [];
    return [{person,review:{...review!,value,identity:{provider,sourceId}}}];
  });
  if(!manual.length)return nextProject;
  const cast=Array.isArray(nextProject.cast)?nextProject.cast.map(value=>object(value)?{...object(value)!}:value):[];
  for(const item of manual){
    const matches=cast.map((value,index)=>({value:object(value),index})).filter(({value})=>
      !!value&&Array.isArray(value.sources)&&value.sources.some(source=>exactSource(source,item.review.identity)));
    const target=matches.length===1?matches[0]:null;
    if(!target?.value){if(!matches.length)cast.push({...item.person,manualNameReview:item.review});continue;}
    const incoming=target.value,oldNames=[item.person.name,...(Array.isArray(item.person.originalNames)?item.person.originalNames:[]),...(Array.isArray(item.person.aliases)?item.person.aliases:[])].filter((value):value is string=>typeof value==='string');
    const variants=[...(Array.isArray(incoming.nameVariants)?incoming.nameVariants:[]),...(Array.isArray(item.person.nameVariants)?item.person.nameVariants:[])].map(object).filter((value):value is ObjectValue=>value!==null);
    const unique=new Map<string,ObjectValue>();
    for(const variant of variants){const value=text(variant.value);if(!value)continue;const id=JSON.stringify([value,variant.language,variant.script,object(variant.source)?.provider,object(variant.source)?.sourceId]);unique.set(id,{...variant,preferred:value===item.review.value});}
    cast[target.index]={...incoming,name:item.review.value,englishAvailable:true,manualNameReview:item.review,
      originalNames:[...new Set([...(Array.isArray(incoming.originalNames)?incoming.originalNames:[]),...(Array.isArray(item.person.originalNames)?item.person.originalNames:[])])],
      aliases:[...new Set([...(Array.isArray(incoming.aliases)?incoming.aliases:[]),...(Array.isArray(item.person.aliases)?item.person.aliases:[]),...oldNames])],nameVariants:[...unique.values()]};
  }
  const englishNames=cast.filter(value=>object(value)?.englishAvailable===true||englishName(object(value)?.name)).length;
  const entities=Array.isArray(nextProject.entities)?nextProject.entities.map(value=>object(value)?{...object(value)!}:value):[];
  for(const item of manual){
    const matches=entities.map((value,index)=>({value:object(value),index})).filter(({value})=>!!value&&value.kind==='performer'&&
      exactSource({provider:value.provider,sourceId:value.sourceId},item.review.identity));
    const oldNames=[item.person.name,...(Array.isArray(item.person.originalNames)?item.person.originalNames:[]),...(Array.isArray(item.person.aliases)?item.person.aliases:[])].filter((value):value is string=>typeof value==='string');
    if(matches.length===1&&matches[0].value){
      const entity=matches[0].value,aliases=Array.isArray(entity.aliases)?entity.aliases.filter((value):value is string=>typeof value==='string'):[];
      entities[matches[0].index]={...entity,name:item.review.value,aliases:[...new Set([...aliases,...oldNames])],manualNameReview:item.review};
    }else if(!matches.length){
      const source=Array.isArray(item.person.sources)?item.person.sources.map(object).find(value=>value&&exactSource(value,item.review.identity)):null;
      if(source)entities.push({kind:'performer',provider:item.review.identity.provider,sourceId:item.review.identity.sourceId,name:item.review.value,
        originalName:text(item.person.originalNames instanceof Array?item.person.originalNames[0]:item.person.name),aliases:[...new Set(oldNames)],
        ...(text(source.sourceUrl)?{sourceUrl:text(source.sourceUrl)}:{}),manualNameReview:item.review});
    }
  }
  return {...nextProject,cast,entities,castSummary:{...object(nextProject.castSummary),count:cast.length,englishNames}};
}
