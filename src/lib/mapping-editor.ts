import {sourceCatalog} from './source-catalog';
import {
  fieldsForMetadataPlatform,mappingCoversSite,metadataPlatforms,metadataPlatformForSite,
  type MetadataPlatform,type MappingRule,type PlatformField,
} from './metadata-platforms';

export type MetadataMappingProfile={
  id:string;name:string;panelId:string;revision:number;defaultSites?:string[];
  system:'jav'|'source'|'by-source';providers:string[];contentType?:'porn';
  platforms?:MetadataPlatform[];platformMode?:'all'|'selected';mappings:MappingRule[];groupCatalogRevision:number|null;
};
export type MappingOption={id:string;label:string;type?:string};
export type MappingOptions={
  targets:MappingOption[];providers:MappingOption[];groupCatalogRevision:number|null;
  warnings?:string[];unavailableTargets?:{id:string;reason:string}[];
};

export const mappingSites=[...sourceCatalog.map(({id,name})=>({id,name})),{id:'local',name:'Local files'}];
export const sourcePlatforms=metadataPlatforms.filter(item=>item.id!=='jav');
export const siteName=(id:string)=>mappingSites.find(site=>site.id===id)?.name??metadataPlatforms.find(p=>p.id===id)?.label??id;
export function coveredSites(profile:Pick<MetadataMappingProfile,'system'|'platforms'>){
  return mappingSites.filter(site=>mappingCoversSite(profile,site.id));
}
export function assignedProfile(profiles:MetadataMappingProfile[],site:string){
  const compatible=profiles.filter(profile=>mappingCoversSite(profile,site));
  return compatible.find(profile=>profile.defaultSites?.includes(site))??(compatible.length===1?compatible[0]:undefined);
}
export function selectedProfile(profiles:MetadataMappingProfile[],site:string,id?:string){
  const compatible=profiles.filter(profile=>mappingCoversSite(profile,site));
  return (id?compatible.find(profile=>profile.id===id):undefined)??assignedProfile(compatible,site);
}
export function mappingLink(panelId:string,site?:string,id?:string){
  const query=new URLSearchParams();
  if(panelId)query.set('panel',panelId);
  if(site)query.set('site',site);
  if(id)query.set('mapping',id);
  return '/mappings'+(query.size?'?'+query.toString():'');
}
export function acceptsField(field:PlatformField,target:MappingOption){
  return target.id.startsWith('group:')||target.type===field.type;
}

/** When a shared field isn't provided by a newly added site, keep the rule
 * only where it works. Never replace existing, intentional overrides. Leave
 * unsupported drafts intact so the author can restore or remove them. */
export function scopeRules(rules:MappingRule[],platforms:MetadataPlatform[],providers:string[]){
  const fields=new Map(platforms.map(id=>[id,new Set(fieldsForMetadataPlatform(id,providers).map(field=>field.id))]));
  return rules.flatMap((row):MappingRule[]=>{
    if(row.platform&&row.platform!=='common')return [row];
    const applicable=platforms.filter(id=>fields.get(id)?.has(row.source));
    if(applicable.length===platforms.length||!applicable.length)return [{...row,platform:'common'}];
    const destinations=applicable.filter(id=>!rules.some(other=>other.platform===id&&other.target===row.target));
    return destinations.length?destinations.map(platform=>({...row,platform})):[{...row,platform:'common'}];
  });
}
export function unsupportedReason(row:MappingRule,platforms:MetadataPlatform[],providers:string[],targets:MappingOption[]){
  const owners=row.platform&&row.platform!=='common'?[row.platform]:platforms;
  if(!owners.length||owners.some(platform=>!platforms.includes(platform)))return 'Website removed from selection';
  const fields=owners.map(platform=>fieldsForMetadataPlatform(platform,providers).find(f=>f.id===row.source));
  const field=fields[0];
  if(!field||fields.some(item=>!item))return 'Unavailable from the selected sources';
  const target=targets.find(item=>item.id===row.target);
  if(!target)return 'Destination unavailable';
  return acceptsField(field,target)?null:'Incompatible destination';
}
export function nextMapSite(profile:MetadataMappingProfile,previous:string){
  const sites=coveredSites(profile);
  if(sites.some(site=>site.id===previous))return previous;
  return sites.length===1?sites[0].id:'';
}
export function initialPlatforms(profile:MetadataMappingProfile|null,site:string):MetadataPlatform[]{
  if(profile?.platforms)return profile.platforms;
  if(profile?.system==='source')return sourcePlatforms.map(item=>item.id);
  if(profile?.system==='jav')return ['jav'];
  return site?[metadataPlatformForSite(site)]:[];
}
