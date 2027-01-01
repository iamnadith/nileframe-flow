'use client';

import {useState} from 'react';
import {ArrowUpRight,Link2Off,RefreshCw,ShieldCheck} from 'lucide-react';
import Link from 'next/link';
import {toast} from 'sonner';
import {api} from '@/lib/api';
import type {DashboardMember} from '@/lib/flow-access';
import {mappingLink} from '@/lib/mapping-editor';
import {PanelAccessButton} from './panel-access';
import {AlertDialog,AlertDialogAction,AlertDialogCancel,AlertDialogContent,AlertDialogDescription,AlertDialogFooter,AlertDialogHeader,AlertDialogTitle,AlertDialogTrigger} from './ui/alert-dialog';
import {Badge} from './ui/badge';
import {Button} from './ui/button';
import {Card,CardContent,CardDescription,CardHeader,CardTitle} from './ui/card';

export function DisconnectAccount({id,name,onChange,own=false,removeFromFlow=false}:{
  id:string;name:string;onChange:()=>void;own?:boolean;removeFromFlow?:boolean;
}){
  const [busy,setBusy]=useState(false);
  async function disconnect(){
    setBusy(true);
    try{
      const result=await api<{revoked:boolean}>('/connections/'+encodeURIComponent(id),undefined,'DELETE');
      if(own){
        location.replace('/?signIn='+(result.revoked?'disconnected':'revoke'));
        return;
      }
      if(removeFromFlow)toast.success('The disconnected account was removed from Flow.');
      else if(!result.revoked)toast.warning('Disconnected locally. Confirm revocation in Dashboard account settings.');
      else toast.success('The account has been disconnected.');
      onChange();
    }catch(error){toast.error(error instanceof Error?error.message:'Disconnection failed.');}
    finally{setBusy(false);}
  }
  return <AlertDialog>
    <AlertDialogTrigger asChild>
      <Button variant="ghost" size="sm" disabled={busy}><Link2Off data-icon="inline-start"/>{removeFromFlow?'Remove from Flow':'Disconnect'}</Button>
    </AlertDialogTrigger>
    <AlertDialogContent>
      <AlertDialogHeader><AlertDialogTitle>{removeFromFlow?'Remove this connection from Flow?':'Disconnect this account?'}</AlertDialogTitle>
        <AlertDialogDescription className="wrap-anywhere">{removeFromFlow?'Flow will hide this disconnected Dashboard connection from the Connections list. Transfer history is preserved.':<>Flow will revoke the connection for {name} and stop using its panels.
          Transfers that depend on this connection will need authorization again. {own?'You will also be signed out. ':''}
          Panel approvals and other accounts stay in place.</>}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel>
        <AlertDialogAction variant="destructive" onClick={()=>void disconnect()}>{removeFromFlow?'Remove connection':'Disconnect account'}</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}

export function MemberConnections({member,onChange}:{member:DashboardMember;onChange:()=>void}){
  const [busy,setBusy]=useState(false);
  async function sync(){
    setBusy(true);
    try{
      const result=await api<{panels:number}>('/connections/'+encodeURIComponent(member.connectionId)+'/sync',{});
      window.dispatchEvent(new Event('flow-access-changed'));
      onChange();
      toast.success('Dashboard confirmed '+result.panels+(result.panels===1?' panel.':' panels.'));
    }catch(error){toast.error(error instanceof Error?error.message:'Panel sync failed.');}
    finally{setBusy(false);}
  }
  return <div className="flex min-w-0 flex-col gap-5">
    <Card size="sm">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <span className="wrap-anywhere">{member.name}</span>
          <Badge variant="secondary"><ShieldCheck data-icon="inline-start"/>Connected</Badge>
        </CardTitle>
        <CardDescription className="wrap-anywhere">{member.email??new URL(member.dashboard).host}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm leading-relaxed text-muted-foreground">
          Dashboard synchronizes your Media Panel membership. Manage Flow sign-in methods in Profile &amp; security. Signing out leaves this connection available for scheduled transfers.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button asChild size="sm"><a href={member.dashboard+'/?view=account'} target="_blank" rel="noopener noreferrer">Dashboard account<ArrowUpRight data-icon="inline-end"/></a></Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={()=>void sync()}><RefreshCw className={busy?'animate-spin':''} data-icon="inline-start"/>Sync panels</Button>
          <DisconnectAccount id={member.connectionId} name={member.name} own onChange={onChange}/>
        </div>
      </CardContent>
    </Card>
    <section className="flex min-w-0 flex-col gap-3">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-medium">Your panels <span className="ml-1 text-sm text-muted-foreground">{member.panels.length}</span></h2>
        <Button variant="link" size="sm" asChild><a href={member.dashboard+'/?view=panels'} target="_blank" rel="noopener noreferrer">My panels in Dashboard <ArrowUpRight data-icon="inline-end"/></a></Button>
      </header>
      <div className="flex flex-col gap-1 text-sm">
        {member.panelMode&&<p className="font-medium">{member.panelMode==='all'?'All accessible panels':'Selected panels only'}</p>}
        <p className="text-muted-foreground">Only panels with upload permission and Flow access appear here. Verify access to check your approval inside a panel.</p>
      </div>
      <ul className="divide-y rounded-lg border">
        {member.panels.map(panel=><li key={panel.id} className="flex min-w-0 flex-wrap items-center justify-between gap-3 p-4">
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2"><h3 className="text-sm font-medium wrap-anywhere">{panel.name}</h3>
              <Badge variant="outline">{panel.role==='superadmin'?'Super admin':'Admin'}</Badge></div>
            <span className="text-xs text-muted-foreground wrap-anywhere">{new URL(panel.origin).host}</span>
            <details className="text-xs">
              <summary className="w-fit cursor-pointer font-medium">Panel sign-in methods</summary>
              <div className="mt-2 grid gap-1 leading-relaxed text-muted-foreground">
                {panel.methods?<dl className="grid gap-1">
                  <div><dt className="font-medium text-foreground">Sign in</dt><dd>{panel.methods.signIn.join(' · ')||'None available'}</dd></div>
                  <div><dt className="font-medium text-foreground">Verification</dt><dd>{panel.methods.verification.join(' · ')||'None available'}</dd></div>
                </dl>:<p>This panel has not shared its available sign-in methods.</p>}
                {panel.verificationRequired&&<p>Verification is required on this panel.</p>}
              </div>
            </details>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <PanelAccessButton panelId={panel.id} onAuthorized={onChange} label="Verify access"/>
            <Button variant="outline" size="sm" asChild><Link href={mappingLink(panel.id,'','')}>Metadata map</Link></Button>
            <Button variant="ghost" size="sm" asChild><a href={panel.origin+'/integrations'} target="_blank" rel="noopener noreferrer">Applications<ArrowUpRight data-icon="inline-end"/></a></Button>
          </div>
        </li>)}
      </ul>
    </section>
  </div>;
}
