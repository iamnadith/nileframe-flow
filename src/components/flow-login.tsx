'use client';

import {useEffect,useState,useSyncExternalStore,type FormEvent} from 'react';
import {ArrowRight,LoaderCircle,Mail,ShieldCheck} from 'lucide-react';
import {api} from '@/lib/api';
import type {DashboardLogin} from '@/lib/flow-access';
import {Alert,AlertDescription} from './ui/alert';
import {Button} from './ui/button';
import {Field,FieldDescription,FieldGroup,FieldLabel} from './ui/field';
import {Input} from './ui/input';

const subscribeGoogleReturn=(refresh:()=>void)=>{window.addEventListener('popstate',refresh);return()=>window.removeEventListener('popstate',refresh);};
const googleReturn=()=>new URLSearchParams(window.location.search).get('flowGoogle')??'';
function FlowEmailSignIn({refresh,providerProof=false,onLink}:{refresh:()=>void;providerProof?:boolean;onLink?:()=>void}){
  const outcome=useSyncExternalStore(subscribeGoogleReturn,googleReturn,()=>'');
  const [selectedStage,setStage]=useState<'credentials'|'code'|'password'|null>(providerProof?'code':null);
  const stage=selectedStage??(outcome==='verify'?'code':'credentials');
  const [email,setEmail]=useState('');
  const [busy,setBusy]=useState(false),[formFailure,setFailure]=useState('');
  const failure=formFailure||(!selectedStage&&outcome==='failed'?'Google sign-in could not finish. Check your connected Flow account and try again.':'');
  async function begin(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(busy)return;
    const values=new FormData(event.currentTarget),address=String(values.get('email')??'').trim();
    const password=String(values.get('password')??'');
    setBusy(true);setFailure('');setEmail(address);
    try{await api('/auth/password/start',{email:address,...(password?{password}:{})});setStage('code');}
    catch(error){setFailure(error instanceof Error?error.message:'Flow sign-in could not start.');}
    finally{setBusy(false);}
  }
  async function verify(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(busy)return;
    const fields=new FormData(event.currentTarget),code=String(fields.get('code')??''),authenticator=String(fields.get('authenticator')??'');
    setBusy(true);setFailure('');
    try{
      const result=await api<{authenticated?:boolean;needsPassword?:boolean}>('/auth/password/verify',{code,...(authenticator?{authenticator}:{})});
      if(result.authenticated){refresh();return;}
      if(result.needsPassword)setStage('password');
      else throw new Error('Flow could not complete sign-in. Start again.');
    }catch(error){setFailure(error instanceof Error?error.message:'The verification code could not be checked.');}
    finally{setBusy(false);}
  }
  async function setPassword(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(busy)return;
    const values=new FormData(event.currentTarget),password=String(values.get('password')??''),confirm=String(values.get('confirm')??'');
    if(password!==confirm){setFailure('The passwords do not match.');return;}
    setBusy(true);setFailure('');
    try{await api('/auth/password/complete',{password,...(values.get('authenticator')?{authenticator:String(values.get('authenticator'))}:{})});refresh();}
    catch(error){setFailure(error instanceof Error?error.message:'Flow could not save the password.');}
    finally{setBusy(false);}
  }
  return <form onSubmit={stage==='credentials'?begin:stage==='code'?verify:setPassword}>
    <fieldset disabled={busy} className="min-w-0"><FieldGroup>
      {stage==='credentials'?<>
        <Field><FieldLabel htmlFor="flow-email">Email</FieldLabel><Input id="flow-email" name="email" type="email" autoComplete="username" autoCapitalize="none" spellCheck={false} required maxLength={254}/><FieldDescription>First time here? Connect your Media Panel account below before requesting a Flow verification code.</FieldDescription></Field>
        <Field><FieldLabel htmlFor="flow-password">Password</FieldLabel><Input id="flow-password" name="password" type="password" autoComplete="current-password" minLength={12} maxLength={256} placeholder="Leave blank to set or reset your password by email"/></Field>
        <Button type="submit" className="w-full">{busy?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<Mail data-icon="inline-start"/>}{busy?'Sending verification…':'Sign in with Flow'}</Button>
      </>:stage==='code'?<>
        <Field><FieldLabel htmlFor="flow-code">Email verification code</FieldLabel><Input id="flow-code" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" minLength={6} maxLength={6} required/><FieldDescription>If {email||'your email'} is linked to a connected Flow account, a six-digit code will arrive. Check spam as well. A first-time account must be connected before Flow can send its code.</FieldDescription></Field>
        {onLink&&<Button type="button" variant="outline" onClick={onLink}>Connect your panel account</Button>}
        <Button type="submit" className="w-full">{busy?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<ShieldCheck data-icon="inline-start"/>}{busy?'Checking code…':'Verify email'}</Button>
        <button type="button" className="self-center text-xs underline underline-offset-4" onClick={()=>{setFailure('');setStage('credentials');}}>Use a different email or password</button>
      </>:<>
        <Field><FieldLabel htmlFor="flow-new-password">Create a Flow password</FieldLabel><Input id="flow-new-password" name="password" type="password" autoComplete="new-password" minLength={12} maxLength={256} required/><FieldDescription>Use at least 12 characters. This password is stored by Flow.</FieldDescription></Field>
        <Field><FieldLabel htmlFor="flow-confirm-password">Confirm password</FieldLabel><Input id="flow-confirm-password" name="confirm" type="password" autoComplete="new-password" minLength={12} maxLength={256} required/></Field>
        <Button type="submit" className="w-full">{busy?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<ArrowRight data-icon="inline-start"/>}{busy?'Saving password…':'Create password and sign in'}</Button>
      </>}
      {stage!=='credentials'&&<Field><FieldLabel htmlFor="flow-authenticator">Authenticator or recovery code (if enabled)</FieldLabel><Input id="flow-authenticator" name="authenticator" maxLength={39}/></Field>}
      {failure&&<Alert variant="destructive"><AlertDescription role="alert">{failure}</AlertDescription></Alert>}
    </FieldGroup></fieldset>
  </form>;
}

