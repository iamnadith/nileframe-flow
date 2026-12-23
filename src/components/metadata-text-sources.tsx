import {Badge} from './ui/badge';

type Source={field:string;language:string;value:string;provider:string;sourceField?:string;translationStatus?:string};
export function MetadataTextSources({projectData}:{projectData?:Record<string,unknown>}){
  const raw=projectData?.textSources;
  if(!Array.isArray(raw))return null;
  const sources=raw.slice(0,60).filter((item):item is Source=>!!item&&typeof item==='object'&&typeof item.value==='string'&&typeof item.provider==='string'&&['title','semanticDescription','caption'].includes(item.field));
  const label:Record<string,string>={title:'Title',semanticDescription:'Description',caption:'Caption'};
  return <section className="flex min-w-0 flex-col gap-3" aria-label="Title and description sources">
    <div><h3 className="text-sm font-medium">Titles and descriptions</h3><p className="text-xs text-muted-foreground">Provider titles and synopses are separate. A descriptive title is still the provider’s title; missing descriptions stay unavailable.</p></div>
    {['title','semanticDescription','caption'].map(field=>{
      const values=sources.filter(source=>source.field===field),english=values.filter(source=>source.language==='en');
      return <details key={field} className="min-w-0 rounded-md border p-3"><summary className="cursor-pointer text-sm font-medium">{label[field]} <span className="font-normal text-muted-foreground">· {english.length?'English source available':'English unavailable'}</span></summary>
        <div className="mt-3 flex min-w-0 flex-col gap-3">{values.map((source,index)=><article key={index} className="flex min-w-0 flex-col gap-1 border-t pt-2"><div className="flex flex-wrap items-center gap-2"><Badge variant="outline">{source.language==='en'?'English':source.language==='ja'?'Japanese':'Original language'}</Badge><span className="text-xs text-muted-foreground">{source.provider} · {source.sourceField??field}</span></div><p className="whitespace-pre-wrap break-words text-sm">{source.value}</p><p className="text-xs text-muted-foreground">{source.translationStatus==='declared-machine'||source.translationStatus==='matches-declared-machine'?'Source-provided machine translation; review against the original':source.translationStatus==='machine-translated'?'Machine-translated from the source text; review against the original':source.translationStatus==='declared-non-machine'?'Provider declares a non-machine translation':'Translation method not declared by the source'}</p></article>)}{!values.length&&<p className="text-xs text-muted-foreground">Not supplied by the checked providers.</p>}</div>
      </details>;
    })}
  </section>;
}
