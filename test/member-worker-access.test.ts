import assert from 'node:assert/strict';
import test from 'node:test';
import {Hono} from 'hono';
import {authorizeMember} from '../src/server/member-routes';
import {memberWorkerStatusRoutes} from '../src/server/server-workers';
import type {DashboardMember} from '../src/lib/flow-access';
import type {ContextEnv} from '../src/server/types';

const member={name:'Member',email:'m@example.test',dashboard:'https://dashboard.example.test',connectionId:'connection-a',panels:[
  {id:'panel-a',installation_id:'installation-a',connection_id:'connection-a',name:'Panel A',origin:'https://a.example.test',role:'admin' as const,enabled:1 as const},
]} satisfies DashboardMember;

const app=new Hono<ContextEnv>();
app.use('*',async(c,next)=>{c.set('member',member);await next();});
app.all('*',async c=>{await authorizeMember(c,member);return c.json({ok:true});});

test('installation owners can control workers but cannot unlock settings, reset, or foreign media',async()=>{
  const owner={...member,installationOwner:true};
  const owned=new Hono<ContextEnv>();
  owned.all('*',async c=>{await authorizeMember(c,owner);return c.json({ok:true});});
  for(const [method,path] of [
    ['GET','/api/server-workers'],['POST','/api/server-workers'],['POST','/api/server-workers/pair'],
    ['GET','/api/github/connect'],['GET','/api/github/callback'],['GET','/api/github/accounts'],
    ['POST','/api/github/refresh'],['POST','/api/github/auto'],['POST','/api/github/accounts/fixture/dispatch'],
    ['POST','/api/github/accounts/fixture/runs/123/stop'],['DELETE','/api/github/accounts/fixture'],
    ['GET','/api/desktops'],['POST','/api/desktops/start/1'],['POST','/api/desktops/fixture/connect'],
    ['GET','/api/verification/fixture/desktop'],['POST','/api/verification/fixture/input'],
  ])assert.equal((await owned.request(path,{method})).status,200,method+' '+path);
  for(const [method,path] of [['GET','/api/settings'],['POST','/api/settings/reset'],['DELETE','/api/connections/foreign'],
    ['POST','/api/github/accounts/fixture/control/extra'],['GET','/api/server-workers/../settings']])
    assert.equal((await owned.request(path,{method})).status,403,method+' '+path);
  const db={prepare:()=>({bind:()=>({first:async()=> 'foreign-panel'})})};
  assert.equal((await owned.request('/api/jobs/foreign',{}, {DB:db} as never)).status,403);
});

test('member worker status is allowed while global worker and GitHub infrastructure endpoints stay denied',async()=>{
  const allowed=await app.request('/api/member/workers/status');
  assert.equal(allowed.status,200);
  for(const [method,path] of [
    ['GET','/api/server-workers'],['POST','/api/server-workers'],['GET','/api/github/accounts'],
    ['POST','/api/github/auto'],['POST','/api/github/refresh'],['POST','/api/github/accounts/account-1/dispatch'],
  ] as const){
    const response=await app.request(path,{method});
    assert.equal(response.status,403,method+' '+path);
  }
});

test('member worker status queries only the accessible panel IDs and returns aggregate counts',async()=>{
  let sql='';let values:unknown[]=[];
  const db={prepare:(query:string)=>({bind:(...args:unknown[])=>{sql=query;values=args;return {first:async()=>({queued:2,running:1,failed:0})};}})};
  const scoped=new Hono<ContextEnv>();
  scoped.use('*',async(c,next)=>{c.set('member',member);await next();});
  scoped.route('/',memberWorkerStatusRoutes);
  const response=await scoped.request('/member/workers/status',{}, {DB:db} as never);
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{memberScoped:true,panelCount:1,queued:2,running:1,failed:0});
  assert.match(sql,/panel_id IN/);
  assert.deepEqual(values,['["panel-a"]']);
  assert.doesNotMatch(sql,/accounts|worker_credentials|repository|run_id/i);
});

test('worker status requires a member and an empty panel set exposes no transfer counts',async()=>{
  const missing=new Hono<ContextEnv>();missing.route('/',memberWorkerStatusRoutes);
  assert.equal((await missing.request('/member/workers/status')).status,401);
  const emptyMember={...member,panels:[]};let values:unknown[]=[];
  const db={prepare:()=>({bind:(...args:unknown[])=>{values=args;return {first:async()=>({queued:0,running:0,failed:0})};}})};
  const empty=new Hono<ContextEnv>();empty.use('*',async(c,next)=>{c.set('member',emptyMember);await next();});empty.route('/',memberWorkerStatusRoutes);
  const response=await empty.request('/member/workers/status',{}, {DB:db} as never);
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{memberScoped:true,panelCount:0,queued:0,running:0,failed:0});
  assert.deepEqual(values,['[]']);
});
