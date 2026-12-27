import {ExternalLink} from 'lucide-react';
import {Badge} from './ui/badge';
import {Table,TableBody,TableCell,TableHead,TableHeader,TableRow} from './ui/table';

type CastSource={provider:string;sourceId?:string;sourceUrl?:string;referenceCode?:string;fetchedAt?:string};
type CastNameVariant={value:string;language?:string;script?:string;preferred?:boolean;source?:CastSource};
type CastMember={name:string;originalNames:string[];aliases:string[];nameVariants:CastNameVariant[];englishAvailable:boolean;sources:CastSource[];nameProvenance?:CastSource};
const providerHosts:Record<string,string>={fc2:'adult.contents.fc2.com','10musume':'10musume.com',pacopacomama:'pacopacomama.com',avdanyu:'avdanyuwiki.com',jav321:'jav321.com',wikidata:'wikidata.org',avchecker:'av-checker.com',releaseindex:'releaseindex.app',javdatabase:'javdatabase.com',javmost:'javmost.ws',javguru:'jav.guru',r18dev:'r18.dev',libredmm:'libredmm.com',javtrailers:'javtrailers.com',javlibrary:'javlibrary.com',javdb:'javdb.com',javbus:'javbus.com',manual:'manual'};
const record=(value:unknown):Record<string,unknown>|null=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:null;
const string=(value:unknown):string|null=>typeof value==='string'&&value.trim()?value.trim():null;
const strings=(value:unknown):string[]=>Array.isArray(value)?value.map(string).filter((item):item is string=>item!==null):[];
function source(value:unknown):CastSource|null{
  const item=record(value),provider=string(item?.provider)?.toLowerCase();
  if(!provider||!providerHosts[provider])return null;
  return {provider,sourceId:string(item?.sourceId)??undefined,sourceUrl:string(item?.sourceUrl)??undefined,referenceCode:string(item?.referenceCode)??undefined,fetchedAt:string(item?.fetchedAt)??undefined};
}
function trustedUrl(item:CastSource):string|null{
  if(!item.sourceUrl)return null;
  try{const url=new URL(item.sourceUrl),allowed=providerHosts[item.provider];return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&(url.hostname===allowed||url.hostname==='www.'+allowed||item.provider==='jav321'&&url.hostname==='jp.jav321.com')?url.toString():null;}catch{return null;}
}
function members(value:unknown):CastMember[]{
  if(!Array.isArray(value))return [];
  return value.slice(0,1024).flatMap(item=>{
    const row=record(item),name=string(row?.name);
    if(!row||!name)return [];
    const sources=Array.isArray(row.sources)?row.sources.map(source).filter((entry):entry is CastSource=>entry!==null):[];
    const nameVariants=Array.isArray(row.nameVariants)?row.nameVariants.slice(0,128).flatMap(value=>{
      const variant=record(value),valueName=string(variant?.value);
      if(!variant||!valueName)return [];
      return [{value:valueName,language:string(variant.language)??undefined,script:string(variant.script)??undefined,
        preferred:variant.preferred===true,source:source(variant.source)??undefined}];
    }):[];
    return [{name,originalNames:strings(row.originalNames),aliases:strings(row.aliases),nameVariants,englishAvailable:row.englishAvailable===true,sources,nameProvenance:source(row.nameProvenance)??undefined}];
  });
}
function link(item:CastSource,label:string){
  const href=trustedUrl(item);
  return href?<a className="inline-flex max-w-full items-center gap-1 break-all text-primary underline-offset-4 hover:underline [&_svg]:size-3" href={href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{label}<ExternalLink aria-hidden="true"/></a>:null;
}

export function MetadataCast({projectData}:{projectData?:Record<string,unknown>}){
  const project=record(projectData),cast=members(project?.cast);
  const unresolved=members(project?.unresolvedCastCredits);
  const unidentifiedRaw=project?.unidentifiedCastCredits;
  const unidentified=(Array.isArray(unidentifiedRaw)?unidentifiedRaw:[]).slice(0,1024).flatMap(value=>{const row=record(value),marker=string(row?.marker);return marker?[{marker:marker.slice(0,80),gender:row?.gender==='male'?'Male':row?.gender==='female'?'Female':'Unspecified',proof:source(row?.provenance)}]:[];});
  const titleDisplay=record(project?.titleDisplay),fullTitle=titleDisplay?.method==='source-excerpt'||titleDisplay?.method==='panel-preview'?string(titleDisplay.fullTitle):null;
  const sourceTitle=fullTitle?<details className="rounded-md border p-3"><summary className="cursor-pointer text-xs font-medium">Full provider title</summary><p className="mt-2 break-words text-sm">{fullTitle}</p><p className="mt-2 text-xs text-muted-foreground">The display title is a shortened excerpt of this source title.</p></details>:null;
  if(!cast.length&&!unresolved.length&&!unidentified.length)return sourceTitle;
  const summary=record(project?.castSummary),needsReview=summary?.needsIdentityReview===true||cast.length>128;
  const cleanup=record(project?.titleCleanup),originalTitle=string(cleanup?.originalTitle),removedNames=strings(cleanup?.removedNames),method=string(cleanup?.method);
  const englishCount=cast.filter(person=>person.englishAvailable).length;
  return <section className="flex min-w-0 flex-col gap-2" aria-label="Cast">
    {cast.length>0&&<details className="min-w-0 rounded-md border">
      <summary className="cursor-pointer px-3 py-3 text-sm font-medium">Cast <span className="font-normal text-muted-foreground">({cast.length})</span><span className="ml-3 text-xs font-normal text-muted-foreground">{englishCount} English / {cast.length-englishCount} original</span></summary>
      <div className="min-w-0 border-t">
        {needsReview&&<p className="border-b bg-muted/30 px-3 py-2 text-xs text-muted-foreground">Some performer identities may need review{cast.length>128?'; this title has more than 128 credited performers':''}.</p>}
        <div className="hidden min-w-0 overflow-hidden xl:block"><Table><TableHeader><TableRow><TableHead>Performer</TableHead><TableHead>Name status</TableHead><TableHead>Sources</TableHead></TableRow></TableHeader><TableBody>{cast.map((person,index)=>{
          const originals=[...new Set([...person.originalNames,...person.aliases])].filter(value=>value.normalize('NFKC').toLocaleLowerCase()!==person.name.normalize('NFKC').toLocaleLowerCase());
          const nameSource=person.nameProvenance?link(person.nameProvenance,'Name source'):null;
          return <TableRow key={index}>
          <TableCell className="min-w-36 max-w-72 whitespace-normal align-top"><p className="break-words font-medium">{person.name}</p>{originals.length>0&&<details className="mt-1"><summary className="cursor-pointer text-xs text-muted-foreground">Original names and aliases</summary><p className="mt-2 break-words text-xs text-muted-foreground">{originals.join(', ')}</p></details>}{person.nameVariants.length>0&&<details className="mt-1"><summary className="cursor-pointer text-xs text-muted-foreground">Language variants ({person.nameVariants.length})</summary><ul className="mt-2 space-y-1 text-xs text-muted-foreground">{person.nameVariants.map((variant,variantIndex)=><li key={variantIndex} className="break-words">{variant.value}{variant.language&&<span> · {variant.language}</span>}{variant.preferred&&<span> · preferred</span>}{variant.source&&<span> · {variant.source.provider}</span>}</li>)}</ul></details>}</TableCell>
            <TableCell className="align-top">{person.englishAvailable?<Badge variant="secondary">English name</Badge>:<span className="text-xs text-muted-foreground">English name pending</span>}</TableCell>
            <TableCell className="min-w-36 max-w-60 whitespace-normal align-top"><div className="flex flex-col items-start gap-2 text-xs">{person.sources.map((item,sourceIndex)=><div key={sourceIndex} className="min-w-0 max-w-full">{link(item,item.provider)??<span className="text-muted-foreground">{item.provider}</span>}{item.sourceId&&<p className="mt-0.5 break-all font-mono text-muted-foreground">{item.sourceId}</p>}{item.referenceCode&&<p className="mt-0.5 text-muted-foreground">{item.referenceCode}</p>}</div>)}{nameSource}{!person.sources.length&&!nameSource&&<span className="text-muted-foreground">No source identity supplied</span>}</div></TableCell>
          </TableRow>;
        })}</TableBody></Table></div>
        <div className="flex min-w-0 flex-col divide-y xl:hidden">{cast.map((person,index)=>{const originals=[...new Set([...person.originalNames,...person.aliases])].filter(value=>value.normalize('NFKC').toLocaleLowerCase()!==person.name.normalize('NFKC').toLocaleLowerCase()),nameSource=person.nameProvenance?link(person.nameProvenance,'Name source'):null;return <article key={'mobile-'+index} className="flex min-w-0 flex-col gap-2 p-3"><div className="flex flex-wrap items-center justify-between gap-2"><p className="min-w-0 break-words text-sm font-medium">{person.name}</p>{person.englishAvailable?<Badge variant="secondary">English name</Badge>:<span className="text-xs text-muted-foreground">English name pending</span>}</div>{originals.length>0&&<details className="text-xs"><summary className="cursor-pointer text-muted-foreground">Original names and aliases</summary><p className="mt-1 break-words">{originals.join(', ')}</p></details>}{person.nameVariants.length>0&&<details className="text-xs"><summary className="cursor-pointer text-muted-foreground">Language variants ({person.nameVariants.length})</summary><ul className="mt-1 space-y-1">{person.nameVariants.map((variant,variantIndex)=><li key={variantIndex} className="break-words">{variant.value}{variant.language&&<span> · {variant.language}</span>}{variant.preferred&&<span> · preferred</span>}{variant.source&&<span> · {variant.source.provider}</span>}</li>)}</ul></details>}<div className="flex min-w-0 flex-col gap-1 border-t pt-2 text-xs">{person.sources.map((item,sourceIndex)=><div key={sourceIndex} className="min-w-0 break-words">{link(item,item.provider)??<span>{item.provider}</span>}{item.sourceId&&<p className="break-all font-mono text-muted-foreground">Source ID: {item.sourceId}</p>}{item.referenceCode&&<p className="break-all text-muted-foreground">Release: {item.referenceCode}</p>}</div>)}{nameSource}{!person.sources.length&&!nameSource&&<span className="text-muted-foreground">No source identity supplied</span>}</div></article>})}</div>
      </div>
    </details>}
    {!cast.length&&<p className="text-xs text-muted-foreground">No confirmed cast. Unmatched source credits below still need identity verification.</p>}
    {sourceTitle}
    {unidentified.length>0&&<details className="rounded-md border p-3"><summary className="cursor-pointer text-xs font-medium">Unnamed source credits</summary><p className="mt-2 text-xs text-muted-foreground">The source lists unnamed or amateur credits. These entries are not names and do not establish how many people are missing.</p><ul className="mt-2 flex flex-col gap-2 text-xs">{unidentified.map((entry,index)=><li key={index}>{entry.gender}: {entry.marker}{entry.proof&&<span className="ml-2">{link(entry.proof,entry.proof.provider)}</span>}</li>)}</ul></details>}
      {unresolved.length>0&&<details className="rounded-md border p-3"><summary className="cursor-pointer text-xs font-medium">Credits awaiting identity match ({unresolved.length})</summary><p className="mt-2 text-xs text-muted-foreground">These source-backed names remain part of this release’s synced cast. Flow has not linked them to a cross-release performer identity yet.</p><ul className="mt-2 flex flex-col gap-2 text-sm">{unresolved.map((person,index)=><li key={index}>{person.name} <span className="text-xs text-muted-foreground">{person.sources.map(source=>source.provider).join(', ')}</span></li>)}</ul></details>}
    {originalTitle&&removedNames.length>0&&<p className="break-words text-xs text-muted-foreground">Title cleanup removed {removedNames.join(', ')} from &ldquo;{originalTitle}&rdquo;{method?' ('+method.replaceAll('_',' ')+')':''}.</p>}
  </section>;
}
