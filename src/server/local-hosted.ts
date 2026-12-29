import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {boundedJson,digest,now,random} from './security';
import type {ContextEnv} from './types';
import {workerSource} from './worker-source';

const external="EXISTS(SELECT 1 FROM accounts WHERE id='flow:server' AND state IN ('local-only','mixed'))";
const sha=(source:string)=>createHash('sha256').update(source).digest('hex');
async function bootstrap(){
  const text=await readFile('workers/local-hosted.py','utf8');
  return text.replaceAll('\r\n','\n').replace('__FLOW_WORKER__',Buffer.from(workerSource).toString('base64'));
}
// The command is assembled only from the validated HTTPS origin, digest and base64url ticket.
export function windowsLauncher(command:string){
  return [
    '@echo off','setlocal DisableDelayedExpansion',
    'echo Nileframe Flow - Local hosted',
    'echo Keep this window open. Press Ctrl+C to stop.',
    'if not defined FLOW_LOCAL_HOME set "FLOW_LOCAL_HOME=%~dp0.nileframe-flow"',
    'if not exist "%FLOW_LOCAL_HOME%\\temp" mkdir "%FLOW_LOCAL_HOME%\\temp"',
    'if not exist "%FLOW_LOCAL_HOME%\\temp" goto failed',
    'set "TEMP=%FLOW_LOCAL_HOME%\\temp"','set "TMP=%TEMP%"',
    'set "PIP_CACHE_DIR=%FLOW_LOCAL_HOME%\\pip"',
    'cd /d "%SystemRoot%\\System32" || goto failed',
    'py -3.12 -I -c "import sys" >nul 2>&1 && goto chrome',
    'if exist "%LocalAppData%\\Programs\\Python\\Python312\\python.exe" goto chrome',
    'echo Installing Python 3.12 with Windows Package Manager...',
    'winget install --id Python.Python.3.12 --exact --source winget --scope user || goto failed',
    ':chrome',
    'if exist "%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe" goto launch',
    'if exist "%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe" goto launch',
    'if exist "%LocalAppData%\\Google\\Chrome\\Application\\chrome.exe" goto launch',
    'echo Installing Google Chrome with Windows Package Manager...',
    'winget install --id Google.Chrome --exact --source winget || goto failed',
    ':launch',
    'set "FLOW_LOCAL_VISIBLE=0"',
    'echo Visible Chrome shows source pages on this screen for the entire session.',
    'choice /C YN /N /T 15 /D N /M "Open visible Chrome for direct manual verification? [Y/N] Default N: "',
    'if "%ERRORLEVEL%"=="1" set "FLOW_LOCAL_VISIBLE=1"',
    'if exist "%LocalAppData%\\Programs\\Python\\Python312\\python.exe" goto direct',
    'py -3.12 '+command,'goto result',
    ':direct','"%LocalAppData%\\Programs\\Python\\Python312\\python.exe" '+command,
    ':result','if not errorlevel 1 exit /b 0',
    ':failed','echo Setup stopped. Check the error above, free disk space and Windows App Installer.',
    'echo If the pairing code expired, download a new launcher from Workers.','pause','exit /b 1',''
  ].join('\r\n');
}
export function windowsSetupCommand(launcher:string){
  // PowerShell passes the batch file through cmd without re-parsing Python's
  // quoting. Both entry points therefore run the exact same prerequisite setup.
  const encoded=Buffer.from(launcher,'utf8').toString('base64');
  return "& { $ErrorActionPreference='Stop'; if (!$env:FLOW_LOCAL_HOME) { $env:FLOW_LOCAL_HOME=Join-Path ([Environment]::GetFolderPath('UserProfile')) '.nileframe-flow' }; "+
    "$setupDir=Join-Path $env:FLOW_LOCAL_HOME 'launchers'; New-Item -ItemType Directory -Force -Path $setupDir | Out-Null; "+
    "$setupFile=Join-Path $setupDir (([guid]::NewGuid().ToString())+'.cmd'); "+
    "[IO.File]::WriteAllBytes($setupFile,[Convert]::FromBase64String('"+encoded+"')); "+
    "try { & $env:ComSpec /d /c ('\"'+$setupFile+'\"'); if ($LASTEXITCODE -ne 0) { throw 'Flow setup stopped. Check the error above.' } } "+
    "finally { Remove-Item -LiteralPath $setupFile -Force -ErrorAction SilentlyContinue } }";
}
export const localAdmin=new Hono<ContextEnv>();
export const localConnect=new Hono<ContextEnv>();
localAdmin.post('/pair',async c=>{
  const origin=new URL(c.env.PUBLIC_ORIGIN);
  if(origin.protocol!=='https:'||origin.origin!==c.env.PUBLIC_ORIGIN||!/^[a-zA-Z0-9.:/-]+$/.test(origin.origin))
    throw new HTTPException(409,{message:'Local hosted requires an HTTPS public origin.'});
  const key=random(),id='local:'+crypto.randomUUID(),expires=now()+1800;
  const fingerprint=sha(await bootstrap());
  const saved=await c.env.DB.prepare(`INSERT INTO accounts(id,login,token,enabled,state,updated_at,sync_key,sync_until)
    SELECT ?,?,'',0,'pairing',?,?,? WHERE ${external} RETURNING id`)
    .bind(id,'Local '+id.slice(6,14),now(),await digest(key),expires).first();
  if(!saved)throw new HTTPException(409,{message:'Enable External workers and Local hosted first.'});
  // Only the digest of the one-time code is retained. Never include it in a URL.
  // Startup has no worker module yet. Order addresses for this single download,
  // then restore the resolver before executing the verified bootstrap.
  const program="import sys,hashlib,socket as n,urllib.request as u;g=n.getaddrinfo;n.getaddrinfo=lambda *a,**k:sorted(g(*a,**k),key=lambda r:r[0]!=n.AF_INET);s=u.urlopen(u.Request('"+origin.origin+"/api/worker/local/bootstrap.py',headers={'User-Agent':'NileframeFlow/0.1'}),timeout=60).read();n.getaddrinfo=g;hashlib.sha256(s).hexdigest()=='"+fingerprint+"' or sys.exit('Flow changed. Generate another command.');exec(s)";
  const command='-I -c "'+program+'" '+origin.origin+' '+key;
  c.header('Cache-Control','no-store');
  const launcher=windowsLauncher(command);
  return c.json({expires,id,command,launcher,windowsCommand:windowsSetupCommand(launcher)});
});
localAdmin.post('/disconnect',async c=>{
  const {id}=z.object({id:z.string().regex(/^local:[a-f0-9-]{36}$/)}).parse(await boundedJson(c.req.raw));
  await c.env.DB.prepare("UPDATE accounts SET enabled=0,token='',sync_key=NULL,state='offline' WHERE id=?").bind(id).run();
  return c.json({ok:true});
});
localConnect.get('/bootstrap.py',async c=>c.text(await bootstrap()));
localConnect.post('/register',async c=>{
  const {key,version}=z.object({key:z.string().regex(/^[\w-]{43}$/),version:z.string().length(64)}).parse(await boundedJson(c.req.raw));
  if(version!==sha(workerSource))throw new HTTPException(409,{message:'Generate a new command for this release.'});
  const token=random(),session=await digest(token),at=now();
  const workers=await Promise.all((['browse','transfer'] as const).map(async purpose=>{
    const secret=random();
    return {run:'device-'+crypto.randomUUID(),purpose,token:secret,hash:await digest(secret)};
  }));
  const [registered]=await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE accounts SET enabled=1,state='ready',token=?,sync_key=NULL,sync_until=?,checked_at=?,updated_at=?
      WHERE id LIKE 'local:%' AND state='pairing' AND sync_key=? AND sync_until>? AND ${external} RETURNING id`)
      .bind(session,at+21600,at,at,await digest(key),at),
    ...workers.map(w=>c.env.DB.prepare(`INSERT INTO worker_credentials(hash,account_id,run_id,purpose,expires_at,last_seen)
      SELECT ?,id,?,?,?,? FROM accounts WHERE id LIKE 'local:%' AND token=? AND enabled=1`)
      .bind(w.hash,w.run,w.purpose,at+90,at,session)),
  ]);
  if(!registered.meta.changes)throw new HTTPException(401,{message:'Invalid, used or expired pairing code.'});
  return c.json({token,workers:workers.map(w=>({purpose:w.purpose,run:w.run,token:w.token}))});
});
localConnect.post('/presence',async c=>{
  const {stop}=z.object({stop:z.boolean()}).parse(await boundedJson(c.req.raw));
  const secret=c.req.header('authorization')?.match(/^Bearer ([\w-]{43})$/)?.[1];
  if(!secret)throw new HTTPException(401);
  const at=now();
  const row=await c.env.DB.prepare(`WITH live AS (
    UPDATE accounts SET checked_at=?,enabled=?,state=?,token=CASE WHEN ?=1 THEN '' ELSE token END
    WHERE id LIKE 'local:%' AND token=? AND enabled=1 AND sync_until>? AND checked_at>? AND ${external} RETURNING id,sync_until
    ) UPDATE worker_credentials w SET expires_at=least(?,live.sync_until)
      FROM live WHERE w.account_id=live.id AND w.expires_at>? RETURNING w.run_id`)
    .bind(at,stop?0:1,stop?'offline':'ready',Number(stop),await digest(secret),at,at-90,stop?at:at+90,at).all();
  if(!row.results.length)throw new HTTPException(401);
  return c.json({ok:true});
});
