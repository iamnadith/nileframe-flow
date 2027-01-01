import type {Context} from 'hono';
import {HTTPException} from 'hono/http-exception';
import type {DashboardMember} from '../lib/flow-access';
import {boundedJson} from './security';
import type {ContextEnv} from './types';
import {workerControlRoute} from './worker-access';

type RequestContext=Context<ContextEnv>;
export function panelScope(c:RequestContext,column='panel_id'){
  const member=c.get('member');
  return member?{sql:' AND '+column+' IN (SELECT jsonb_array_elements_text(?::jsonb))',
    values:[JSON.stringify(member.panels.map(panel=>panel.id))]}:{sql:'',values:[] as string[]};
}
function denied():never{
  throw new HTTPException(403,{message:'This action is unavailable for your Dashboard account or selected panels.'});
}
function allowed(member:DashboardMember,id:unknown){
  if(!member.panels.some(panel=>panel.id===id))denied();
}
async function body(c:RequestContext){
  const value=await boundedJson(c.req.raw.clone(),98304);
  if(!value||typeof value!=='object'||Array.isArray(value))denied();
  return value as Record<string,unknown>;
}
const objects={
  jobs:'SELECT panel_id AS panel FROM jobs WHERE id=?',
  watchers:'SELECT panel_id AS panel FROM watchers WHERE id=?',
  configurations:"SELECT settings->>'panelId' AS panel FROM watcher_configurations WHERE id=?",
  profiles:'SELECT panel_id AS panel FROM metadata_mapping_profiles WHERE id=?',
};
async function requireObject(c:RequestContext,member:DashboardMember,kind:keyof typeof objects,id:string){
  const panel=await c.env.DB.prepare(objects[kind]).bind(id).first<string>('panel');
  allowed(member,panel);
}

// Explicit routes only. Neither new routes nor infrastructure controls become
// available to a Dashboard session simply by being added to the operator API.
export async function authorizeMember(c:RequestContext,member:DashboardMember){
  const method=c.req.method==='HEAD'?'GET':c.req.method;
  const path=c.req.path.slice('/api'.length);
  if(/%2f|%5c|%00/i.test(path))denied();
  const parts=path.split('/').map(value=>decodeURIComponent(value));
  const [,collection,id,action]=parts;
  if(member.installationOwner===true&&workerControlRoute(method,path))return;
  if(method==='GET'&&path==='/member/workers/status')return;
  if(method==='POST'&&path==='/account/profile')return;
  if(method==='GET'&&path==='/account/auth'||method==='POST'&&['/account/password/start','/account/password/complete'].includes(path))return;
  if(method==='POST'&&['/account/authenticator/email','/account/authenticator/setup','/account/authenticator/enable','/account/authenticator/disable'].includes(path))return;
  if(method==='GET'&&path==='/account/passkeys'||method==='POST'&&['/account/passkeys/email','/account/passkeys/register/options','/account/passkeys/register/verify','/account/passkeys/remove'].includes(path))return;
  if(method==='GET'&&['/overview','/connections','/jobs','/watchers','/watcher-configurations','/library/videos',
    '/browse/catalog','/browse/runner'].includes(path)){
    if(c.req.query('configurationId'))denied();
    return;
  }
  if(method==='GET'&&['/metadata-mappings','/metadata-mappings/options'].includes(path)){
    allowed(member,c.req.query('panelId'));return;
  }
  if(method==='GET'&&/^\/browse\/pages\/[^/]+$/.test(path))return;
  if(method==='POST'&&['/browse/pages','/browse/categories','/browse/quality','/browse/details'].includes(path))return;
  if(method==='POST'&&path==='/jobs/retry-dashboard-blocked')return;
  if(method==='POST'&&path==='/browse/runner'){
    if(c.req.raw.body&&(await body(c)).desktop)denied();
    return;
  }
  if(collection==='connections'&&id===member.connectionId&&(
    method==='DELETE'&&parts.length===3||method==='POST'&&parts.length===4&&action==='sync'))return;
  if(collection==='panels'&&parts.length===4&&(method==='POST'&&action==='authorize'||
    ['GET','PUT'].includes(method)&&action==='metadata-groups')){
    allowed(member,id);return;
  }
  if(method==='POST'&&['/jobs','/uploads','/browse/transfers','/metadata-mappings','/watchers','/watcher-configurations'].includes(path)){
    const input=await body(c);
    allowed(member,input.panelId);
    if(input.configurationId)denied();
    if(input.adoptWatcherId)await requireObject(c,member,'watchers',String(input.adoptWatcherId));
    return;
  }
  if(collection==='metadata-mappings'&&id&&(
    parts.length===3&&['GET','PUT','DELETE'].includes(method)||
    parts.length===4&&action==='default'&&method==='PUT')){
    await requireObject(c,member,'profiles',id);
    if(method==='PUT')allowed(member,(await body(c)).panelId);
    return;
  }
  if(collection==='watcher-configurations'&&id&&(method==='PUT'&&parts.length===3||
    method==='POST'&&parts.length===4&&action==='control')){
    await requireObject(c,member,'configurations',id);
    if(method==='PUT')allowed(member,(await body(c)).panelId);
    return;
  }
  if(collection==='watchers'&&id&&parts.length===4&&(
    method==='PUT'&&action==='metadata-mapping'||method==='POST'&&action==='control')){
    await requireObject(c,member,'watchers',id);return;
  }
  if(collection==='uploads'&&id&&method==='POST'&&parts.length===4&&['parts','completion','progress'].includes(action)){
    await requireObject(c,member,'jobs',id);return;
  }
  if(collection==='jobs'&&id){
    const suffix=parts.slice(3).join('/');
    if(method==='GET'&&['','metadata','metadata-mapping'].includes(suffix)||
      method==='PUT'&&suffix==='metadata-mapping'||method==='POST'&&[
        'reference-code','metadata/enrich','metadata/approve','sync-metadata','control',
      ].includes(suffix)){
      await requireObject(c,member,'jobs',id);return;
    }
  }
  denied();
}