function PanelIdentityLink({settings}:{settings:DashboardLogin}){
  const [busy,setBusy]=useState(false),[failure,setFailure]=useState('');
  useEffect(()=>{const restore=()=>setBusy(false);window.addEventListener('pageshow',restore);return()=>window.removeEventListener('pageshow',restore);},[]);
  async function start(method:'dashboard'|'password'|'google'|'passkey'|'email'){
    if(busy)return;setBusy(true);setFailure('');
    try{
      const response=await api<{url:string}>('/auth/dashboard',{method});
      const target=new URL(response.url);
      if(!settings.dashboard||target.origin!==settings.dashboard||target.pathname!=='/oauth/authorize'||
        target.username||target.password||target.searchParams.get('method')!==method)
        throw new Error('The connected Dashboard origin changed. Refresh Flow and try again.');
      location.assign(target.href);
    }catch(error){setFailure(error instanceof Error?error.message:'Could not connect the panel account.');setBusy(false);}
  }
  if(settings.flowEmailPassword)return <div className="flex flex-col gap-3">
    {failure&&<Alert variant="destructive"><AlertDescription role="alert">{failure}</AlertDescription></Alert>}
    <Button type="button" variant="outline" className="w-full" onClick={()=>void start('dashboard')} disabled={busy}>
      {busy?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<ShieldCheck data-icon="inline-start"/>}
      {busy?'Opening panel account connection…':'Connect Media Panel account'}
    </Button>
    <p className="text-xs leading-relaxed text-muted-foreground">Dashboard confirms your panel account and access for this connection. Your normal sign-in methods belong to Flow.</p>
  </div>;
  const methods=settings.methods;
  const available:('password'|'google'|'passkey'|'email')[]=[];
  if(methods?.password)available.push('password');
  if(methods?.google)available.push('google');
  if(methods?.passkey)available.push('passkey');
  if(methods?.email)available.push('email');
  const labels={password:'Sign in with email and password',google:'Continue with Google',passkey:'Sign in with a passkey',email:'Email me a sign-in link'};
  if(!available.length)return <Alert><AlertDescription>The connected Dashboard has no sign-in method enabled for this Flow connection. Enable email and password sign-in in the panel, then refresh this page.</AlertDescription></Alert>;
  return <div className="flex flex-col gap-3">
    {failure&&<Alert variant="destructive"><AlertDescription role="alert">{failure}</AlertDescription></Alert>}
    {available.map(method=><Button key={method} type="button" variant={method==='password'?'default':'outline'} className="w-full" onClick={()=>void start(method)} disabled={busy}>
      {busy?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<ShieldCheck data-icon="inline-start"/>}
      {busy?'Opening Dashboard sign-in…':labels[method]}
    </Button>)}
    <p className="text-center text-xs leading-relaxed text-muted-foreground">
      Sign-in and verification happen in the connected Media Panel. Flow syncs the email and eligible panel administrator access after you sign in.
    </p>
  </div>;
}

