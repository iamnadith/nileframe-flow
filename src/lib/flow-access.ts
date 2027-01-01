export type DashboardMember={
  name:string;
  email:string|null;
  dashboard:string;
  connectionId:string;
  installationOwner?:boolean;
  panelMode?:'selected'|'all';
  panels:{
    id:string;installation_id:string;connection_id:string;name:string;origin:string;role:'admin'|'superadmin';enabled:1;
    verificationRequired?:boolean;
    methods?:{signIn:string[];verification:string[]}|null;
  }[];
};
export type LoginMethods={password:boolean;passkey:boolean;google:boolean;email:boolean};
export type FlowAccessStatus={initialized:boolean;authenticated:boolean;member?:DashboardMember};
export type DashboardLogin={enabled:boolean;directSignIn?:boolean;dashboard?:string;methods?:LoginMethods;flowEmailPassword?:boolean;flowGoogle?:boolean;flowPasskeys?:boolean};
