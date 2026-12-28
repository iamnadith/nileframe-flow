import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {windowsLauncher,windowsSetupCommand} from '../src/server/local-hosted';

test('copied PowerShell setup executes the launcher with spaced paths and cleans up', {skip:process.platform!=='win32'}, async()=>{
  const home=await mkdtemp(join(tmpdir(),'Flow setup test '));
  try{
    for(const code of [0,7]){
      const launcher='@echo off\r\necho verified> "%FLOW_LOCAL_HOME%\\proof.txt"\r\nexit /b '+code+'\r\n';
      const script=join(home,'command.ps1');
      await writeFile(script,windowsSetupCommand(launcher));
      const run=spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',script],{
        env:{...process.env,FLOW_LOCAL_HOME:home},encoding:'utf8',windowsHide:true,timeout:30000,
      });
      assert.equal(run.error,undefined);
      assert.equal(run.status===0,code===0,run.stdout+run.stderr);
      assert.equal((await readFile(join(home,'proof.txt'),'utf8')).trim(),'verified');
      assert.deepEqual(await readdir(join(home,'launchers')),[]);
    }
  }finally{await rm(home,{recursive:true,force:true});}
});

test('copied setup runs the actual Windows launcher and Python command', {skip:process.platform!=='win32'}, async t=>{
  if(spawnSync('py',['-3.12','-I','-c','import sys'],{windowsHide:true}).status!==0 ||
      ![process.env.ProgramFiles,process.env['ProgramFiles(x86)'],process.env.LOCALAPPDATA].some(root=>root&&existsSync(join(root,'Google/Chrome/Application/chrome.exe')))){
    t.skip('Existing Python 3.12 and Chrome are needed; this test does not install system software.');return;
  }
  const home=await mkdtemp(join(tmpdir(),'Flow real setup '));
  try{
    const code="import os,pathlib;pathlib.Path(os.environ['FLOW_LOCAL_HOME'],'python-proof.txt').write_text('verified')";
    const script=join(home,'command.ps1');
    await writeFile(script,windowsSetupCommand(windowsLauncher('-I -c "'+code+'"')));
    const run=spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',script],{
      env:{...process.env,FLOW_LOCAL_HOME:home},encoding:'utf8',windowsHide:true,timeout:30000,
    });
    assert.equal(run.status,0,run.stdout+run.stderr);
    assert.equal(await readFile(join(home,'python-proof.txt'),'utf8'),'verified');
    assert.deepEqual(await readdir(join(home,'launchers')),[]);
  }finally{await rm(home,{recursive:true,force:true});}
});
