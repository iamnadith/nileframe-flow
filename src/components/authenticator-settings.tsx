'use client';
import {useState,type FormEvent} from 'react';
import {api} from '@/lib/api';
import {Button} from './ui/button';
import {Input} from './ui/input';
import {Field,FieldLabel,FieldDescription,FieldGroup} from './ui/field';
import {Card,CardHeader,CardTitle,CardContent,CardDescription} from './ui/card';

export function AuthenticatorSettings({enabled,onChange}:{enabled:boolean;onChange:()=>void}){
  const [stage,setStage]=useState<'idle'|'email'|'confirm'|'recovery'>('idle'),[secret,setSecret]=useState('');
  const [recovery,setRecovery]=useState<string[]>([]);
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  async function start(){setBusy(true);setError('');try{await api('/account/authenticator/email',{});setStage('email');}catch(e){setError(e instanceof Error?e.message:'Could not send verification.');}finally{setBusy(false);}}
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(busy)return;setBusy(true);setError('');
    const values=new FormData(event.currentTarget),code=String(values.get('code')??''),authenticator=String(values.get('authenticator')??'');
    try{
      if(enabled){await api('/account/authenticator/disable',{code,authenticator});setStage('idle');onChange();}
      else if(stage==='email'){const result=await api<{secret:string}>('/account/authenticator/setup',{code});setSecret(result.secret);setStage('confirm');}
      else {const result=await api<{recoveryCodes:string[]}>('/account/authenticator/enable',{code});setRecovery(result.recoveryCodes);setSecret('');setStage('recovery');onChange();}
    }catch(e){setError(e instanceof Error?e.message:'Authenticator update failed.');}finally{setBusy(false);}
  }
  return <Card><CardHeader><CardTitle>Authenticator app</CardTitle><CardDescription>{enabled?'Enabled for Flow password sign-in and password changes.':'Add a time-based verification code for Flow.'} Email verification remains required.</CardDescription></CardHeader><CardContent className="flex flex-col gap-3">
    {stage==='recovery'?<div className="flex flex-col gap-3"><p className="text-sm">Save these recovery codes somewhere private. Each works once in place of an app code. They will not be shown again.</p><pre className="select-all overflow-x-auto rounded-md border p-3 text-xs">{recovery.join('\n')}</pre><Button onClick={()=>{setRecovery([]);setStage('idle');}}>I saved my recovery codes</Button></div>:stage==='idle'?<Button variant="outline" disabled={busy} onClick={()=>void start()}>{busy?'Sending verification…':enabled?'Disable authenticator':'Add authenticator'}</Button>:<form onSubmit={submit}><fieldset disabled={busy}><FieldGroup>
      {stage==='confirm'&&<div className="rounded-md border p-3 text-sm"><p>In your authenticator app choose manual setup, enter your Flow email, select time-based codes and use this key:</p><code className="mt-2 block select-all break-all">{secret}</code><p className="mt-2 text-xs text-muted-foreground">Keep this key private. Setup expires after 10 minutes.</p></div>}
      <Field><FieldLabel htmlFor="totp-setup-code">{stage==='confirm'?'Authenticator code':'Email verification code'}</FieldLabel><Input id="totp-setup-code" name="code" required pattern="[0-9]{6}" maxLength={6} inputMode="numeric" autoComplete="one-time-code"/><FieldDescription>{stage==='confirm'?'Enter the current code to finish setup.':'Enter the code sent to your Flow email.'}</FieldDescription></Field>
      {enabled&&<Field><FieldLabel htmlFor="totp-disable-code">Authenticator or recovery code</FieldLabel><Input id="totp-disable-code" name="authenticator" required maxLength={39}/></Field>}
      <Button disabled={busy}>{busy?'Saving…':enabled?'Disable authenticator':stage==='confirm'?'Enable authenticator':'Verify email'}</Button>
      <Button type="button" variant="ghost" onClick={()=>{setSecret('');setStage('idle');setError('');}}>Cancel</Button>
    </FieldGroup></fieldset></form>}
    {error&&<p role="alert" className="text-sm text-destructive">{error}</p>}
  </CardContent></Card>;
}
