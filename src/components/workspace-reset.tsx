'use client';
import {useState,type FormEvent} from 'react';
import {api} from '@/lib/api';
import {Alert,AlertTitle,AlertDescription} from './ui/alert';
import {Button} from './ui/button';
import {Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription,DialogFooter} from './ui/dialog';
import {Field,FieldGroup,FieldLabel} from './ui/field';
import {Input} from './ui/input';

export function WorkspaceReset(){
  const [mode,setMode]=useState<'workspace'|'factory'|null>(null),[busy,setBusy]=useState(false),[failure,setFailure]=useState(''),[confirmation,setConfirmation]=useState('');
  const phrase=mode==='factory'?'FACTORY RESET FLOW':'CLEAR FLOW DATA';
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(busy||confirmation!==phrase)return;setBusy(true);setFailure('');
    try{await api('/settings/reset',{mode,password:String(new FormData(event.currentTarget).get('password')),confirmation});location.replace('/');}
    catch(error){setFailure(error instanceof Error?error.message:'Reset failed.');setBusy(false);}
  }
  function open(value:'workspace'|'factory'){setFailure('');setConfirmation('');setMode(value);}
  return <section className="flex flex-col gap-3 rounded-md border border-destructive/40 p-4"><h2 className="text-sm font-medium">Reset Flow</h2>
    <p className="text-xs text-muted-foreground">Permanently clear local records. Stop or cancel active work and wait for runners to finish first. Uploaded media, GitHub repositories and provider-side grants remain in their external services.</p>
    <div className="flex flex-wrap gap-2"><Button variant="outline" onClick={()=>open('workspace')}>Clear workspace data</Button><Button variant="destructive" onClick={()=>open('factory')}>Factory reset</Button></div>
    <Dialog open={mode!==null} onOpenChange={value=>{if(!busy&&!value)setMode(null);}}><DialogContent className="max-h-[90dvh] overflow-y-auto"><DialogHeader><DialogTitle>{mode==='factory'?'Factory reset Flow?':'Clear workspace data?'}</DialogTitle><DialogDescription>{mode==='factory'?'Deletes Flow history, watchers, cached metadata, connected accounts, configuration and administrator login. Setup will be required again using the server setup key.':'Deletes transfers, events, watchers, discoveries, browsing cache, library and metadata records. Keeps your administrator login, connected accounts, destinations and group mappings.'}</DialogDescription></DialogHeader>
      <Alert variant="destructive"><AlertTitle>This cannot be undone</AlertTitle><AlertDescription>Back up the Flow database first if you need these records. This clears Flow tracking; it does not delete files already uploaded to Media Panel.</AlertDescription></Alert>
      <form id="reset-workspace" onSubmit={submit}><FieldGroup><Field><FieldLabel htmlFor="reset-password">Administrator password</FieldLabel><Input id="reset-password" name="password" type="password" autoComplete="current-password" minLength={12} maxLength={256} required disabled={busy}/></Field><Field><FieldLabel htmlFor="reset-confirmation">Type {phrase}</FieldLabel><Input id="reset-confirmation" autoComplete="off" value={confirmation} onChange={event=>setConfirmation(event.target.value)} required disabled={busy}/></Field>{failure&&<p role="alert" className="text-sm text-destructive">{failure}</p>}</FieldGroup></form>
      <DialogFooter><Button variant="outline" disabled={busy} onClick={()=>setMode(null)}>Cancel</Button><Button form="reset-workspace" variant="destructive" disabled={busy||confirmation!==phrase}>{busy?'Clearing…':'Confirm reset'}</Button></DialogFooter>
    </DialogContent></Dialog>
  </section>;
}
