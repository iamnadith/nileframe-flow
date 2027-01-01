import {pollRevision,pollRows} from './polling';
import {transferDeletionRoutes} from './transfer-deletions';
import {desktopRoutes} from './chrome-desktops';
import {verificationRoutes,verificationWorkerRoutes} from './browser-verification';
import {memberWatcherFields,watcherConfigurationRoutes,watcherMutation} from './watcher-configurations';
import {metadataMappingRoutes,metadataMappingSnapshot} from './metadata-mappings';
import {metadataJobMappingRoutes} from './metadata-job-mapping';
import {transferConfigurationRoutes} from './transfer-configurations';
import {transferList} from './transfer-list';
import {metadataScopeHeader,metadataClaimableSql,metadataClaimableTimes,metadataPublicStatusSql} from './metadata-scope';
import {workerTransferDue} from './jobs';
import { Hono } from 'hono';
import { operator } from './operator';
import {currentSession} from './sessions';
import {finishDashboardLogin,loginOptions,startDashboardLogin} from './dashboard-login';
import {flowEmailAuthRoutes} from './flow-email-auth';
import {flowGoogleRoutes} from './flow-google';
import {connectionReplacement,revokeConnectionToken,sessionMember} from './dashboard-access';
import {authorizeMember,panelScope} from './member-routes';
import { HTTPException } from 'hono/http-exception';
import { z, ZodError } from 'zod';
import type { ContextEnv } from './types';
import { boundedJson, digest, externalJson, now, random, seal } from './security';
import { DashboardAuthorizationError,destination, getSettings, getSettingsRecord, saveSettings, settingsInput, syncPanels, workerPanelEnabled } from './connections';
import {resumeConnectionJobs,resumePanelJobs} from './connection-recovery';
import { appendEvent, checkpoint, checkpointInput, claimJob, controlJob, createJob, jobInput, requireClaim,publicJob } from './jobs';
import {localAdmin,localConnect} from './local-hosted';
import {memberWorkerStatusRoutes,serverWorkerRoutes} from './server-workers';
import { githubRoutes, exchangeRunner } from './github';
import { uploadRoutes } from './uploads';
import {browseRoutes,browseWorkerRoutes} from './browse';
import {isHosted,admittedBrowseRunSql,admittedServerBrowseSql} from './browse-admission';
import { metadataRoutes, workerTasks } from './tasks';
import {metadataLibraryRoutes} from './metadata-library';
import {maintain} from './maintenance';
import {DatabaseConnectionError,DatabaseTimeoutError} from './database';
import {browseRuntimeRoutes} from './browse-runtime';
import {panelGroupRoutes} from './panel-groups';
import {metadataRetryLimit} from './metadata-policy';
import {metadataPreferenceRoutes} from './metadata-preferences';
import {sourceCatalog} from '../lib/source-catalog';
import {desiredWorkerVersion} from './github-provisioning';
import {sourcePerformerSlug} from '../lib/source-performer';
import {sourceProtocolHeader,sourceTransferCompatibleSql,sourceMetadataCompatibleSql,sourceScanCompatibleSql} from './source-protocol';
export {maintain} from './maintenance';

