'use client';

import {createContext,useContext,useEffect,useState,useSyncExternalStore,type FormEvent,type ReactNode} from 'react';
import {ArrowRight,Eye,EyeOff,LoaderCircle} from 'lucide-react';
import Link from 'next/link';
import {api,useResource,type ApiError} from '@/lib/api';
import type {DashboardMember,DashboardLogin,FlowAccessStatus} from '@/lib/flow-access';
import {sessionCheckInterrupted} from '@/lib/session-access';
import {Alert,AlertDescription,AlertTitle} from './ui/alert';
import {Button} from './ui/button';
import {Field,FieldDescription,FieldGroup,FieldLabel} from './ui/field';
import {Input} from './ui/input';
import {InputGroup,InputGroupAddon,InputGroupButton,InputGroupInput} from './ui/input-group';
import {FlowLogin} from './flow-login';

function subscribeTheme(refresh:()=>void){
  const system=window.matchMedia('(prefers-color-scheme: dark)');
  system.addEventListener('change',refresh);
  window.addEventListener('flow-theme',refresh);
  window.addEventListener('storage',refresh);
  return ()=>{
    system.removeEventListener('change',refresh);
    window.removeEventListener('flow-theme',refresh);
    window.removeEventListener('storage',refresh);
  };
}
function currentTheme(){
  try{
    const theme=localStorage.getItem('flow-theme');
    if(theme==='dark'||theme==='light')return theme==='dark';
  }catch{/* The browser may block storage. */}
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}
export const useFlowTheme=()=>useSyncExternalStore(subscribeTheme,currentTheme,()=>false);

const Account=createContext<DashboardMember|undefined>(undefined);
export const useMember=()=>useContext(Account);

function notice(){
  if(typeof window==='undefined')return '';
  switch(new URLSearchParams(location.search).get('signIn')){
    case 'denied':return 'Sign-in was cancelled or panel access changed. Check your Media Panel account and try again.';
    case 'expired':return 'This panel access request expired or was already used. Start again in this tab.';
    case 'unavailable':return 'Flow could not confirm the connected panel account. Please try again.';
    case 'disconnected':return 'Your account was disconnected from Flow.';
    case 'revoke':return 'Disconnected locally. Confirm the application revocation in Media Panel before reconnecting.';
    default:return '';
  }
}

function OperatorForm({setup,refresh}:{setup:boolean;refresh:()=>void}){
  const [busy,setBusy]=useState(false),[visible,setVisible]=useState(false),[failure,setFailure]=useState('');
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(busy)return;
    const values=Object.fromEntries(new FormData(event.currentTarget));
    if(setup&&values.password!==values.confirm){setFailure('The passwords do not match.');return;}
    setBusy(true);setFailure('');
    try{
      await api(setup?'/setup':'/login',values);
      if(location.search.includes('signIn='))history.replaceState(null,'','/');
      refresh();
    }catch(caught){setFailure(caught instanceof Error?caught.message:'Sign-in failed.');refresh();}
    finally{setBusy(false);}
  }
  return <form onSubmit={submit}><fieldset disabled={busy} className="min-w-0"><FieldGroup>
    {setup&&<Field><FieldLabel htmlFor="initial-key">Installation key</FieldLabel><Input id="initial-key" name="key" type="password" autoComplete="off" minLength={24} maxLength={256} required/><FieldDescription>Use the setup key configured on your server.</FieldDescription></Field>}
    <Field><FieldLabel htmlFor="operator">Username</FieldLabel><Input id="operator" name="username" autoComplete="username" minLength={3} maxLength={64} pattern="[A-Za-z0-9_.\-]+" required/></Field>
    <Field><FieldLabel htmlFor="password">Password</FieldLabel>
      <InputGroup>
        <InputGroupInput id="password" name="password" type={visible?'text':'password'} autoComplete={setup?'new-password':'current-password'} minLength={12} maxLength={256} required/>
        <InputGroupAddon align="inline-end" className="pr-1 has-[>button]:mr-0"><InputGroupButton type="button" size="icon-xs" aria-label={visible?'Hide password':'Show password'} onClick={()=>setVisible(value=>!value)}>{visible?<EyeOff/>:<Eye/>}</InputGroupButton></InputGroupAddon>
      </InputGroup>
      {setup&&<FieldDescription>Use at least 12 characters.</FieldDescription>}
    </Field>
    {setup&&<Field><FieldLabel htmlFor="confirm">Confirm password</FieldLabel><Input id="confirm" name="confirm" type={visible?'text':'password'} autoComplete="new-password" required/></Field>}
    {failure&&<Alert variant="destructive"><AlertDescription role="alert">{failure}</AlertDescription></Alert>}
    <Button type="submit" disabled={busy}>{busy&&<LoaderCircle className="animate-spin" data-icon="inline-start"/>}{setup?'Create administrator':'Sign in'}{!busy&&<ArrowRight data-icon="inline-end"/>}</Button>
  </FieldGroup></fieldset></form>;
}

