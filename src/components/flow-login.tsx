'use client';

import {useState,useSyncExternalStore,type FormEvent} from 'react';
import {ArrowRight,LoaderCircle,Mail,ShieldCheck} from 'lucide-react';
import {api} from '@/lib/api';
import type {DashboardLogin} from '@/lib/flow-access';
import {Alert,AlertDescription} from './ui/alert';
import {Button} from './ui/button';
import {Field,FieldDescription,FieldGroup,FieldLabel} from './ui/field';
import {Input} from './ui/input';

const subscribeGoogleReturn=(refresh:()=>void)=>{window.addEventListener('popstate',refresh);return()=>window.removeEventListener('popstate',refresh);};
const googleReturn=()=>new URLSearchParams(window.location.search).get('flowGoogle')??'';
function FlowEmailSignIn({refresh,providerProof=false}:{refresh:()=>void;providerProof?:boolean}){
  const outcome=useSyncExternalStore(subscribeGoogleReturn,googleReturn,()=>'');
  const [selectedStage,setStage]=useState<'credentials'|'login-password'|'code'|'password'|null>(providerProof?'code':null);
  const stage=selectedStage??(outcome==='verify'?'code':'credentials');
  const [email,setEmail]=useState('');
  const [busy,setBusy]=useState(false),[formFailure,setFailure]=useState('');
  const failure=formFailure||(!selectedStage&&outcome==='failed'?'Google sign-in could not finish. Try again.':'');
  async function begin(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(busy)return;
    const values=new FormData(event.currentTarget),address=stage==='credentials'?String(values.get('email')??'').trim():email;
    const password=String(values.get('password')??'');
    setBusy(true);setFailure('');setEmail(address);
    try{
      if(stage==='credentials'){
        const options=await api<{passwordRequired:boolean}>('/auth/password/options',{email:address});
        if(options.passwordRequired){setStage('login-password');return;}
      }
      await api('/auth/password/start',{email:address,...(password?{password}:{})});setStage('code');
    }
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
  async function reset(){
    if(busy)return;setBusy(true);setFailure('');
    try{await api('/auth/password/start',{email});setStage('code');}
    catch(error){setFailure(error instanceof Error?error.message:'Could not send code.');}
    finally{setBusy(false);}
  }
  return <form onSubmit={stage==='credentials'||stage==='login-password'?begin:stage==='code'?verify:setPassword}>
    <fieldset disabled={busy} className="min-w-0"><FieldGroup>
      {stage==='credentials'?<>
        <Field><FieldLabel htmlFor="flow-email">Email</FieldLabel><Input id="flow-email" name="email" type="email" autoComplete="username" autoCapitalize="none" spellCheck={false} required maxLength={254}/></Field>
        <Button type="submit" className="w-full" disabled={busy}>{busy?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<Mail data-icon="inline-start"/>}{busy?'Please wait…':'Continue'}</Button>
      </>:stage==='login-password'?<>
        <Field><FieldLabel htmlFor="flow-password">Password</FieldLabel><Input id="flow-password" name="password" type="password" autoComplete="current-password" minLength={12} maxLength={256} required/></Field>
        <Button type="submit" className="w-full">{busy?'Please wait…':'Continue'}</Button>
        <Button type="button" variant="link" onClick={()=>void reset()}>Forgot password?</Button>
      </>:stage==='code'?<>
        <Field><FieldLabel htmlFor="flow-code">Email verification code</FieldLabel><Input id="flow-code" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" minLength={6} maxLength={6} required/></Field>        <Button type="submit" className="w-full">{busy?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<ShieldCheck data-icon="inline-start"/>}{busy?'Checking code…':'Verify email'}</Button>
        <button type="button" className="self-center text-xs underline underline-offset-4" onClick={()=>{setFailure('');setStage('credentials');}}>Use a different email or password</button>
      </>:<>
        <Field><FieldLabel htmlFor="flow-new-password">Create a Flow password</FieldLabel><Input id="flow-new-password" name="password" type="password" autoComplete="new-password" minLength={12} maxLength={256} required/><FieldDescription>Use at least 12 characters. This password is stored by Flow.</FieldDescription></Field>
        <Field><FieldLabel htmlFor="flow-confirm-password">Confirm password</FieldLabel><Input id="flow-confirm-password" name="confirm" type="password" autoComplete="new-password" minLength={12} maxLength={256} required/></Field>
        <Button type="submit" className="w-full">{busy?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<ArrowRight data-icon="inline-start"/>}{busy?'Saving password…':'Create password and sign in'}</Button>
      </>}
      {(stage==='code'||stage==='password')&&<Field><FieldLabel htmlFor="flow-authenticator">Authenticator or recovery code (if enabled)</FieldLabel><Input id="flow-authenticator" name="authenticator" maxLength={39}/></Field>}
      {failure&&<Alert variant="destructive"><AlertDescription role="alert">{failure}</AlertDescription></Alert>}
    </FieldGroup></fieldset>
  </form>;
}

export function FlowLogin({settings,refresh}:{settings?:DashboardLogin;refresh:()=>void}){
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
    <FlowEmailSignIn key={proofVersion} providerProof={proofVersion>0} refresh={refresh}/>

  </div>;
  return <Alert><AlertDescription>Sign-in is unavailable. Try again.</AlertDescription></Alert>;
}
