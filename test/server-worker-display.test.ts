import test from 'node:test';
import assert from 'node:assert/strict';
import {checkServerRuntime,serverWorkerInvocation,shouldLaunchDedicatedBrowse} from '../src/server/server-workers';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';

test('a private display wraps only an explicitly opted-in Linux worker',()=>{
  for(const platform of ['win32','darwin'] as const){
    const launch=serverWorkerInvocation('/fixture/python',false,platform,true);
    assert.equal(launch.command,'/fixture/python');assert.equal(launch.privateDisplay,false);assert.equal(launch.args[0],'-I');
  }
  assert.equal(serverWorkerInvocation('/fixture/python',false,'linux',false).command,'/fixture/python');
  const launch=serverWorkerInvocation('/fixture/python',false,'linux',true);
  assert.equal(launch.command,'/usr/bin/xvfb-run');assert.equal(launch.privateDisplay,true);
  assert.match(launch.args[2],/-nolisten tcp/);assert.equal(launch.args[3],'/fixture/python');
  assert.equal(launch.args.includes('--check'),false);
});

test('server preflight uses the same private display command without a credential argument',()=>{
  const check=serverWorkerInvocation('/fixture/python',true,'linux',true);
  assert.equal(check.privateDisplay,true);assert.equal(check.args.at(-1),'--check');
  assert.equal(check.args[3],'/fixture/python');assert.equal(check.args[4],'-I');
  assert.match(check.args.at(-2)!,/^[a-f0-9]{64}$/);
});

test('a local browse process is only added when no shared worker can serve browse work',()=>{
  assert.equal(shouldLaunchDedicatedBrowse(true,0,0),true);
  assert.equal(shouldLaunchDedicatedBrowse(true,1,0),false);
  assert.equal(shouldLaunchDedicatedBrowse(true,0,1),false);
  assert.equal(shouldLaunchDedicatedBrowse(false,0,0),false);
});

test('runtime preflight rejects failed or missing processes and accepts a clean exit',async()=>{
  const invocation={command:process.execPath,args:['-e','process.exit(0)'],privateDisplay:false};
  await checkServerRuntime(invocation);
  await assert.rejects(checkServerRuntime({...invocation,args:['-e','process.exit(7)']}),/check failed/);
  await assert.rejects(checkServerRuntime({...invocation,command:join(tmpdir(),'flow-no-such-executable-'+crypto.randomUUID())}),/ENOENT/);
});

test('runtime preflight kills its timed-out subprocess without killing the caller',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'flow-preflight-'));
  try{
    const path=join(directory,'pid');
    const code='require("node:fs").writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)';
    await assert.rejects(checkServerRuntime({command:process.execPath,args:['-e',code,path],privateDisplay:false},2000),/timed out/);
    const pid=Number(await readFile(path,'utf8'));
    let alive=true;
    for(let i=0;i<50;i++){
      try{process.kill(pid,0);}catch{alive=false;break;}
      await delay(20);
    }
    assert.equal(alive,false,'preflight process must not outlive its timeout');
    assert.doesNotThrow(()=>process.kill(process.pid,0));
  }finally{await rm(directory,{recursive:true,force:true});}
});