const app=new Hono<ContextEnv>();
app.use('/api/*',async(c,next)=>{ await next(); c.header('Cache-Control','no-store'); c.header('X-Content-Type-Options','nosniff'); c.header('Referrer-Policy','no-referrer'); });
app.onError((error,c)=>{
  if(error instanceof DashboardAuthorizationError)return c.json({error:error.message,code:error.code},409);
  if(error instanceof DatabaseConnectionError){
    console.warn('Flow database connection interrupted',{path:c.req.path,code:error.databaseCode});
    c.header('X-Flow-Read-Retry','1');
    return c.json({error:'The database connection was interrupted. Flow is reconnecting; retry shortly.',code:'database_connection_interrupted'},503);
  }
  if(error instanceof DatabaseTimeoutError){c.header('X-Flow-Read-Retry','timeout');return c.json({error:'The database is busy or its connection stalled. Retry shortly.'},503);}
  if(error instanceof HTTPException) return c.json({error:error.message},error.status);
  if(error instanceof ZodError) return c.json({error:'Invalid request.',fields:error.issues.map(i=>({path:i.path.join('.'),message:i.message}))},400);
  const code=(error as {code?:unknown}).code;
  console.warn('Flow request failed',{path:c.req.path,name:error.name,...(typeof code==='string'&&/^[A-Z0-9_]{3,40}$/.test(code)?{code}:{})});
  return c.json({error:'The operation could not be completed. Retry after checking the connection.'},503);
});
app.use('/api/*',async(c,next)=>{
  const path=c.req.path;
  if(path==='/api/health') return next();
  if(!['GET','HEAD'].includes(c.req.method) && !path.startsWith('/api/worker/') && c.req.header('origin')!==new URL(c.env.PUBLIC_ORIGIN).origin)
    throw new HTTPException(403,{message:'Use this Flow dashboard to make changes.'});
  if(path.startsWith('/api/worker/'))return next();
  // Keep a reset from racing an already authenticated mutation or an OAuth
  // callback waiting on a remote server. Ordinary reads do not write leases.
  const changing=(!['GET','HEAD'].includes(c.req.method)&&path!=='/api/settings/reset')||path.endsWith('/callback');
  const operation=changing?crypto.randomUUID():null;
  if(operation)await c.env.DB.prepare('INSERT INTO flow_operations(id,expires_at) VALUES(?,?)').bind(operation,now()+300).run();
  try{
    if(path==='/api/auth/passkey/options'||path==='/api/auth/passkey/verify'||path==='/api/auth/password/options'||path==='/api/auth/password/resend')return await next();
    if(path==='/api/auth/google/start'||path==='/api/auth/google/callback'||path==='/api/auth/callback/google')return await next();
    if(['/api/setup','/api/login','/api/auth/status','/api/auth/options','/api/auth/dashboard','/api/auth/password/start','/api/auth/password/verify','/api/auth/password/complete'].includes(path))return await next();
    if(path==='/api/connect/callback'&&c.req.method==='GET'&&/^f_.{43}$/.test(c.req.query('state')??''))
      return await finishDashboardLogin(c);
    const session=await currentSession(c);
    if(!session){c.header('X-Flow-Session','expired');return c.json({error:'Sign in to Flow.'},401);}
    c.set('session',session.hash);
    if(session.dashboard_connection!==null&&path!=='/api/logout'){
      const member=await sessionMember(c.env,session);
      if(member){
        c.set('member',member);
        await authorizeMember(c,member);
      }else{
        const connectionId=session.dashboard_connection;
        const recoveryRead=['GET','HEAD'].includes(c.req.method)&&['/api/settings','/api/connections','/api/connect/start'].includes(path);
        const ownRemoval=c.req.method==='DELETE'&&path==='/api/connections/'+connectionId;
        if(!recoveryRead&&!ownRemoval){c.header('X-Flow-Session','expired');return c.json({error:'Dashboard access has changed. Reconnect or remove this Dashboard connection.'},401);}
        c.set('staleDashboardConnection',connectionId);
      }
    }
    await next();
  }finally{if(operation){
    try{await c.env.DB.prepare('DELETE FROM flow_operations WHERE id=?').bind(operation).run();}
    catch{console.warn('Flow operation cleanup deferred; its safety lease expires automatically.',{path});}
  }}
});
app.get('/api/auth/options',loginOptions);
app.post('/api/auth/dashboard',startDashboardLogin);
app.route('/api',operator);
app.route('/api',flowEmailAuthRoutes);
app.route('/api',flowGoogleRoutes);
app.route('/api',watcherConfigurationRoutes);
app.route('/api',transferDeletionRoutes);
app.get('/api/health',async c=>{
  await c.env.DB.prepare('SELECT 1 AS ready').first();
  return c.json({name:'Nileframe Flow',version:1,release:'source-page-metadata-v1',status:'ok',database:'ready',workerVersion:desiredWorkerVersion(c.env)});
});
app.route('/api/github',githubRoutes);
app.route('/api/server-workers',serverWorkerRoutes);
app.route('/api',memberWorkerStatusRoutes);
app.route('/api/server-workers',localAdmin);
app.route('/api/worker/local',localConnect);
app.route('/api',browseRoutes);
app.route('/api',verificationRoutes);
app.route('/api',desktopRoutes);
app.route('/api',transferConfigurationRoutes);
app.route('/api',browseRuntimeRoutes);
app.route('/api',panelGroupRoutes);
app.route('/api',metadataMappingRoutes);
app.route('/api',metadataJobMappingRoutes);
app.route('/api',metadataRoutes);
app.route('/api',metadataPreferenceRoutes);
app.route('/api',metadataLibraryRoutes);
app.route('/api',uploadRoutes);
app.post('/api/worker/exchange',async c=>c.json(await exchangeRunner(c.env,await boundedJson(c.req.raw))));
app.get('/api/settings',async c=>{ const settings=await getSettings(c.env); return c.json({dashboard:settings?.dashboard??'',configuredByEnvironment:!!c.env.NILEFRAME_DASHBOARD_URL,clientId:settings?.clientId??'',hasSecret:!!settings?.clientSecret,callbackUrl:c.env.PUBLIC_ORIGIN+'/api/connect/callback'}); });
app.put('/api/settings',async c=>{ await saveSettings(c.env,settingsInput.parse(await boundedJson(c.req.raw))); return c.json({ok:true}); });
const dashboardScopes=(mediaDelete:boolean)=>'profile email panels:read media:upload media:metadata offline_access'+(mediaDelete?' media:delete':'');
app.get('/api/connect/start',async c=>{
  const permission=c.req.queries('permission')??[];
  if(permission.length>1||permission.length&&permission[0]!=='media-delete')throw new HTTPException(400,{message:'Unknown Dashboard permission.'});
  const mediaDelete=permission[0]==='media-delete';
  const settings=await getSettings(c.env); if(!settings) throw new HTTPException(409,{message:'Configure the Nileframe client first.'});
  const discovery=await externalJson(settings.dashboard+'/.well-known/oauth-authorization-server');
  if(discovery.issuer!==settings.dashboard || discovery.token_endpoint!==settings.dashboard+'/api/v1/oauth/token') throw new HTTPException(409,{message:'The dashboard discovery issuer does not match.'});
  const state=random(),verifier=random(),enrollment=mediaDelete||!settings.clientId||!settings.clientSecret;
  await c.env.DB.prepare('INSERT INTO oauth_states(hash,session_hash,verifier,expires_at,dashboard,enrollment,media_delete,expected_client,instance_id) VALUES(?,?,?,?,?,?,?,?,?)')
    .bind(await digest(state),c.get('session'),verifier,now()+300,settings.dashboard,enrollment?1:0,mediaDelete,settings.clientId??null,settings.instanceId).run();
  const challenge=btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
  const url=new URL(settings.dashboard+(enrollment?'/applications/connect':'/oauth/authorize')); url.search=new URLSearchParams({
    ...(enrollment?{name:'Nileframe Flow',instance_id:settings.instanceId,client_type:'confidential'}:{response_type:'code',client_id:settings.clientId!}),
    redirect_uri:c.env.PUBLIC_ORIGIN+'/api/connect/callback',scope:dashboardScopes(mediaDelete),state,code_challenge:challenge,code_challenge_method:'S256'}).toString();
  return c.redirect(url.href);
});
app.get('/api/connect/callback',async c=>{
  const state=c.req.query('state')??'',code=c.req.query('code')??'';
  const entry=await c.env.DB.prepare('DELETE FROM oauth_states WHERE NOT sign_in AND hash=? AND session_hash=? AND expires_at>? RETURNING verifier,dashboard,enrollment,media_delete,expected_client,instance_id')
    .bind(await digest(state),c.get('session'),now()).first<{verifier:string;dashboard:string;enrollment:number;media_delete:boolean;expected_client:string|null;instance_id:string|null}>();
  const record=await getSettingsRecord(c.env),settings=record?.settings;
  if(!entry || !record || !settings || entry.dashboard!==settings.dashboard || entry.instance_id!==settings.instanceId ||
    entry.expected_client!==(settings.clientId??null) || c.req.query('iss')!==settings.dashboard || !/^[A-Za-z0-9_-]{43}$/.test(code)) throw new HTTPException(400,{message:'The connection response expired or did not match. Start again.'});
  const tokens=await externalJson(settings.dashboard+(entry.enrollment?'/api/v1/applications/enrollment':'/api/v1/oauth/token'),{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({
    ...(!entry.enrollment?{grant_type:'authorization_code',client_id:settings.clientId!,client_secret:settings.clientSecret!}:{}),code,code_verifier:entry.verifier,redirect_uri:c.env.PUBLIC_ORIGIN+'/api/connect/callback'})});
  if(entry.enrollment){
    if(entry.expected_client && tokens?.clientId!==entry.expected_client)throw new HTTPException(409,{message:'Use the Dashboard account that originally connected this Flow instance. The existing client was preserved.'});
    const value=settingsInput.safeParse({...settings,clientId:tokens?.clientId,clientSecret:tokens?.clientSecret});
    if(!value.success||!value.data.clientId||!value.data.clientSecret||tokens.dashboardUrl!==settings.dashboard)
      throw new HTTPException(502,{message:'The Dashboard returned an invalid client registration.'});
    // Enrollment redeems a rotating client secret. Preserve that credential
    // even if subsequent grant checks fail, without replacing newer settings.
    const saved=await c.env.DB.prepare('UPDATE settings SET value=?,updated_at=? WHERE id=1 AND value=?')
      .bind(await seal(c.env,value.data,'settings'),now(),record.encrypted).run();
    if(!saved.meta.changes)throw new HTTPException(409,{message:'Dashboard settings changed during authorization. Start again.'});
  }
  const granted=typeof tokens?.scope==='string'?new Set<string>(tokens.scope.split(/\s+/)):new Set<string>();
  const requested=dashboardScopes(entry.media_delete).split(' ');
  if(granted.size!==requested.length||requested.some(scope=>!granted.has(scope)))
    throw new HTTPException(409,{message:'The Dashboard granted different permissions than requested. Reconnect with the intended permissions.'});
  const me=await externalJson(settings.dashboard+'/api/v1/me',{headers:{authorization:'Bearer '+tokens.access_token}});
  if(!me.sub || !tokens.refresh_token) throw new HTTPException(502,{message:'The dashboard returned an incomplete connection.'});
  const id=await digest(settings.dashboard+'\n'+me.sub);
  const [,old]=await c.env.DB.batch([
    ...connectionReplacement(c.env,id),
    c.env.DB.prepare(`INSERT INTO connections(id,dashboard,subject,name,tokens,expires_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET tokens=excluded.tokens,expires_at=excluded.expires_at,name=excluded.name,status='connected',refresh_lock=NULL,refresh_until=NULL`)
    .bind(id,settings.dashboard,me.sub,me.name||me.email||'Nileframe account',await seal(c.env,tokens,'connection:'+id),now()+tokens.expires_in),
  ]);
  const previous=old.results[0];
  if(previous?.tokens)await revokeConnectionToken(c.env,id,settings.dashboard,String(previous.tokens)).catch(()=>false);
  await syncPanels(c.env,id); await resumeConnectionJobs(c.env,id); return c.redirect('/?view=connections&connected=1');
});
app.get('/api/connections',async c=>{
  const member=c.get('member');
  if(member)return c.json({connections:[{id:member.connectionId,name:member.name,dashboard:member.dashboard,status:'connected'}],panels:member.panels});
  const staleId=c.get('staleDashboardConnection');
  if(staleId){
    const connection=await c.env.DB.prepare("SELECT id,dashboard,name,status,(flow_grant_id IS NOT NULL) AS delegated FROM connections WHERE id=? AND status<>'removed'").bind(staleId).first();
    const panels=(await c.env.DB.prepare('SELECT id,connection_id,name,origin,role,enabled,installation_id FROM panels WHERE connection_id=? ORDER BY name').bind(staleId).all()).results;
    return c.json({connections:connection?[connection]:[],panels});
  }
  return c.json({
    connections:(await c.env.DB.prepare("SELECT id,dashboard,name,status,(flow_grant_id IS NOT NULL) AS delegated FROM connections WHERE status<>'removed'").all()).results,
    panels:(await c.env.DB.prepare('SELECT id,connection_id,name,origin,role,enabled,installation_id FROM panels ORDER BY name').all()).results,
  });
});
app.post('/api/connections/:id/sync',async c=>{
  const id=c.req.param('id'),member=c.get('member');
  const panels=member?member.panels.length:await syncPanels(c.env,id);
  await resumeConnectionJobs(c.env,id);return c.json({panels});
});
app.delete('/api/connections/:id',async c=>{
  const id=c.req.param('id');
  const [,result]=await c.env.DB.batch([
    ...connectionReplacement(c.env,id),
    c.env.DB.prepare("UPDATE connections SET status='removed',tokens='',refresh_lock=NULL,refresh_until=NULL,flow_catalog_hash=NULL WHERE id=?").bind(id),
    c.env.DB.prepare('UPDATE panels SET enabled=0 WHERE connection_id=?').bind(id),
    c.env.DB.prepare('DELETE FROM sessions WHERE dashboard_connection=?').bind(id),
  ]);
  const row=result.results[0];
  const revoked=!!row&&await revokeConnectionToken(c.env,id,String(row.dashboard),String(row.tokens)).catch(()=>false);
  return c.json({ok:true,revoked});
});
app.get('/api/overview',async c=>{
  const scope=panelScope(c);
  const [counts,recent,workers,watchers]=await c.env.DB.batch([
    c.env.DB.prepare(`SELECT CASE WHEN media_id IS NOT NULL AND stage IN ('registered','processing','completed') AND status<>'cancelled' THEN 'transferred' ELSE status END AS status,count(*) AS total,sum(bytes) AS bytes,sum(uploaded_bytes) AS uploaded_bytes FROM jobs WHERE panel_deleted_at=0 ${scope.sql} GROUP BY 1
      UNION ALL SELECT 'followup_attention',count(*),0,0 FROM jobs WHERE media_id IS NOT NULL AND stage IN ('registered','processing','completed') AND status<>'cancelled' AND panel_deleted_at=0 ${scope.sql} AND (error IS NOT NULL OR status IN ('failed','blocked'))`).bind(...scope.values,...scope.values),
    c.env.DB.prepare(`SELECT id,title,status,stage,bytes,uploaded_bytes,total_bytes,segments_done,segments_total,updated_at,metadata_status,reference_code,asset_id,upload_id,media_id,error,panel_id FROM jobs WHERE panel_deleted_at=0 ${scope.sql} ORDER BY updated_at DESC LIMIT 12`).bind(...scope.values),
    c.get('member')&&!c.get('member')?.installationOwner?c.env.DB.prepare('SELECT 1 WHERE false'):c.env.DB.prepare("SELECT id,login,repository,state,enabled FROM accounts WHERE state<>'removed' AND (id NOT LIKE 'local:%' OR enabled=1 AND checked_at>?)").bind(now()-90),
    c.env.DB.prepare(`SELECT count(*) AS total,coalesce(sum(enabled),0) AS enabled FROM watchers WHERE true ${scope.sql}`).bind(...scope.values)]);
  return c.json({counts:counts.results,recent:recent.results,workers:workers.results,watchers:watchers.results[0]});
});
app.get('/api/jobs',async c=>{
  if(c.req.query('view')==='transfers')return transferList(c);
  const configurationId=c.req.query('configurationId');
  if(configurationId)z.uuid().parse(configurationId);
  const page=z.coerce.number().int().min(1).max(100000).parse(c.req.query('page')??1);
  const scope=panelScope(c,'j.panel_id');
  const configurationSql=configurationId?'AND EXISTS(SELECT 1 FROM transfer_configuration_jobs membership WHERE membership.job_id=j.id AND membership.configuration_id=?)':'';
  const total=configurationId?await c.env.DB.prepare('SELECT count(*)::int n FROM jobs j WHERE j.panel_deleted_at=0 '+configurationSql).bind(configurationId).first<number>('n'):undefined;
  const cursor=Number(c.req.query('before')??Number.MAX_SAFE_INTEGER); if(!Number.isSafeInteger(cursor)) throw new HTTPException(400,{message:'Invalid cursor.'});
  const revision=pollRevision(c.req.query('revision'));
  return c.json({...(configurationId?{total,page,pageSize:100}:{}),...pollRows((await c.env.DB.prepare(`SELECT j.id,j.asset_id,j.upload_id,j.title,CASE WHEN j.metadata_status IN ('approved','synced','partial','conflict') THEN nullif(j.metadata::jsonb #>> '{patch,title}','') ELSE NULL END AS metadata_title,j.source_url,j.quality,j.reference_code,j.panel_id,j.status,j.stage,j.bytes,j.uploaded_bytes,j.total_bytes,j.segments_done,j.segments_total,j.media_id,j.metadata_status,j.error,j.updated_at,j.created_at,${metadataPublicStatusSql('t.status')} AS lookup_status FROM jobs j LEFT JOIN metadata_tasks t ON t.job_id=j.id WHERE j.panel_deleted_at=0 ${scope.sql} ${c.req.query('scope')==='metadata'?"AND j.media_id IS NOT NULL AND j.stage IN ('registered','processing','completed')":''} ${configurationSql} AND j.created_at<=? ORDER BY j.created_at DESC,j.id LIMIT 100 OFFSET ?`).bind(...scope.values,...(configurationId?[configurationId]:[]),cursor,configurationId?(page-1)*100:0).poll(revision).all()).results,revision)});
});
app.post('/api/jobs',async c=>{ const job=await createJob(c.env,jobInput.parse(await boundedJson(c.req.raw))); return c.json({job},201); });
app.post('/api/jobs/retry-dashboard-blocked',async c=>{
  const scope=panelScope(c,'j.panel_id');
  const panels=(await c.env.DB.prepare(`SELECT DISTINCT j.panel_id FROM jobs j
    WHERE j.panel_deleted_at=0 AND j.status IN ('blocked','failed') AND j.error='dashboard_authorization_required' ${scope.sql}`)
    .bind(...scope.values).all<{panel_id:string}>()).results;
  const results=await Promise.all(panels.map(async({panel_id})=>{
    try{
      await destination(c.env,panel_id);
      return {panelId:panel_id,queued:await resumePanelJobs(c.env,panel_id),error:null};
    }catch(error){
      return {panelId:panel_id,queued:0,error:error instanceof HTTPException?error.message:'Flow could not verify this panel connection. Retry after checking Connections.'};
    }
  }));
  return c.json({queued:results.reduce((total,result)=>total+result.queued,0),checked:results.length,
    failures:results.filter(result=>result.error).map(result=>({panelId:result.panelId,error:result.error}))});
});
app.get('/api/jobs/:id',async c=>{
  const fields=c.req.query('view')==='trace'
    ?'id,asset_id,upload_id,media_id,panel_id,reference_code,source_url,sha256,object_key,metadata_revision,title,status,stage,error,bytes,uploaded_bytes,total_bytes,segments_done,segments_total'
    :'*';
  const job=await c.env.DB.prepare(`SELECT ${fields} FROM jobs WHERE id=?`).bind(c.req.param('id')).first();
  if(!job){
    const archived=await c.env.DB.prepare('SELECT retired_at,audit FROM retired_media_audits WHERE job_id=?').bind(c.req.param('id')).first<{retired_at:number;audit:{job:Record<string,unknown>;events:Record<string,unknown>[]}}>();
    if(!archived)throw new HTTPException(404,{message:'Job not found.'});
    const after=Number(c.req.query('after')??0);if(!Number.isSafeInteger(after)||after<0)throw new HTTPException(400,{message:'Invalid event cursor.'});
    return c.json({archived:true,deletedAt:archived.retired_at,job:{...publicJob(archived.audit.job),status:'deleted',error:null},events:archived.audit.events.filter(event=>Number(event.id)>after).slice(0,200)});
  }
  const after=Number(c.req.query('after')??0); if(!Number.isSafeInteger(after)||after<0) throw new HTTPException(400,{message:'Invalid event cursor.'});
  const events=await c.env.DB.prepare('SELECT id,kind,data,created_at FROM events WHERE job_id=? AND id>? ORDER BY id LIMIT 200').bind(c.req.param('id'),after).all();
  return c.json({job:publicJob(job),events:events.results});
});
app.post('/api/jobs/:id/control',async c=>{ const {operation}=z.object({operation:z.enum(['pause','retry','cancel'])}).parse(await boundedJson(c.req.raw)); await controlJob(c.env,c.req.param('id'),operation); return c.json({ok:true}); });
const watcherInput=z.object({metadataMappingId:z.uuid(),name:z.string().trim().min(1).max(100),provider:z.string().trim().min(1).max(100),category:z.string().min(1).max(200),panelId:z.string().min(1).max(200),intervalMinutes:z.number().int().min(15).max(10080).default(1440)});
app.get('/api/watchers',async c=>{
  const scope=panelScope(c);
  return c.json({watchers:(await c.env.DB.prepare(`SELECT ${c.get('member')?memberWatcherFields:'*'} FROM watchers WHERE true${scope.sql} ORDER BY created_at DESC`).bind(...scope.values).all()).results});
});
app.post('/api/watchers',async c=>{
  const input=watcherInput.parse(await boundedJson(c.req.raw));
  const source=sourceCatalog.find(site=>site.id===input.provider);
  if(!source?.available||!source.watchable)throw new HTTPException(400,{message:source?.availabilityReason??'This site does not have a supported watcher adapter.'});
  const performer=source.id==='HQPorner'&&input.category.startsWith('performer:')?input.category.slice('performer:'.length):null;
  if(performer!==null&&sourcePerformerSlug('https://hqporner.com/actress/'+performer)!==performer||input.category==='feed:performer')
    throw new HTTPException(400,{message:'Enter a valid performer name or profile URL.'});
  if(performer!==null){/* Exact source performer navigation; no inferred cast identity. */}
  else if(source.dynamicCategories&&input.category.startsWith('category:')){
    const categories=await c.env.DB.prepare("SELECT items FROM source_pages WHERE provider=? AND category='__categories__' AND status='ready' AND fetched_at>?")
      .bind(input.provider,now()-86400).first<{items:string}>();
    if(!categories||(JSON.parse(categories.items) as {id:string}[]).every(item=>item.id!==input.category))
      throw new HTTPException(400,{message:'Refresh the site categories and choose an available category.'});
  }else if(source.dynamicCategories&&!source.groups.some(group=>group.targets.some(target=>target.id===input.category))){
    throw new HTTPException(400,{message:'Choose an available feed or category for this site.'});
  }
  if(!await c.env.DB.prepare('SELECT id FROM panels WHERE id=? AND enabled=1').bind(input.panelId).first()) throw new HTTPException(409,{message:'Choose an accessible panel.'});
  await metadataMappingSnapshot(c.env,input.panelId,input.metadataMappingId);
  const id=crypto.randomUUID(),baseline=now()-now()%86400;
  await c.env.DB.prepare('INSERT INTO watchers(id,name,provider,category,panel_id,metadata_mapping_id,baseline,interval_minutes,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .bind(id,input.name,input.provider,input.category,input.panelId,input.metadataMappingId,baseline,input.intervalMinutes,now()).run();
  return c.json({id,baseline,enabled:false},201);
});
app.put('/api/watchers/:id/metadata-mapping',async c=>{
  const {metadataMappingId}=z.object({metadataMappingId:z.uuid()}).strict().parse(await boundedJson(c.req.raw));
  const watcher=await c.env.DB.prepare('SELECT panel_id FROM watchers WHERE id=?').bind(c.req.param('id')).first<{panel_id:string}>();
  if(!watcher)throw new HTTPException(404,{message:'Watcher not found.'});
  await metadataMappingSnapshot(c.env,watcher.panel_id,metadataMappingId);
  const updated=await watcherMutation(()=>c.env.DB.prepare("SELECT flow_mutate_legacy_watcher(?,'mapping',?,?) AS watcher").bind(c.req.param('id'),now(),metadataMappingId).first());
  if(!updated)throw new HTTPException(409,{message:'A watcher scan is active. Stop it before changing the mapping.'});
  return c.json({ok:true});
});
app.post('/api/watchers/:id/control',async c=>{
  const {operation}=z.object({operation:z.enum(['start','stop','scan'])}).parse(await boundedJson(c.req.raw));
  const result=await watcherMutation(()=>c.env.DB.prepare('SELECT flow_mutate_legacy_watcher(?,?,?) AS watcher')
    .bind(c.req.param('id'),operation,now()).first<{watcher:unknown}>());
  return c.json({watcher:result!.watcher});
});

// Worker runtime credentials are separate from browser sessions and never
// authorize dashboard administration or GitHub provisioning.
app.use('/api/worker/*',async(c,next)=>{
  if(c.req.path==='/api/worker/exchange') return next();
  const token=c.req.header('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  const hash=token?await digest(token):'';
  const account=token?await c.env.DB.prepare(`SELECT a.id,w.run_id,w.purpose,w.shared_worker,
      CASE WHEN a.id='flow:server' THEN a.enabled=1
      WHEN a.id LIKE 'local:%' THEN a.enabled=1 AND EXISTS(SELECT 1 FROM accounts WHERE id='flow:server' AND state IN ('mixed','local-only')) AND (w.purpose='transfer' OR a.id=(SELECT id FROM accounts
        WHERE id LIKE 'local:%' AND enabled=1 AND checked_at>? ORDER BY updated_at,id LIMIT 1))
      ELSE NOT EXISTS(SELECT 1 FROM accounts WHERE id='flow:server' AND state IN ('paused','local-only','ready'))
        AND (w.purpose='transfer' OR NOT EXISTS(SELECT 1 FROM accounts WHERE id LIKE 'local:%' AND enabled=1 AND checked_at>?)) END AS selected
      FROM worker_credentials w JOIN accounts a ON a.id=w.account_id
    WHERE w.hash=? AND w.expires_at>? AND (a.enabled=1 OR a.id='flow:server')`).bind(now()-90,now()-90,hash,now()).first<{id:string;selected:boolean;run_id:string|null;purpose:'browse'|'transfer';shared_worker:number}>():null;
  if(!account) throw new HTTPException(401,{message:'The worker credential expired or was revoked.'});
  c.set('account',account.id);c.set('workerRun',account.run_id);c.set('workerPurpose',account.purpose);c.set('credential',hash);
  c.set('workerShared',account.shared_worker===1);
  const browse=c.req.path.startsWith('/api/worker/browse/');
  const verification=c.req.path.startsWith('/api/worker/verification/');
  if(!account.shared_worker&&(browse&&account.purpose!=='browse'||!browse&&!verification&&account.purpose==='browse'&&!['/api/worker/work-state','/api/worker/retire'].includes(c.req.path)))
    throw new HTTPException(403,{message:'This runner is assigned to a different kind of work.'});
  // Drain the old execution backend. Existing checkpoints and results
  // remain valid, while all new claims go to the selected backend.
  if(!account.selected){
    if(c.req.path==='/api/worker/verification/open')throw new HTTPException(409,{message:'This worker is draining.'});
    switch(c.req.path){
      case '/api/worker/work-state':return c.json({hasWork:false,purpose:account.purpose,idleUntil:now()});
      case '/api/worker/browse/claim':return c.json({task:null,idleUntil:now()});
      case '/api/worker/metadata/claim':return c.json({task:null});
      case '/api/worker/scans/claim':return c.json({scan:null});
      case '/api/worker/claim':return c.json({job:null,hasAuxiliary:false});
    }
  }
  await next();
});
app.route('/api/worker',workerTasks);
app.route('/api/worker',browseWorkerRoutes);
app.route('/api/worker',verificationWorkerRoutes);
app.get('/api/worker/work-state',async c=>{
  if(!c.get('workerShared')&&c.get('workerPurpose')==='browse'){
    const ready=await c.env.DB.prepare(`SELECT active_until AS "idleUntil",${isHosted(c.get('account'))?admittedServerBrowseSql:admittedBrowseRunSql} AS admitted,active_until>? OR EXISTS(
      SELECT 1 FROM source_pages WHERE attempts<3 AND (status='queued' OR status='running' AND lease_until<?)) AS "hasWork",
      EXISTS(SELECT 1 FROM source_pages WHERE attempts<3
        AND (status='queued' OR status='running' AND lease_until<?)) AS "browserRequired"
      FROM browse_runtime WHERE id=1`)
      .bind(c.get('account'),c.get('workerRun'),isHosted(c.get('account'))?c.get('credential'):desiredWorkerVersion(c.env),now(),now(),now()).first<{admitted:boolean;idleUntil:number;hasWork:boolean;browserRequired:boolean}>();
    if(!ready?.admitted){
      // A skipped probe exits before /retire. Reconcile the exact GitHub run
      // after responding, without closing its reservation prematurely.
      const run=c.get('workerRun');
      if(run){c.header('X-Flow-Retired-Account',c.get('account'));c.header('X-Flow-Retired-Run',run);}
      return c.json({purpose:'browse',hasWork:false,browserRequired:false,idleSeconds:3600,idleUntil:now()});
    }
    return c.json({...ready,purpose:'browse',idleSeconds:3600});
  }
  // Scheduled transfer probes also wake due metadata retries without a browser.
  await maintain(c.env);
  const ready=await c.env.DB.prepare(`SELECT
    EXISTS(SELECT 1 FROM jobs WHERE ${workerTransferDue} AND ${sourceTransferCompatibleSql(c.req.header(sourceProtocolHeader))} AND ((status='queued' AND (available_at<=? OR stage='processing' AND available_at<=?)) OR (status='running' AND lease_until<?)) AND attempts<max_attempts) OR
    EXISTS(SELECT 1 FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id
      WHERE j.panel_deleted_at=0 AND ${workerPanelEnabled('lookup')} AND j.status NOT IN ('cancelled','cancel_requested') AND (t.require_review=1 OR j.status NOT IN ('paused','pause_requested')) AND t.attempts<${metadataRetryLimit}
      AND t.next_retry_at<=? AND ${sourceMetadataCompatibleSql(c.req.header(sourceProtocolHeader))} AND ${metadataClaimableSql(c.req.header(metadataScopeHeader))}) OR
    EXISTS(SELECT 1 FROM watchers WHERE enabled=1 AND ${workerPanelEnabled('scan')} AND ${sourceScanCompatibleSql(c.req.header(sourceProtocolHeader))} AND coalesce(next_scan,0)<=? AND (scan_until IS NULL OR scan_until<?)) AS ready,
    EXISTS(SELECT 1 FROM jobs WHERE ${workerTransferDue} AND ${sourceTransferCompatibleSql(c.req.header(sourceProtocolHeader))} AND source_url ~ '^https://((www\\.|m\\.){0,1}hqporner\\.com|(www\\.){0,1}josporn\\.club|(www\\.){0,1}joysporn\\.com|(www\\.){0,1}rexporn\\.pro|www\\.fullporn\\.to)/'
      AND ((status='queued' AND (available_at<=? OR stage='processing' AND available_at<=?)) OR (status='running' AND lease_until<?))
      AND attempts<max_attempts) AS "browserRequired"`)
    .bind(now(),now()+90,now(),now(),...metadataClaimableTimes(c.req.header(metadataScopeHeader),now()),now(),now(),now(),now()+90,now()).first<{ready:boolean;browserRequired:boolean}>();
  const shared=c.get('workerShared');
  const browsing=shared?await c.env.DB.prepare(`SELECT active_until AS "idleUntil",active_until>? OR manual_start_pending=1 OR EXISTS(
    SELECT 1 FROM source_pages WHERE attempts<3 AND (status='queued' OR status='running' AND lease_until<?)) AS requested FROM browse_runtime WHERE id=1`)
    .bind(now(),now()).first<{idleUntil:number;requested:boolean}>():null;
  return c.json({hasWork:!!ready?.ready||!!browsing?.requested,purpose:c.get('workerPurpose'),sharedWorker:shared,
    browserRequired:shared||!!ready?.browserRequired,idleSeconds:3600,idleUntil:browsing?.idleUntil});
});
app.post('/api/worker/retire',async c=>{
  if(c.req.raw.body)await boundedJson(c.req.raw);
  const run=c.get('workerRun');
  if(!run)return c.json({retired:true});
  await c.env.DB.batch([
    c.env.DB.prepare(`WITH released AS (UPDATE jobs SET status=CASE WHEN status='cancel_requested' THEN 'cancelled' WHEN status='pause_requested' THEN 'paused' WHEN attempts>=max_attempts THEN 'failed' ELSE 'queued' END,
      claim_hash=NULL,lease_until=NULL,available_at=?,updated_at=? WHERE account_id=? AND worker_id=? AND status IN ('running','pause_requested','cancel_requested') RETURNING id,generation)
      INSERT INTO events(job_id,kind,data,dedupe,created_at) SELECT id,'runner_retired',json_build_object('runId',?::text,'generation',generation)::text,?||id,? FROM released ON CONFLICT(dedupe) DO NOTHING`)
      .bind(now(),now(),c.get('account'),run,run,'retire:'+run+':',now()),
    c.env.DB.prepare(`UPDATE metadata_tasks SET status=CASE WHEN attempts>=${metadataRetryLimit} THEN CASE WHEN provider_scope IS NULL THEN 'lookup_failed' ELSE 'scoped_lookup_failed' END WHEN provider_scope IS NOT NULL THEN 'scoped_queued' ELSE 'queued' END,
      claim_hash=NULL,lease_until=NULL,account_id=NULL,run_id=NULL,next_retry_at=0,
      error=CASE WHEN attempts>=${metadataRetryLimit} THEN '[{"provider":"flow","error":"The metadata runner stopped repeatedly. Request a fresh lookup."}]' ELSE error END
      WHERE account_id=? AND run_id=? AND status IN ('running','scoped_running')`).bind(c.get('account'),run),
    c.env.DB.prepare(`UPDATE source_pages SET status=CASE WHEN attempts>=3 THEN 'failed' ELSE 'queued' END,
      claim_hash=NULL,lease_until=NULL,account_id=NULL,run_id=NULL,error=CASE WHEN attempts>=3 THEN 'The browsing runner stopped before returning this page. Reload to retry.' ELSE error END
      WHERE account_id=? AND run_id=? AND status='running'`).bind(c.get('account'),run),
    c.env.DB.prepare('UPDATE watchers SET scan_token=NULL,scan_account=NULL,scan_until=NULL,scan_run_id=NULL WHERE scan_account=? AND scan_run_id=?').bind(c.get('account'),run),
    c.env.DB.prepare('UPDATE browse_runtime SET browser_until=0,browser_hash=NULL,browser_account=NULL,browser_run=NULL WHERE id=1 AND browser_account=? AND browser_run=?').bind(c.get('account'),run),
    c.env.DB.prepare('DELETE FROM worker_credentials WHERE account_id=? AND run_id=?').bind(c.get('account'),run),
  ]);
  c.header('X-Flow-Retired-Account',c.get('account'));c.header('X-Flow-Retired-Run',run);
  return c.json({retired:true});
});
const claimInput=z.object({claimToken:z.string().length(43),generation:z.number().int().positive()});
app.post('/api/worker/claim',async c=>{
  const {workerId}=z.object({workerId:z.string().min(1).max(150)}).parse(await boundedJson(c.req.raw));
  if(c.get('workerRun')&&workerId!==c.get('workerRun'))throw new HTTPException(403,{message:'The worker identity does not match its GitHub run.'});
  if(c.get('workerShared')&&await c.env.DB.prepare("SELECT 1 FROM source_pages WHERE attempts<3 AND (status='queued' OR status='running' AND lease_until<?) LIMIT 1").bind(now()).first())
    return c.json({job:null,hasAuxiliary:false,browsePending:true});
  await maintain(c.env);
  const job=await claimJob(c.env,c.get('account'),workerId,c.req.header(sourceProtocolHeader));
  if(job)return c.json({job});
  const pending=await c.env.DB.prepare(`SELECT
    (SELECT min(available_at) FROM jobs WHERE ${workerTransferDue} AND ${sourceTransferCompatibleSql(c.req.header(sourceProtocolHeader))} AND status='queued' AND attempts<max_attempts AND available_at>? AND available_at<=?) AS "nextWakeAt",
    EXISTS(SELECT 1 FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id
      WHERE j.panel_deleted_at=0 AND ${workerPanelEnabled('lookup')} AND j.status NOT IN ('cancelled','cancel_requested') AND (t.require_review=1 OR j.status NOT IN ('paused','pause_requested')) AND t.attempts<${metadataRetryLimit}
      AND t.next_retry_at<=? AND ${sourceMetadataCompatibleSql(c.req.header(sourceProtocolHeader))} AND ${metadataClaimableSql(c.req.header(metadataScopeHeader))}) OR EXISTS(SELECT 1 FROM watchers WHERE enabled=1 AND ${workerPanelEnabled('scan')} AND ${sourceScanCompatibleSql(c.req.header(sourceProtocolHeader))} AND coalesce(next_scan,0)<=? AND (scan_until IS NULL OR scan_until<?)) AS "hasAuxiliary"`)
    .bind(now(),now()+300,now(),...metadataClaimableTimes(c.req.header(metadataScopeHeader),now()),now(),now()).first<{nextWakeAt:number|null;hasAuxiliary:boolean}>();
  return c.json({job:null,...pending});
});
app.post('/api/worker/jobs/:id/heartbeat',async c=>{
  const input=claimInput.parse(await boundedJson(c.req.raw)); const job=await requireClaim(c.env,c.req.param('id'),c.get('account'),input.claimToken,input.generation);
  const result=await c.env.DB.prepare('UPDATE jobs SET lease_until=?,updated_at=? WHERE id=? AND generation=? AND claim_hash=? AND lease_until>?')
    .bind(now()+90,now(),job.id,job.generation,job.claim_hash,now()).run();
  if(!result.meta.changes) throw new HTTPException(409,{message:'The claim expired.'}); return c.json({status:job.status,leaseUntil:now()+90});
});
app.post('/api/worker/jobs/:id/checkpoint',async c=>{
  const input=checkpointInput.parse(await boundedJson(c.req.raw));
  await checkpoint(c.env,c.req.param('id'),c.get('account'),input);
  if(input.stage==='registered'||input.stage==='completed')c.header('X-Flow-Index-Media','1');
  return c.json({ok:true});
});
app.post('/api/worker/jobs/:id/destination',async c=>{
  const input=claimInput.parse(await boundedJson(c.req.raw)); const job=await requireClaim(c.env,c.req.param('id'),c.get('account'),input.claimToken,input.generation);
  if(job.status!=='running') throw new HTTPException(409,{message:'The job has a stop request.'}); return c.json(await destination(c.env,job.panel_id));
});
app.post('/api/worker/jobs/:id/release',async c=>{
  const input=claimInput.extend({outcome:z.enum(['processing','retry','failed','cancelled','paused','blocked']),reason:z.string().max(500).default('')}).parse(await boundedJson(c.req.raw));
  if(input.outcome==='blocked'&&!['panel_approval_required','dashboard_authorization_required'].includes(input.reason))throw new HTTPException(400,{message:'A blocked transfer requires an actionable approval reason.'});
  const job=await requireClaim(c.env,c.req.param('id'),c.get('account'),input.claimToken,input.generation);
  const waiting=input.outcome==='processing';
  if(waiting && (job.stage!=='processing'||!job.media_id)) throw new HTTPException(409,{message:'Processing requires a registered media receipt.'});
  const state=job.status==='cancel_requested'?'cancelled':job.status==='pause_requested'?'paused':waiting?'queued':input.outcome==='retry'?(job.attempts>=job.max_attempts?'failed':'queued'):input.outcome;
  const handoff=input.outcome==='retry'&&input.reason==='Worker paused or its time budget ended.';
  const released=await c.env.DB.prepare(`UPDATE jobs SET status=?,error=?,available_at=?,claim_hash=NULL,lease_until=NULL,updated_at=?,attempts=CASE WHEN ?=1 THEN 0 ELSE attempts END WHERE id=? AND generation=? AND claim_hash=? AND lease_until>? AND status=?`)
     .bind(state,waiting?null:input.reason,now()+(waiting?60:handoff?0:Math.min(900,2**job.attempts*5)),now(),Number(waiting),job.id,job.generation,job.claim_hash,now(),job.status).run();
  if(!released.meta.changes) throw new HTTPException(409,{message:'The job changed before release.'});
  const account=c.get('account'),run=c.get('workerRun');
  const sourceContext=input.reason.startsWith('source_')?{
    workerType:account.startsWith('local:')?'local':isHosted(account)?'server':'github',
    ...(!isHosted(account)&&run&&/^\d+$/.test(run)?{githubRun:run}:{})
  }:{};
  await appendEvent(c.env,job.id,state,{reason:input.reason,generation:job.generation,...sourceContext},crypto.randomUUID()); return c.json({ok:true});
});

app.notFound(c=>c.json({error:'Endpoint not found.'},404));
export { app };
