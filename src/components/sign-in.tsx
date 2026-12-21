'use client';
import {useEffect,useState,type FormEvent,type ReactNode} from 'react';
import {LoaderCircle, Workflow} from 'lucide-react';
import {api, useResource} from '@/lib/api';
import {Button} from './ui/button';
import {Card,CardContent,CardDescription,CardHeader,CardTitle} from './ui/card';
import {Field,FieldGroup,FieldLabel} from './ui/field';
import {Input} from './ui/input';

export function AccessGate({children}:{children:ReactNode}){
  const {data,error,refresh}=useResource<{initialized:boolean;authenticated:boolean}>('/auth/status',true,30000);
  const [busy,setBusy]=useState(false);
  const [failure,setFailure]=useState('');
  useEffect(()=>{
    const expired=()=>location.replace('/');
    window.addEventListener('flow-session-expired',expired);
    return ()=>window.removeEventListener('flow-session-expired',expired);
  },[]);
  if(data?.authenticated)return children;
  const setup=data&&!data.initialized;
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    const values=Object.fromEntries(new FormData(event.currentTarget));
    if(setup&&values.password!==values.confirm){setFailure('The passwords do not match.');return;}
    setBusy(true);setFailure('');
    try{
      await api(setup?'/setup':'/login',values);
      refresh();
    }catch(e){
      setFailure(e instanceof Error?e.message:'Sign-in failed.');
      refresh();
    }finally{setBusy(false);}
  }
  return <main className="grid min-h-svh place-items-center bg-muted/30 p-5">
    <div className="w-full max-w-sm space-y-6">
      <div className="flex items-center justify-center gap-3 font-semibold tracking-tight">
        <span className="grid size-10 place-items-center rounded-xl bg-primary text-primary-foreground"><Workflow className="size-5"/></span>
        <span>nileframe<span className="text-muted-foreground"> / flow</span></span>
      </div>
      <Card className="shadow-sm">
        <CardHeader>
          <CardTitle className="text-xl">{!data?'Checking access':setup?'Create administrator':'Sign in to Flow'}</CardTitle>
          <CardDescription>{setup?'Use the server setup key once to create your administrator account.':data?'Enter your administrator credentials to continue.':'Connecting to your workspace.'}</CardDescription>
        </CardHeader>
        <CardContent>
          {!data?error?<div role="alert" className="space-y-3 text-sm"><p>{error.message}</p><Button onClick={refresh}>Retry</Button></div>:<LoaderCircle className="animate-spin"/>:
          <form onSubmit={submit}>
            <FieldGroup>
              {setup&&<Field><FieldLabel htmlFor="initial-key">Installation key</FieldLabel><Input id="initial-key" name="key" type="password" autoComplete="off" minLength={24} maxLength={256} required/></Field>}
              <Field><FieldLabel htmlFor="operator">Username</FieldLabel><Input id="operator" name="username" autoComplete="username" minLength={3} maxLength={64} pattern="[A-Za-z0-9_.\-]+" required/></Field>
              <Field><FieldLabel htmlFor="password">Password</FieldLabel><Input id="password" name="password" type="password" autoComplete={setup?'new-password':'current-password'} minLength={12} maxLength={256} required/>{setup&&<p className="text-xs text-muted-foreground">Use at least 12 characters.</p>}</Field>
              {setup&&<Field><FieldLabel htmlFor="confirm">Confirm password</FieldLabel><Input id="confirm" name="confirm" type="password" autoComplete="new-password" required/></Field>}
              {failure&&<p role="alert" className="text-sm text-destructive">{failure}</p>}
              <Button type="submit" disabled={busy}>{busy&&<LoaderCircle className="animate-spin"/>}{setup?'Create administrator':'Sign in'}</Button>
            </FieldGroup>
          </form>}
        </CardContent>
      </Card>
    </div>
  </main>;
}
