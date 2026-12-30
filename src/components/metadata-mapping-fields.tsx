'use client';

import {useState} from 'react';
import {ArrowRight,Plus,X} from 'lucide-react';
import {type MappingRule,type MetadataPlatform,type PlatformField,siteFieldLabel} from '@/lib/metadata-platforms';
import {acceptsField,siteName,type MappingOptions} from '@/lib/mapping-editor';
import {Button} from './ui/button';
import {Select,SelectContent,SelectGroup,SelectItem,SelectLabel,SelectTrigger,SelectValue} from './ui/select';

export type ScopedFields={
  rules:MappingRule[];onChange:(rules:MappingRule[])=>void;options:MappingOptions;
  scope:'common'|MetadataPlatform;platforms:MetadataPlatform[];disabled:boolean;providers:string[];
};

function MappingField({field,scope,rules,options,onChange,platforms,disabled,providers}:ScopedFields&{field:PlatformField}){
  const [adding,setAdding]=useState(false);
  const local=rules.filter(row=>row.platform===scope);
  const selected=local.filter(row=>row.source===field.id);
  const common=scope==='common'?[]:rules.filter(row=>row.platform==='common');
  const inherited=common.filter(row=>row.source===field.id&&!local.some(other=>other.target===row.target));
  const site=scope==='common'?(platforms.length===1?platforms[0]:''):scope;
  const name=site?siteFieldLabel(site,field):field.label;
  const scopeName=scope==='common'?'':siteName(scope)+' ';
  const labels=[...new Set(platforms.map(id=>siteFieldLabel(id,field)))];
  const available=options.targets.filter(target=>acceptsField(field,target)&&!local.some(row=>row.target===target.id));
  const entries:Array<MappingRule|undefined>=selected.length?[...selected,...(adding?[undefined]:[])]:[undefined];
  const targetName=(id:string)=>options.targets.find(item=>item.id===id)?.label??id;
  const original=site?field.originalName:labels.length>1||labels[0]!==field.label?labels.join(' · '):'';
  const conditional=field.providers&&field.providers.length<providers.length?field.providers.map(id=>options.providers.find(option=>option.id===id)?.label??id).join(', '):null;
  function setTarget(previous:MappingRule|undefined,target:string){
    if(disabled||!target)return;
    const row={source:field.id,target,platform:scope};
    onChange(previous?rules.map(rule=>rule===previous?row:rule):[...rules,row]);
    setAdding(false);
  }
  return <div className="grid min-w-0 items-center gap-2 py-3 first:pt-0 last:pb-0 @xl/workspace:grid-cols-[minmax(0,1fr)_1rem_minmax(0,1.35fr)] @xl/workspace:gap-4">
    <div className="flex min-w-0 flex-col gap-1 text-sm wrap-anywhere">
      <span className="font-medium">{name}</span>
      {original&&original!==name&&<span className="text-xs text-muted-foreground">{original}</span>}
      {conditional&&<span className="text-xs text-muted-foreground">From {conditional}</span>}
      {inherited.length>0&&<span className="text-xs text-muted-foreground">Shared → {inherited.map(row=>targetName(row.target)).join(', ')}</span>}
    </div>
    <ArrowRight className="hidden size-4 text-muted-foreground @xl/workspace:block" aria-hidden/>
    <div className="flex min-w-0 flex-col gap-2">
      {entries.map((entry,index)=>{
        const override=common.find(row=>row.target===entry?.target);
        const ariaName=scopeName+name+(index?' '+(index+1):'');
        return <div key={index} className="flex min-w-0 flex-col gap-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <Select value={entry?.target??''} disabled={disabled} onValueChange={value=>setTarget(entry,value)}>
              <SelectTrigger aria-label={'Map '+ariaName} className="min-w-0 flex-1 [&_[data-slot=select-value]]:truncate">
                <SelectValue placeholder={available.length?inherited.length?'Override or add field':entry||adding?'Choose another field':'Unmapped':'No compatible field'}/>
              </SelectTrigger>
              <SelectContent position="popper" align="start" collisionPadding={12} className="w-(--radix-select-trigger-width) min-w-0">
                {[false,true].map(group=>{
                  const targets=options.targets.filter(item=>item.id.startsWith('group:')===group);
                  return targets.length?<SelectGroup key={String(group)}>
                    <SelectLabel>{group?'Library groups':'Panel fields'}</SelectLabel>
                    {targets.map(target=>{
                      const existing=local.find(row=>row.target===target.id&&row!==entry);
                      const reason=existing?'Already mapped':!acceptsField(field,target)?'Requires '+target.type:common.some(row=>row.target===target.id)?'Override shared':'';
                      return <SelectItem key={target.id} value={target.id} disabled={!!existing||!acceptsField(field,target)} className="whitespace-normal wrap-anywhere">
                        {target.label}{reason&&<span className="ml-1 text-xs text-muted-foreground">· {reason}</span>}
                      </SelectItem>;
                    })}
                  </SelectGroup>:null;
                })}
              </SelectContent>
            </Select>
            {(entry||adding)&&<Button type="button" variant="ghost" size="icon-sm" disabled={disabled} aria-label={'Remove '+ariaName} onClick={()=>{if(entry)onChange(rules.filter(row=>row!==entry));setAdding(false);}}><X/></Button>}
            {!!entry&&!adding&&index===entries.length-1&&available.length>0&&<Button type="button" variant="outline" size="icon-sm" disabled={disabled} aria-label={'Add destination for '+ariaName} onClick={()=>setAdding(true)}><Plus/></Button>}
          </div>
          {override&&<p className="text-xs text-muted-foreground">Overrides shared {override.source} for {scopeName.trim()}</p>}
        </div>;
      })}
    </div>
  </div>;
}

export function MappingFields({fields,...props}:ScopedFields&{fields:PlatformField[]}){
  return <div className="min-w-0 divide-y">{fields.map(field=><MappingField key={field.id} field={field} {...props}/>)}</div>;
}
