/** Adapter output capabilities. Conditional means a video may omit the value. */
export const metadataPlatformIds=['jav','HQPorner','JOSPorn','JoysPorn','RexPorn','Porn00','PornHD8K','FullPorner','CzechVideo','JAVGuru','FullPorn'] as const;
export type MetadataPlatform=typeof metadataPlatformIds[number];
export type PlatformField={id:string;label:string;type:'text'|'list'|'number';originalName:string;availability:'supported'|'conditional';providers?:string[]};
export const metadataPlatforms=metadataPlatformIds.map(id=>({id,label:id==='jav'?'JAV release lookup':id==='JAVGuru'?'JAV.guru':id}));
const labels:Record<string,string>={title:'Title',description:'Description',performers:'Performers',tags:'Genres / tags',studio:'Studio',referenceCode:'Release',director:'Director',series:'Series',label:'Label',releaseDate:'Release date',releaseYear:'Release year',duration:'Runtime (source)',durationMinutes:'Duration (minutes)',publishedAt:'Source publication time',sourcePublicationLabel:'Source publication label',originalTitle:'Original title'};
const lists=new Set(['performers','tags']);
const numbers=new Set(['durationMinutes','publishedAt']);
function field(id:string,originalName:string,availability:'supported'|'conditional'='conditional'):PlatformField{return {id,label:labels[id]??id,type:lists.has(id)?'list':numbers.has(id)?'number':'text',originalName,availability};}
const common=['title','referenceCode','performers','tags','studio'];
const release=['releaseDate','durationMinutes'];
const credits=['director','series','label'];
const providerFields:Record<string,string[]>={
  avchecker:[...common,...release,'director','series'],r18dev:[...common,...release,...credits,'description'],
  libredmm:[...common,...release,...credits,'description'],javtrailers:[...common,...release,...credits],
  javlibrary:[...common,...release,'director'],javdb:[...common,...release,...credits],javbus:[...common,...release,...credits],
  javguru:[...common,...release,...credits,'description'],javdatabase:[...common,...release,'description'],javmost:[...common,...release,'description'],
  jav321:[...common,...release,...credits,'description'],avdanyu:['referenceCode','performers'],
  fc2:['title','referenceCode','performers','tags','studio',...release,'description'],
  '10musume':[...common,...release,'series','description'],pacopacomama:[...common,...release,'series','description'],
};
// Labels are the vocabulary displayed by each site. IDs remain stable for saved jobs.
const siteLabels:Record<string,[string,string,string]>={
  JableTV:['Models','Tags','Production company'],
  MissAV:['Actresses','Genres','Maker'],
  SupJav:['Actors','Post tags','Production company'],
  HQPorner:['Actresses','Categories','Production company'],
  JOSPorn:['Pornstars','Categories','Production company'],
  JoysPorn:['Models / pornstars','Tags','Production company'],
  RexPorn:['Pornstars','Video tags','Channel'],
  Porn00:['Stars','Categories / tags','Production company'],
  PornHD8K:['Movie actors','Movie categories','Production company'],
  FullPorner:['Pornstars','Categories / tags','Production company'],
  CzechVideo:['Story cast','Story tags','Production company'],
  JAVGuru:['Actresses / actors','Tags / genres','Studio label'],
  FullPorn:['Models','Categories','Sites'],
};
export function siteFieldLabel(site:string,field:PlatformField){
  const index=['performers','tags','studio'].indexOf(field.id);
  return siteLabels[site]?.[index]??field.label;
}
const siteNames:Record<Exclude<MetadataPlatform,'jav'>,Record<string,string>>={
  HQPorner:{performers:'actor / li.fa-star-o → actress',tags:'genre / a.tag-link → category',studio:'productionCompany (structured data)',duration:'duration / li.fa-clock-o',sourcePublicationLabel:'uploadDate / li.fa-calendar'},
  JOSPorn:{description:'description / .story_description',performers:'actor / story_description → Pornstars',tags:'genre / .contentlist → category links',studio:'productionCompany (structured data)'},
  JoysPorn:{performers:'actor / .vid_info → models, pornstars',tags:'genre / .vid_info → tags',studio:'productionCompany (structured data)',duration:'duration / .vid_info → Duration'},
  RexPorn:{performers:'actor / #info_v → pornstar',tags:'genre / #info_v → videos',studio:'productionCompany / #info_v → channel'},
  Porn00:{performers:'Stars / star-name',tags:'Categories / category-name and tags-name',studio:'productionCompany',duration:'Video info runtime',sourcePublicationLabel:'uploadDate / time'},
  PornHD8K:{performers:'Movie actors / actor',tags:'Movie categories',studio:'productionCompany',duration:'Runtime / duration',sourcePublicationLabel:'Movie date / uploadDate'},
  FullPorner:{performers:'Pornstar links / video info',tags:'Categories / tags',studio:'productionCompany',duration:'Video info runtime',sourcePublicationLabel:'Video date / uploadDate'},
  CzechVideo:{performers:'Story cast after introductory paragraph',tags:'Story tags',studio:'productionCompany',duration:'Duration in news text',sourcePublicationLabel:'Story date / time'},
  JAVGuru:{performers:'Actress and actor credits',tags:'WordPress tags',studio:'productionCompany',duration:'duration / runtime',sourcePublicationLabel:'Release Date in infometa'},
  FullPorn:{description:'description / .block-details .description',performers:'actor / .block-details → models',tags:'genre / .block-details → categories',studio:'productionCompany / .block-details → sites'},
};
export function fieldsForMetadataPlatform(platform:MetadataPlatform,providers:readonly string[]=[]):PlatformField[]{
  if(platform==='jav'){
    const fields=new Map<string,string[]>();
    for(const provider of providers)for(const id of providerFields[provider]??[]){const owners=fields.get(id)??[];owners.push(provider);fields.set(id,owners);}
    if(fields.has('releaseDate'))fields.set('releaseYear',fields.get('releaseDate')!);
    return [...fields].map(([id,owners])=>({...field(id,id==='description'?'patch.semanticDescription':common.includes(id)?'patch.'+id:'projectData.'+(id==='releaseYear'?'releaseDate → year':id)),providers:owners}));
  }
  const names=siteNames[platform];
  return [...(platform==='JAVGuru'?[field('director','Director'),field('series','Series'),field('releaseDate','Release date'),field('releaseYear','Release date / year')]:[]),field('title','name / h1 / og:title','supported'),field('description',names.description??'description / itemprop=description / meta description'),
    field('performers',names.performers),field('tags',names.tags),field('studio',names.studio),
    field('duration',names.duration??'duration / itemprop=duration'),field('durationMinutes','duration → minutes'),
    field('publishedAt','uploadDate / time → timestamp'),field('sourcePublicationLabel',names.sourcePublicationLabel??'uploadDate / time'),
    field('originalTitle','originalTitle (when source title is cleaned or shortened)')];
}
export function commonMetadataFields(platforms:readonly MetadataPlatform[],providers:readonly string[]=[]){
  if(!platforms.length)return [];
  return fieldsForMetadataPlatform(platforms[0],providers).filter(field=>platforms.every(platform=>fieldsForMetadataPlatform(platform,providers).some(candidate=>candidate.id===field.id)));
}
export function metadataPlatformForUrl(value:string):MetadataPlatform{
  try{const host=new URL(value).hostname.replace(/^(?:www|m)\./,'');return ({'hqporner.com':'HQPorner','josporn.club':'JOSPorn','joysporn.com':'JoysPorn','rexporn.pro':'RexPorn','porn00.org':'Porn00','en8.pornhd8k.me':'PornHD8K','fullporner.com':'FullPorner','czechvideo.net':'CzechVideo','jav.guru':'JAVGuru','fullporn.to':'FullPorn'} as Record<string,MetadataPlatform>)[host]??'jav';}catch{return 'jav';}
}
export function metadataPlatformForSite(site:string):MetadataPlatform{return metadataPlatformIds.includes(site as MetadataPlatform)?site as MetadataPlatform:'jav';}
export function mappingCoversSite(mapping:{platforms?:readonly string[];system:string},site:string){
  if(site==='local')site='JableTV';
  if(!metadataPlatformIds.includes(site as MetadataPlatform)&&!['JableTV','MissAV','SupJav'].includes(site))return !mapping.platforms&&mapping.system==='by-source';
  const platform=metadataPlatformForSite(site);
  return mapping.platforms?mapping.platforms.includes(platform):mapping.system==='by-source'||mapping.system===(platform==='jav'?'jav':'source');
}

export type MappingRule={source:string;target:string;platform?:MetadataPlatform|'common'};

/** A site replaces only the shared rule for the same destination. Keep previews
 * and the actual job patch in sync, including unscoped legacy snapshots. */
export function effectiveMapping<T extends MappingRule>(rules:readonly T[],platform:MetadataPlatform){
  const overridden=new Set(rules.filter(rule=>rule.platform===platform).map(rule=>rule.target));
  return rules.filter(rule=>!rule.platform||rule.platform===platform||rule.platform==='common'&&!overridden.has(rule.target));
}

/** Keep partial intersections visible under each website that supplies them. */
export function mappingSections(platforms:readonly MetadataPlatform[],providers:readonly string[]=[]){
  const shared=commonMetadataFields(platforms,providers);
  const sharedIds=new Set(shared.map(field=>field.id));
  return {shared,sites:platforms.map(platform=>{
    const fields=fieldsForMetadataPlatform(platform,providers);
    return {platform,extra:fields.filter(field=>!sharedIds.has(field.id)),shared:fields.filter(field=>sharedIds.has(field.id))};
  })};
}
