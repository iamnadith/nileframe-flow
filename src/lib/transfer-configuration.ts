export type TransferConfigurationSettings={
  sites:string[];siteMode:'selected'|'ask';quality:string;panelIds:string[];
  metadataMappingIds?:Record<string,string>;
  metadataMappingIdsBySite?:Record<string,Record<string,string>>;
  sourceTargets?:Record<string,{categoryMode:'all'|'selected';categories:string[]}>;
};
export type TransferConfiguration={id:string;name:string;revision:number;created_at:number;updated_at:number;
  settings:TransferConfigurationSettings;jobIds:string[]};

/** Exact provider identity, independent of titles, releases or metadata aliases. */
export function configurationSourceSite(value:string):string|undefined{
  let host:string;
  try{const url=new URL(value);if(url.protocol!=='https:'||url.username||url.password||url.port)return undefined;host=url.hostname.toLowerCase().replace(/^www[.]/,'');}catch{return undefined;}
  if(['jable.tv','fs1.app','jablet.com','jablet.tv'].includes(host))return 'JableTV';
  if(['missav.ws','missav.ai','missav.live','missav123.com'].includes(host))return 'MissAV';
  return ({'supjav.com':'SupJav',
    'hqporner.com':'HQPorner','m.hqporner.com':'HQPorner','josporn.club':'JOSPorn',
    'joysporn.com':'JoysPorn','rexporn.pro':'RexPorn','porn00.org':'Porn00','en8.pornhd8k.me':'PornHD8K','fullporner.com':'FullPorner','czechvideo.net':'CzechVideo','jav.guru':'JAVGuru','fullporn.to':'FullPorn'} as Record<string,string>)[host];
}

export function configurationPresetId(settings:TransferConfigurationSettings,panelId:string,site?:string):string|undefined{
  return (site?settings.metadataMappingIdsBySite?.[site]?.[panelId]:undefined)??settings.metadataMappingIds?.[panelId];
}
