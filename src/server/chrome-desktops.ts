import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {now} from './security';
import type {ContextEnv} from './types';

export const desktopRoutes=new Hono<ContextEnv>();
const identifier=z.string().regex(/^(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i);
type Desktop={id:string;slot:number;origin:string;kasm_id:string|null;user_id:string|null;created_at:number};
function config(){
  const {FLOW_KASM_ORIGIN:origin,FLOW_KASM_KEY:key,FLOW_KASM_SECRET:secret,FLOW_KASM_CHROME_IMAGE:image}=process.env;
  if(!origin||!key||!secret||!identifier.safeParse(image).success||!URL.canParse(origin))return null;
  const url=new URL(origin);
  if(url.protocol!=='https:'||url.origin!==origin)return null;
  return {origin,key,secret,image};
}
type Config=NonNullable<ReturnType<typeof config>>;
async function request(settings:Config,method:'request_kasm'|'get_kasm_status'|'destroy_kasm',fields:Record<string,unknown>){
  try{
    const response=await fetch(settings.origin+'/api/public/'+method,{
      method:'POST',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000),
      headers:{'content-type':'application/json'},
      body:JSON.stringify({...fields,api_key:settings.key,api_key_secret:settings.secret})
    });
    if(!response.ok)throw Error();
    return z.record(z.string(),z.unknown()).parse(await response.json());
  }catch{throw new HTTPException(502,{message:'Could not confirm the remote desktop operation. Check Kasm before starting another desktop.'});}
}
desktopRoutes.get('/desktops',async c=>{
  const settings=config();
  if(!settings)return c.json({configured:false,desktops:[]});
  const rows=await c.env.DB.prepare('SELECT id,slot,created_at,kasm_id IS NOT NULL AS linked FROM chrome_desktops WHERE owner_hash=? AND origin=? ORDER BY slot')
    .bind(c.get('session'),settings.origin).all();
  return c.json({configured:true,desktops:rows.results});
});
desktopRoutes.post('/desktops/start/:slot',async c=>{
  const settings=config();
  if(!settings)throw new HTTPException(503,{message:'Configure a Chrome workspace first.'});
  const slot=z.coerce.number().int().min(1).max(3).parse(c.req.param('slot'));
  const owner=c.get('session'),id=crypto.randomUUID();
  // Reserve before contacting Kasm. A timed-out POST may have created a desktop.
  const saved=await c.env.DB.prepare('INSERT INTO chrome_desktops(owner_hash,slot,id,origin,created_at) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING')
    .bind(owner,slot,id,settings.origin,now()).run();
  if(!saved.meta.changes)throw new HTTPException(409,{message:'That desktop is already reserved. Reopen it or choose another slot.'});
  const result=await request(settings,'request_kasm',{image_id:settings.image,enable_sharing:false});
  const parsed=z.object({kasm_id:identifier,user_id:identifier}).safeParse(result);
  if(!parsed.success)throw new HTTPException(502,{message:'Kasm did not return a desktop identity. Check its session list.'});
  const linked=await c.env.DB.prepare('UPDATE chrome_desktops SET user_id=?,kasm_id=? WHERE owner_hash=? AND id=?')
    .bind(parsed.data.user_id,parsed.data.kasm_id,owner,id).run();
  if(!linked.meta.changes){
    await request(settings,'destroy_kasm',parsed.data);
    throw new HTTPException(409,{message:'The desktop request expired.'});
  }
  return c.json({id,slot});
});
desktopRoutes.post('/desktops/:id/:action',async c=>{
  const settings=config();
  if(!settings)throw new HTTPException(503,{message:'Configure a Chrome workspace first.'});
  const action=z.enum(['connect','stop','forget']).parse(c.req.param('action'));
  const owner=c.get('session'),id=z.uuid().parse(c.req.param('id'));
  const desktop=await c.env.DB.prepare('SELECT * FROM chrome_desktops WHERE owner_hash=? AND id=? AND origin=?')
    .bind(owner,id,settings.origin).first<Desktop>();
  if(!desktop)throw new HTTPException(404,{message:'Desktop unavailable for this sign-in.'});
  const remove=()=>c.env.DB.prepare('DELETE FROM chrome_desktops WHERE owner_hash=? AND id=?').bind(owner,id).run();
  if(action==='forget'){
    if(desktop.created_at>now()-60)throw new HTTPException(409,{message:'Wait one minute for startup before removing this record.'});
    await remove();return c.json({removed:true});
  }
  if(!desktop.kasm_id||!desktop.user_id)throw new HTTPException(409,{message:'Waiting for Kasm to confirm the desktop.'});
  const identity={kasm_id:desktop.kasm_id,user_id:desktop.user_id};
  if(action==='stop'){
    const response=await request(settings,'destroy_kasm',identity);
    if(Object.keys(response).length)throw new HTTPException(502,{message:'Kasm did not confirm desktop removal.'});
    await remove();return c.json({stopped:true});
  }
  const response=await request(settings,'get_kasm_status',identity);
  const status=response.operational_status??(response.kasm as {operational_status?:string}|undefined)?.operational_status;
  if(String(status).toLowerCase()==='starting')return c.json({starting:true});
  const path=response.kasm_url;
  if(typeof path!=='string'||!path.startsWith('/#/connect/kasm/')||String(status).toLowerCase()!=='running')
    throw new HTTPException(409,{message:'Chrome is unavailable. Check the session in Kasm.'});
  const [, , , ,session,user,token,...extra]=path.split('/');
  const same=(a:string,b:string)=>a.replaceAll('-','').toLowerCase()===b.replaceAll('-','').toLowerCase();
  if(!session||!user||!token||extra.length||!same(session,identity.kasm_id)||!same(user,identity.user_id)||!/^[a-zA-Z0-9._=-]+$/.test(token))
    throw new HTTPException(502,{message:'Kasm returned a different desktop identity.'});
  return c.json({url:settings.origin+path});
});
