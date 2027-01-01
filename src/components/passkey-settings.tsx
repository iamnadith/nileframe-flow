'use client';
import {useState,type FormEvent} from 'react';
import type {PublicKeyCredentialCreationOptionsJSON} from '@simplewebauthn/browser';
import {api,useResource} from '@/lib/api';
import {Button} from './ui/button';
import {Input} from './ui/input';
import {Field,FieldLabel,FieldGroup} from './ui/field';
import {Card,CardHeader,CardTitle,CardContent,CardDescription} from './ui/card';
export function PasskeySettings({authenticatorEnabled}:{authenticatorEnabled:boolean}){
  const keys=useResource<{keys:{id:string;name:string;created_at:number;last_used_at:number|null}[]}>('/account/passkeys',true,0);
  const [action,setAction]=useState<string|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
  async function start(id:string){if(busy)return;setBusy(true);setError('');try{await api('/account/passkeys/email',{});setAction(id);}catch(e){setError(e instanceof Error?e.message:'Verification could not start.');}finally{setBusy(false);}}
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(busy||!action)return;setBusy(true);setError('');
    const values=new FormData(event.currentTarget),proof={code:String(values.get('code')??''),...(values.get('authenticator')?{authenticator:String(values.get('authenticator'))}:{})};
    try{
      if(action==='add'){
        const {startRegistration}=await import('@simplewebauthn/browser');
        const request=await api<{options:PublicKeyCredentialCreationOptionsJSON;challengeId:string}>('/account/passkeys/register/options',proof);
        const response=await startRegistration({optionsJSON:request.options});
        await api('/account/passkeys/register/verify',{challengeId:request.challengeId,response,name:String(values.get('name')??'Passkey')});
      }else await api('/account/passkeys/remove',{...proof,id:action});
      setAction(null);keys.refresh();
    }catch(e){setError(e instanceof Error?e.message:'Passkey update failed.');}finally{setBusy(false);}
  }
  return <Card><CardHeader><CardTitle>Flow passkeys</CardTitle><CardDescription>Use your device lock, fingerprint or security key on this Flow website. Up to three passkeys.</CardDescription></CardHeader><CardContent className="flex flex-col gap-3">
    {keys.error&&<p role="alert" className="text-sm text-destructive">{keys.error.message}</p>}
    {keys.data?.keys.map(key=><div key={key.id} className="flex min-w-0 items-center justify-between gap-2 rounded-md border p-3"><span className="min-w-0 break-words text-sm">{key.name}</span><Button variant="outline" size="sm" disabled={busy} onClick={()=>void start(key.id)}>Remove</Button></div>)}
    {!action?<Button variant="outline" disabled={busy||!keys.data||keys.data.keys.length>=3} onClick={()=>void start('add')}>{busy?'Sending verification…':'Add passkey'}</Button>:<form onSubmit={submit}><fieldset disabled={busy}><FieldGroup>
      {action==='add'&&<Field><FieldLabel htmlFor="passkey-name">Passkey name</FieldLabel><Input id="passkey-name" name="name" required maxLength={80} defaultValue="My device"/></Field>}
      <Field><FieldLabel htmlFor="passkey-email-code">Email verification code</FieldLabel><Input id="passkey-email-code" name="code" required inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code"/></Field>
      {authenticatorEnabled&&<Field><FieldLabel htmlFor="passkey-factor">Authenticator or recovery code</FieldLabel><Input id="passkey-factor" name="authenticator" required maxLength={39}/></Field>}
      <Button disabled={busy}>{busy?'Verifying…':action==='add'?'Register passkey':'Remove passkey'}</Button><Button type="button" variant="ghost" onClick={()=>setAction(null)}>Cancel</Button>
    </FieldGroup></fieldset></form>}
    {error&&<p role="alert" className="text-sm text-destructive">{error} If registration was cancelled, cancel this form and request a new email code.</p>}
  </CardContent></Card>;
}
