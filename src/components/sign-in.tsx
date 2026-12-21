'use client';

import {useEffect,useState,type FormEvent,type ReactNode} from 'react';
import {ArrowRight,Eye,EyeOff,LoaderCircle,ShieldCheck,Workflow} from 'lucide-react';
import {api,useResource} from '@/lib/api';
import {Alert,AlertDescription,AlertTitle} from './ui/alert';
import {Badge} from './ui/badge';
import {Button} from './ui/button';
import {Card,CardContent,CardDescription,CardHeader,CardTitle} from './ui/card';
import {Field,FieldDescription,FieldGroup,FieldLabel} from './ui/field';
import {Input} from './ui/input';
import {InputGroup,InputGroupAddon,InputGroupButton,InputGroupInput} from './ui/input-group';

export function AccessGate({children}:{children:ReactNode}){
  const {data,error,refresh}=useResource<{initialized:boolean;authenticated:boolean}>('/auth/status',true,30000);
  const [busy,setBusy]=useState(false),[visible,setVisible]=useState(false),[failure,setFailure]=useState('');
  useEffect(()=>{
    const expired=()=>location.replace('/');
    window.addEventListener('flow-session-expired',expired);
    return()=>window.removeEventListener('flow-session-expired',expired);
  },[]);
  if(data?.authenticated)return children;
  const setup=data&&!data.initialized;
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(busy)return;
    const values=Object.fromEntries(new FormData(event.currentTarget));
    if(setup&&values.password!==values.confirm){setFailure('The passwords do not match.');return;}
    setBusy(true);setFailure('');
    try{await api(setup?'/setup':'/login',values);refresh();}
    catch(caught){setFailure(caught instanceof Error?caught.message:'Sign-in failed.');refresh();}
    finally{setBusy(false);}
  }
  return <main className="flex min-h-svh flex-col bg-sidebar">
    <header className="flex h-16 items-center justify-between border-b px-5 sm:px-8"><div className="flex items-center gap-2.5"><span className="grid size-7 place-items-center rounded-md bg-primary text-primary-foreground"><Workflow className="size-4"/></span><span className="text-sm font-semibold tracking-tight">Nileframe <span className="font-normal text-muted-foreground">Flow</span></span></div><Badge variant="outline"><ShieldCheck data-icon="inline-start"/>Administrator access</Badge></header>
    <div className="flex flex-1 items-center justify-center px-4 py-12">
      <div className="flex w-full max-w-[390px] flex-col gap-5">
        <Card>
          <CardHeader className="gap-2"><CardTitle><h1>{!data?'Connecting to workspace':setup?'Set up your workspace':'Sign in to Flow'}</h1></CardTitle><CardDescription>{setup?'Create the administrator account for this installation.':data?'Use your workspace credentials to continue.':'Checking administrator access…'}</CardDescription></CardHeader>
          <CardContent>
            {!data?(error?<Alert variant="destructive"><AlertTitle>Workspace unavailable</AlertTitle><AlertDescription><p>{error.message}</p><Button variant="outline" size="sm" onClick={refresh}>Retry</Button></AlertDescription></Alert>:<div role="status" className="flex items-center gap-2 py-3 text-muted-foreground"><LoaderCircle className="size-4 animate-spin"/><span>Connecting…</span></div>):<form onSubmit={submit}><fieldset disabled={busy} className="min-w-0"><FieldGroup>
              {setup&&<Field><FieldLabel htmlFor="initial-key">Installation key</FieldLabel><Input id="initial-key" name="key" type="password" autoComplete="off" minLength={24} maxLength={256} required/><FieldDescription>Use the setup key configured on your server.</FieldDescription></Field>}
              <Field><FieldLabel htmlFor="operator">Username</FieldLabel><Input id="operator" name="username" autoComplete="username" minLength={3} maxLength={64} pattern="[A-Za-z0-9_.\-]+" required/></Field>
              <Field><FieldLabel htmlFor="password">Password</FieldLabel><InputGroup><InputGroupInput id="password" name="password" type={visible?'text':'password'} autoComplete={setup?'new-password':'current-password'} minLength={12} maxLength={256} required/><InputGroupAddon align="inline-end"><InputGroupButton type="button" size="icon-xs" aria-label={visible?'Hide password':'Show password'} onClick={()=>setVisible(value=>!value)}>{visible?<EyeOff/>:<Eye/>}</InputGroupButton></InputGroupAddon></InputGroup>{setup&&<FieldDescription>Use at least 12 characters.</FieldDescription>}</Field>
              {setup&&<Field><FieldLabel htmlFor="confirm">Confirm password</FieldLabel><Input id="confirm" name="confirm" type={visible?'text':'password'} autoComplete="new-password" required/></Field>}
              {failure&&<Alert variant="destructive"><AlertDescription role="alert">{failure}</AlertDescription></Alert>}
              <Button type="submit" disabled={busy}>{busy&&<LoaderCircle className="animate-spin" data-icon="inline-start"/>}{setup?'Create administrator':'Sign in'}{!busy&&<ArrowRight data-icon="inline-end"/>}</Button>
            </FieldGroup></fieldset></form>}
          </CardContent>
        </Card>
        <p className="text-center text-xs text-muted-foreground">Self-hosted installation · Access is restricted to administrators</p>
      </div>
    </div>
    <footer className="px-5 py-4 text-center text-[10px] text-muted-foreground">Nileframe Flow / Media operations</footer>
  </main>;
}
