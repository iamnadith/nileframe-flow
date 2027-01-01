'use client';

import {useState,type FormEvent} from 'react';
import {AuthenticatorSettings} from './authenticator-settings';
import {PasskeySettings} from './passkey-settings';
import {Fingerprint,KeyRound,LoaderCircle,Mail,ShieldCheck} from 'lucide-react';
import {api,useResource} from '@/lib/api';
import type {DashboardMember} from '@/lib/flow-access';
import {Alert,AlertDescription} from './ui/alert';
import {Button} from './ui/button';
import {Card,CardContent,CardHeader,CardTitle} from './ui/card';
import {Field,FieldDescription,FieldGroup,FieldLabel} from './ui/field';
import {Input} from './ui/input';

type AuthState={name:string;authenticatorEnabled:boolean;email:string|null;emailVerified:boolean;passwordEnabled:boolean;emailPasswordEnabled:boolean};

export function AccountSecurity({member}:{member:DashboardMember}){
  const {data,error,refresh}=useResource<AuthState>('/account/auth',true,0);
  const [editing,setEditing]=useState(false),[busy,setBusy]=useState(false),[failure,setFailure]=useState(''),[sent,setSent]=useState(false);
  const [savingName,setSavingName]=useState(false),[profileNotice,setProfileNotice]=useState('');
  async function saveProfile(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(savingName)return;
    const name=String(new FormData(event.currentTarget).get('name')??'');
    setSavingName(true);setProfileNotice('');
    try{await api('/account/profile',{name});refresh();setProfileNotice('Name saved.');window.dispatchEvent(new Event('flow-access-changed'));}
    catch(error){setProfileNotice(error instanceof Error?error.message:'Could not save your name.');}
    finally{setSavingName(false);}
  }
  async function start(){
    if(busy)return;setBusy(true);setFailure('');
    try{await api('/account/password/start',{});setEditing(true);setSent(true);}
    catch(caught){setFailure(caught instanceof Error?caught.message:'Could not send the Flow verification code.');}
    finally{setBusy(false);}
  }
  async function complete(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(busy)return;
    const values=new FormData(event.currentTarget),code=String(values.get('code')??''),password=String(values.get('password')??''),confirm=String(values.get('confirm')??'');
    if(password!==confirm){setFailure('The passwords do not match.');return;}
    setBusy(true);setFailure('');
    try{await api('/account/password/complete',{code,password,...(values.get('authenticator')?{authenticator:String(values.get('authenticator'))}:{})});setEditing(false);setSent(false);refresh();}
    catch(caught){setFailure(caught instanceof Error?caught.message:'Could not update the Flow password.');}
    finally{setBusy(false);}
  }
  return <div className="grid min-w-0 gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(18rem,.7fr)]">
    <Card>
      <CardHeader><CardTitle>Flow account</CardTitle></CardHeader>
      <CardContent className="flex flex-col gap-4">
        {data&&<form onSubmit={saveProfile}><FieldGroup>
          <Field><FieldLabel htmlFor="flow-profile-name">Name</FieldLabel><Input key={data.name} id="flow-profile-name" name="name" autoComplete="name" defaultValue={data.name} required maxLength={120}/></Field>
          <Button type="submit" disabled={savingName}>{savingName?'Saving…':'Save name'}</Button>
          {profileNotice&&<p role="status" className="text-sm">{profileNotice}</p>}
        </FieldGroup></form>}
        <div className="grid gap-1"><span className="text-xs text-muted-foreground">Signed in as</span><span className="break-all text-sm font-medium">{data?.email||member.email||member.name}</span></div>
        <div className="flex flex-col gap-2"><span className="text-xs text-muted-foreground">Accessible panels</span>
          {member.panels.map(panel=><div key={panel.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border p-3">
            <div className="min-w-0"><p className="truncate text-sm font-medium">{panel.name}</p><p className="text-xs text-muted-foreground">{panel.role==='superadmin'?'Super administrator':'Administrator'}</p></div>
            {panel.verificationRequired&&<span className="rounded-full border px-2 py-1 text-[10px]">Panel verification required</span>}
          </div>)}
        </div>
      </CardContent>
    </Card>
    <Card>
      <CardHeader><CardTitle>Flow sign-in security</CardTitle></CardHeader>
      <CardContent className="flex flex-col gap-3">
        {error&&<Alert variant="destructive"><AlertDescription>{error.message}</AlertDescription></Alert>}
        {failure&&<Alert variant="destructive"><AlertDescription role="alert">{failure}</AlertDescription></Alert>}
        {!data&&!error&&<p className="text-xs text-muted-foreground">Loading Flow security settings…</p>}
        {data&&<>
          <div className="flex items-start gap-3 rounded-md border p-3"><Mail className="mt-0.5 size-4 shrink-0 text-muted-foreground"/>
            <div className="min-w-0"><p className="text-sm font-medium">Email verification</p><p className="mt-1 text-xs text-muted-foreground">{data.emailVerified?'Verified':'Verify your email before using a Flow password'} · required at every password sign-in</p></div>
          </div>
          <div className="flex items-start gap-3 rounded-md border p-3"><KeyRound className="mt-0.5 size-4 shrink-0 text-muted-foreground"/>
            <div className="min-w-0"><p className="text-sm font-medium">Flow password</p><p className="mt-1 text-xs text-muted-foreground">{data.passwordEnabled?'Password is set':'No password set'}</p></div>
          </div>
          {data.emailPasswordEnabled&&!editing&&<Button variant="outline" className="w-full justify-between" disabled={busy} onClick={()=>void start()}>
            {busy?<LoaderCircle className="animate-spin" data-icon="inline-start"/>:<ShieldCheck data-icon="inline-start"/>}
            {data.passwordEnabled?'Change Flow password':'Set Flow password'}
            {!busy&&<Fingerprint data-icon="inline-end"/>}
          </Button>}
          {!data.emailPasswordEnabled&&<p className="text-xs text-muted-foreground">Flow email delivery is not configured on this server.</p>}
          {editing&&<form onSubmit={complete} className="border-t pt-3">
            <FieldGroup>
              <Field><FieldLabel htmlFor="account-flow-code">Email verification code</FieldLabel><Input id="account-flow-code" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" minLength={6} maxLength={6} required/><FieldDescription>{sent?'A code was sent to '+(data.email||member.email)+'.':'Enter the code sent to your email.'}</FieldDescription></Field>
              <Field><FieldLabel htmlFor="account-flow-password">New Flow password</FieldLabel><Input id="account-flow-password" name="password" type="password" autoComplete="new-password" minLength={12} maxLength={256} required/></Field>
              <Field><FieldLabel htmlFor="account-flow-confirm">Confirm password</FieldLabel><Input id="account-flow-confirm" name="confirm" type="password" autoComplete="new-password" minLength={12} maxLength={256} required/></Field>
              {data.authenticatorEnabled&&<Field><FieldLabel htmlFor="account-authenticator">Authenticator or recovery code</FieldLabel><Input id="account-authenticator" name="authenticator" required maxLength={39}/></Field>}
              <div className="flex flex-wrap gap-2"><Button type="submit" disabled={busy}>{busy&&<LoaderCircle className="animate-spin" data-icon="inline-start"/>}Save password</Button><Button type="button" variant="ghost" disabled={busy} onClick={()=>{setEditing(false);setFailure('');}}>Cancel</Button></div>
            </FieldGroup>
          </form>}
        </>}
      </CardContent>
    </Card>
    {data&&<AuthenticatorSettings enabled={data.authenticatorEnabled} onChange={refresh}/>}
    {data&&<PasskeySettings authenticatorEnabled={data.authenticatorEnabled}/>}
  </div>;
}
