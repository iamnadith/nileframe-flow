import {Hono} from 'hono';
import {z} from 'zod';
import {HTTPException} from 'hono/http-exception';
import {boundedJson,now} from './security';
import {sourceCatalog} from '../lib/source-catalog';
import type {ContextEnv,Env} from './types';
const input=z.object({name:z.string().trim().min(1).max(120),settings:z.object({
  siteMode:z.enum(['selected','ask']),sites:z.array(z.string()).max(20),
  quality:z.enum(['ask','highest','2160','1080','720','480','360','240','lowest','provider-default']),
  panelIds:z.array(z.string().min(1).max(200)).min(1).max(50),
}).superRefine((value,ctx)=>{
  if(value.siteMode==='selected'&&!value.sites.length)ctx.addIssue({code:'custom',message:'Select at least one site.',path:['sites']});
  if(value.sites.some(id=>!sourceCatalog.some(site=>site.id===id&&site.available)))ctx.addIssue({code:'custom',message:'Choose an enabled site.',path:['sites']});
})});
export async function requireTransferConfiguration(env:Env,id?:string){
  if(id&&!await env.DB.prepare('SELECT id FROM transfer_configurations WHERE id=?').bind(id).first())throw new HTTPException(409,{message:'This transfer configuration no longer exists. Refresh Transfers.'});
}
export async function linkConfigurationJob(env:Env,id:string|undefined,jobId:string){
  if(id)await env.DB.prepare('INSERT INTO transfer_configuration_jobs(configuration_id,job_id) VALUES(?,?) ON CONFLICT DO NOTHING').bind(id,jobId).run();
}
export const transferConfigurationRoutes=new Hono<ContextEnv>();
transferConfigurationRoutes.get('/transfer-configurations',async c=>c.json({configurations:(await c.env.DB.prepare(`SELECT c.*,coalesce((SELECT jsonb_agg(j.job_id ORDER BY j.job_id) FROM transfer_configuration_jobs j WHERE j.configuration_id=c.id),'[]'::jsonb) AS "jobIds" FROM transfer_configurations c ORDER BY c.updated_at DESC,c.id`).all()).results}));
async function checkPanels(env:Env,panelIds:string[]){
  const panels=(await env.DB.prepare('SELECT id FROM panels WHERE enabled=1').all<{id:string}>()).results;
  if(panelIds.some(id=>!panels.some(panel=>panel.id===id)))throw new HTTPException(409,{message:'Choose connected destination panels.'});
}
transferConfigurationRoutes.post('/transfer-configurations',async c=>{
  const value=input.parse(await boundedJson(c.req.raw));await checkPanels(c.env,value.settings.panelIds);
  const id=crypto.randomUUID();
  await c.env.DB.prepare('INSERT INTO transfer_configurations(id,name,settings,created_at,updated_at) VALUES(?,?,?::jsonb,?,?)').bind(id,value.name,JSON.stringify(value.settings),now(),now()).run();
  return c.json({id},201);
});
transferConfigurationRoutes.put('/transfer-configurations/:id',async c=>{
  const value=input.extend({revision:z.number().int().positive()}).parse(await boundedJson(c.req.raw));await checkPanels(c.env,value.settings.panelIds);
  const row=await c.env.DB.prepare('UPDATE transfer_configurations SET name=?,settings=?::jsonb,revision=revision+1,updated_at=? WHERE id=? AND revision=? RETURNING id').bind(value.name,JSON.stringify(value.settings),now(),c.req.param('id'),value.revision).first();
  if(!row)throw new HTTPException(409,{message:'This configuration changed. Reload it before saving.'});
  return c.json({ok:true});
});
