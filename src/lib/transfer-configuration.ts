export type TransferConfiguration={id:string;name:string;revision:number;created_at:number;updated_at:number;
  settings:{sites:string[];siteMode:'selected'|'ask';quality:string;panelIds:string[];metadataMappingIds?:Record<string,string>};jobIds:string[]};
