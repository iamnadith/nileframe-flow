import { github,conflict,type Account } from './github-oauth';
import { now,random } from './security';
import type { Env } from './types';
import { HTTPException } from 'hono/http-exception';
import {provision,workerVersion} from './github-provisioning';
import {reconcileRemoved} from './github-removal';

const workflow='/actions/workflows/flow-worker.yml';
type Run={id:string;status:string;url:string};
async function inspect(env:Env,a:Account){
  const repo=await github(env,a,'/repositories/'+a.repository_id);
  if(String(repo.id)!==a.repository_id||String(repo.owner.id)!==a.github_id||repo.private!==(a.visibility==='private'))
    conflict('Worker repository identity changed. Dispatch stopped.');
  if(repo.full_name!==a.repository){
    if(repo.owner.login!==a.login)conflict('Reconnect this account after the username change.');
    await env.DB.prepare('UPDATE accounts SET repository=? WHERE id=? AND repository_id=?').bind(repo.full_name,a.id,a.repository_id).run();
    a.repository=repo.full_name;
  }
  const path='/repos/'+a.repository+workflow;
  const runs:Run[]=[];
  const since=encodeURIComponent('>='+new Date((now()-86400)*1000).toISOString());
  for(let page=1;;page++){
    const list=await github(env,a,path+'/runs?event=workflow_dispatch&per_page=100&page='+page+'&created='+since);
    const ids:string[]=[],states:string[]=[],numbers:string[]=[];
    for(const run of list.workflow_runs){
      const match=/^Flow ([0-9a-f-]{36})$/.exec(run.display_title||'');
      if(match){ids.push(match[1]);states.push(run.status==='completed'?'completed':'observed');numbers.push(String(run.id));}
      if(run.status!=='completed')runs.push({id:String(run.id),status:run.status,url:run.html_url});
    }
    if(ids.length)await env.DB.prepare(`UPDATE dispatches d SET state=r.state,run_id=r.run,updated_at=?
      FROM unnest(string_to_array(?,','),string_to_array(?,','),string_to_array(?,',')) AS r(id,state,run)
      WHERE d.id=r.id AND d.account_id=? AND (d.run_id IS NULL OR d.run_id=r.run) AND d.state<>'completed'`)
      .bind(now(),ids.join(','),states.join(','),numbers.join(','),a.id).run();
    if(list.workflow_runs.length<100)break;
    if(page>=10)conflict('Too many recent runs to verify capacity safely.');
  }
  // A paginated list can miss a known run. Never free its slot solely on that basis.
  const missing=(await env.DB.prepare(`SELECT id,run_id FROM dispatches WHERE account_id=? AND run_id IS NOT NULL
    AND state IN ('dispatched','observed','uncertain') AND NOT(run_id=ANY(string_to_array(?,','))) LIMIT 6`)
    .bind(a.id,runs.map(r=>r.id).join(',')).all<{id:string;run_id:string}>()).results;
  for(const known of missing){
    const run=await github(env,a,'/repos/'+a.repository+'/actions/runs/'+known.run_id);
    if(String(run.id)!==known.run_id)conflict('Unexpected GitHub run identity.');
    if(run.status!=='completed')runs.push({id:known.run_id,status:run.status,url:run.html_url});
    await env.DB.prepare('UPDATE dispatches SET state=?,updated_at=? WHERE id=? AND account_id=?')
      .bind(run.status==='completed'?'completed':'observed',now(),known.id,a.id).run();
  }
  const pending=await env.DB.prepare(`SELECT count(*) AS n FROM dispatches WHERE account_id=? AND
    ((run_id IS NULL AND state IN ('dispatching','dispatched','uncertain') AND updated_at>?) OR
    (run_id IS NOT NULL AND state<>'completed' AND NOT (run_id=ANY(string_to_array(?,',')))))`)
    .bind(a.id,now()-600,runs.map(r=>r.id).join(',')).first<number>('n');
  await env.DB.prepare("UPDATE accounts SET runs=?,checked_at=?,last_error=CASE WHEN state='ready' THEN NULL ELSE last_error END WHERE id=?").bind(JSON.stringify(runs),now(),a.id).run();
  return {account:a,runs,used:runs.length+(pending??0),starting:(pending??0)+runs.filter(r=>r.status!=='in_progress').length};
}
async function submit(env:Env,a:Account,key:string){
  const id=crypto.randomUUID();
  const reservation=await env.DB.prepare(`INSERT INTO dispatches(id,account_id,state,created_at,updated_at)
    SELECT ?,id,'dispatching',?,? FROM accounts WHERE id=? AND enabled=1 AND state='ready' AND max_workers=?
    AND EXISTS(SELECT 1 FROM pool_lock WHERE id=1 AND key=? AND expires_at>?)`)
    .bind(id,now(),now(),a.id,a.max_workers,key,now()+16).run();
  if(!reservation.meta.changes)conflict('Worker capacity changed. Refresh the pool.');
  try{
    const result=await github(env,a,'/repos/'+a.repository+workflow+'/dispatches','POST',{ref:a.branch,inputs:{dispatch_id:id}});
    await env.DB.prepare("UPDATE dispatches SET state='dispatched',run_id=?,updated_at=? WHERE id=? AND state='dispatching'")
      .bind(result?.workflow_run_id?String(result.workflow_run_id):null,now(),id).run();
  }catch(error){
    await env.DB.prepare("UPDATE dispatches SET state='uncertain',updated_at=? WHERE id=? AND state='dispatching'").bind(now(),id).run();
    throw error;
  }
  return id;
}
export async function pool(env:Env,mode:'inspect'|'auto'|'manual',target?:string){
  const key=random();
  const lock=await env.DB.prepare('UPDATE pool_lock SET key=?,expires_at=? WHERE id=1 AND (expires_at IS NULL OR expires_at<?)')
    .bind(key,now()+150,now()).run();
  if(!lock.meta.changes)return {state:'pending',submitted:[]};
  try{
    const accounts=(await env.DB.prepare("SELECT * FROM accounts WHERE state<>'removed' AND repository_id IS NOT NULL AND github_id IS NOT NULL ORDER BY updated_at,id").all<Account>()).results;
    if(target&&!accounts.some(a=>a.id===target&&a.enabled&&a.state==='ready'))conflict('Enable and sync this account first.');
    let total=await reconcileRemoved(env,accounts.find(account=>account.enabled&&!!account.token)),blocked=false;
    const members=[];
    for(let account of accounts){
      if(account.state!=='ready'&&!account.workflow_sha)continue;
      try{
        if(account.enabled&&account.state==='ready'&&account.worker_version!==workerVersion){
          await provision(env,account);
          account=(await env.DB.prepare('SELECT * FROM accounts WHERE id=?').bind(account.id).first<Account>())!;
        }
        const member=await inspect(env,account);
        members.push(member);
        total+=member.used;
      }catch(error){
        const message=error instanceof HTTPException?error.message:'Cannot check GitHub Actions.';
        await env.DB.prepare('UPDATE accounts SET last_error=? WHERE id=?').bind(message,account.id).run();
        if(target===account.id)throw error;
        if(account.enabled||JSON.parse(account.runs).length)blocked=true;
      }
    }
    if(mode==='inspect')return {state:'checked',total,submitted:[]};
    if(blocked)conflict('Could not verify every worker. Dispatch paused until GitHub responds.');
    const due=mode==='manual'?1:await env.DB.prepare(`SELECT
      (SELECT count(*) FROM jobs WHERE status='queued' AND available_at<=? AND attempts<max_attempts OR status='running' AND lease_until<?)
      +(SELECT count(*) FROM source_pages WHERE attempts<3 AND (status='queued' OR status='running' AND lease_until<?))
      +(SELECT count(*) FROM metadata_tasks WHERE status='queued' OR status='running' AND lease_until<?)
      +(SELECT count(*) FROM watchers WHERE enabled=1 AND coalesce(next_scan,0)<=? AND (scan_until IS NULL OR scan_until<?)) AS due`)
      .bind(now(),now(),now(),now(),now(),now()).first<number>('due')??0;
    const desired=mode==='manual'?1:Math.max(0,due-members.reduce((sum,m)=>sum+m.starting,0));
    const submitted=[];
    while(total<5&&submitted.length<desired){
      const next=members.filter(m=>m.account.state==='ready'&&m.account.enabled&&(!target||m.account.id===target)&&m.used<m.account.max_workers)
        .sort((a,b)=>a.used-b.used)[0];
      if(!next)break;
      submitted.push(await submit(env,next.account,key));
      next.used++;total++;
    }
    return {state:submitted.length?'dispatched':'capacity',submitted,total};
  }finally{
    await env.DB.prepare('UPDATE pool_lock SET key=NULL,expires_at=NULL WHERE id=1 AND key=?').bind(key).run();
  }
}