export function FlowLogin({settings,refresh}:{settings?:DashboardLogin;refresh:()=>void}){
  const [linkOpen,setLinkOpen]=useState(false);
  const [googlePending,setGooglePending]=useState(false),[googleError,setGoogleError]=useState('');
  const [passkeyPending,setPasskeyPending]=useState(false),[proofVersion,setProofVersion]=useState(0);
  async function passkey(){
    if(passkeyPending)return;setPasskeyPending(true);setGoogleError('');
    try{
      const {startAuthentication}=await import('@simplewebauthn/browser');
      const request=await api<{options:Parameters<typeof startAuthentication>[0]['optionsJSON'];challengeId:string}>('/auth/passkey/options',{});
      const response=await startAuthentication({optionsJSON:request.options});
      await api('/auth/passkey/verify',{challengeId:request.challengeId,response});setProofVersion(value=>value+1);
    }catch(error){setGoogleError(error instanceof Error?error.message:'Passkey sign-in could not finish.');}
    finally{setPasskeyPending(false);}
  }
  async function google(){
    if(googlePending)return;setGooglePending(true);setGoogleError('');
    try{const result=await api<{url:string}>('/auth/google/start',{});const target=new URL(result.url);
      if(target.origin!=='https://accounts.google.com')throw new Error('Invalid Google sign-in destination.');
      window.location.assign(target.href);
    }catch(error){setGoogleError(error instanceof Error?error.message:'Google sign-in could not start.');setGooglePending(false);}
  }
  if(settings?.flowEmailPassword)return <div className="flex min-w-0 flex-col gap-4">
    {settings.flowPasskeys&&<Button variant="outline" disabled={passkeyPending} onClick={()=>void passkey()}>{passkeyPending?'Checking passkey…':'Sign in with a Flow passkey'}</Button>}
    {settings.flowGoogle&&<Button variant="outline" disabled={googlePending} onClick={()=>void google()}>{googlePending?'Opening Google…':'Continue with Google'}</Button>}
    {googleError&&<Alert variant="destructive"><AlertDescription role="alert">{googleError}</AlertDescription></Alert>}
    <FlowEmailSignIn key={proofVersion} providerProof={proofVersion>0} refresh={refresh} onLink={settings.enabled&&settings.dashboard?()=>setLinkOpen(true):undefined}/>
    {settings.enabled&&settings.dashboard&&<details open={linkOpen} onToggle={event=>setLinkOpen(event.currentTarget.open)} className="group rounded-md border px-3 py-2.5">
      <summary className="cursor-pointer text-sm font-medium">First-time setup or panel account recovery</summary>
      <div className="mt-3 flex min-w-0 flex-col gap-3 border-t pt-3">
        <p className="text-xs leading-relaxed text-muted-foreground">
          Use your eligible Media Panel account to link it to this Flow installation. Your Flow email and password remain separate.
        </p>
        <PanelIdentityLink settings={settings}/>
      </div>
    </details>}
  </div>;
  if(settings?.enabled&&settings.dashboard)return <PanelIdentityLink settings={settings}/>;
  return <Alert><AlertDescription>Flow could not load the connected Media Panel sign-in options. Check the Dashboard connection, then refresh and retry.</AlertDescription></Alert>;
}