export function SessionWorkspace({children,member,operatorOnly=false,error,onRetry}:{
  children?:ReactNode;member?:DashboardMember;operatorOnly?:boolean;error?:ApiError;onRetry:()=>void;
}){
  if(operatorOnly&&member&&!member.installationOwner)return <main className="flow-auth mx-auto flex min-h-svh w-full max-w-sm flex-col justify-center gap-4 p-6"><Alert><AlertTitle>Installation owner access required</AlertTitle><AlertDescription>Worker desktops are managed by this Flow installation’s owner.</AlertDescription></Alert><Link className="text-sm underline" href="/">Return to Flow</Link></main>;
  // Do not reuse another account's cached query results, drafts or dialogs.
  const identity=member?JSON.stringify([member.connectionId,member.panels.map(panel=>[panel.id,panel.role])]):'operator';
  return <Account.Provider key={identity} value={member}>
    {error&&<Alert variant="destructive" className="fixed inset-x-4 top-4 z-[100] mx-auto max-w-lg">
      <AlertTitle>Panel access temporarily unavailable</AlertTitle>
      <AlertDescription><p>Your session and unsaved work are preserved. Actions are paused until Flow can verify access again.</p>
        <Button variant="outline" size="sm" onClick={onRetry}>Retry access check</Button>
      </AlertDescription>
    </Alert>}
    <div className="contents" inert={!!error} aria-busy={!!error}>{children}</div>
  </Account.Provider>;
}

export function AccessGate({children,operatorOnly=false}:{children:ReactNode;operatorOnly?:boolean}){
  const dark=useFlowTheme();
  useEffect(()=>{document.documentElement.classList.toggle('dark',dark);},[dark]);
  // Read auth state once on entry. Global workspace refresh events and polling
  // must not repeatedly restart the sign-in handoff while the user is here.
  const {data,error,refresh}=useResource<FlowAccessStatus>('/auth/status',true,0,undefined,false);
  const options=useResource<DashboardLogin>('/auth/options',!!data?.initialized&&!data.authenticated,0,undefined,false);
  useEffect(()=>{
    const expired=()=>location.replace('/');
    window.addEventListener('flow-session-expired',expired);
    window.addEventListener('flow-access-changed',refresh);
    return()=>{
      window.removeEventListener('flow-session-expired',expired);
      window.removeEventListener('flow-access-changed',refresh);
    };
  },[refresh]);
  if(data?.authenticated&&(!error||sessionCheckInterrupted(error)))return <SessionWorkspace member={data.member} operatorOnly={operatorOnly} error={error} onRetry={refresh}>{children}</SessionWorkspace>;
  const setup=!!data&&!data.initialized;
  const local=setup;
  const waiting=!data||!setup&&!options.data&&!options.error;
  const message=notice();
  return <main className="flow-auth mx-auto flex min-h-svh w-full flex-col items-center justify-center p-4 sm:p-6 md:p-10">
    <section className="flex w-full min-w-0 max-w-[22rem] flex-col gap-6">
      {(setup||error||waiting||options.error)&&<header className="flex w-full flex-col items-center gap-2 text-center">
        <Link href="/" prefetch={false} aria-label="Nileframe Flow home" className="mb-2 flex items-center justify-center">
          <svg width={48} height={24*48/28} viewBox="0 0 28 24" fill="none" stroke="currentColor" aria-hidden>
            <rect x="5.5" y="6.5" width="17" height="11" rx="1"/><path d="M5 3.5h18M5 20.5h18"/>
          </svg>
        </Link>
        <h1 className="text-2xl leading-[1.2] font-semibold tracking-[-.035em] wrap-anywhere">
          {setup?'Set up your workspace':'Sign in to Flow'}
        </h1>
        {local&&<p className="max-w-xs text-[.8125rem] leading-relaxed text-muted-foreground">
          {setup?'Initialize this Flow installation with its setup key.':'Use an account with administrator access to a connected Media Panel.'}
        </p>}
      </header>}
      {message&&!error&&<Alert><AlertDescription role="status">{message}</AlertDescription></Alert>}
      {error?<Alert variant="destructive">
        <AlertTitle>Access check unavailable</AlertTitle><AlertDescription>
          <p>{error.message}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={refresh}>Retry</Button>
            <Button variant="outline" size="sm" onClick={async()=>{try{await api('/logout',{});location.replace('/');}catch{refresh();}}}>Sign out</Button>
          </div>
        </AlertDescription>
      </Alert>:<>
        {waiting?<div role="status" className="flex items-center justify-center gap-2 py-3 text-muted-foreground"><LoaderCircle className="size-4 animate-spin"/>Checking access…</div>:
          local?<OperatorForm key="setup" setup refresh={refresh}/>:
            options.error?<Alert variant="destructive"><AlertDescription>
              Flow sign-in options could not be checked. <Button variant="outline" size="sm" onClick={options.refresh}>Retry</Button>
            </AlertDescription></Alert>:
            options.data&&<FlowLogin settings={options.data} refresh={refresh}/>}
      </>}
    </section>
  </main>;
}
