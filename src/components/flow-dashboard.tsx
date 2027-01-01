'use client';

import {useEffect,useState,useSyncExternalStore,type CSSProperties,type MouseEvent} from 'react';
import Link from 'next/link';
import {toast} from 'sonner';
import {Activity,ArrowDownToLine,ArrowRight,ArrowUpRight,Check,ChevronRight,Database,Fingerprint,GitBranch,Network,Layers3,LayoutDashboard,LibraryBig,Link2,LogOut,Moon,Radio,RefreshCw,Search,Settings2,Sun,Workflow,Globe2} from 'lucide-react';
import {api,type Job,type Panel,useResource} from '@/lib/api';
import {Alert,AlertDescription,AlertTitle} from './ui/alert';
import {Badge} from './ui/badge';
import {Button} from './ui/button';
import {Card,CardAction,CardContent,CardDescription,CardFooter,CardHeader,CardTitle} from './ui/card';
import {CommandDialog,CommandEmpty,CommandGroup,CommandInput,CommandItem,CommandList,CommandSeparator,CommandShortcut} from './ui/command';
import {Dialog,DialogContent,DialogDescription,DialogHeader,DialogTitle} from './ui/dialog';
import {Separator} from './ui/separator';
import {Sidebar,SidebarContent,SidebarFooter,SidebarGroup,SidebarGroupContent,SidebarGroupLabel,SidebarHeader,SidebarInset,SidebarMenu,SidebarMenuButton,SidebarMenuItem,SidebarProvider,SidebarTrigger,useSidebar} from './ui/sidebar';
import {Skeleton} from './ui/skeleton';
import {Blank,Status,TransferTable,TraceView,size} from './transfer-table';
import {ConnectionsView,MetadataView,SettingsView,WorkersView} from './flow-views';
import {SiteBrowser} from './site-browser';
import {useFlowTheme,useMember} from './sign-in';
import {MemberConnections} from './member-connections';
import {AccountSecurity as FlowAccountSecurity} from './account-security';
import {BrowserVerification} from './browser-verification';
import {TransfersView} from './transfer-configurations';
import {WatcherConfigurationsView} from './watcher-configurations';
import {MetadataLibrary} from './metadata-library';
import {MetadataMappings} from './metadata-map-page';


const allNavigation=[
  {id:'overview',label:'Overview',icon:LayoutDashboard,section:'Workspace'},
  {id:'transfers',label:'Transfers',icon:ArrowDownToLine,section:'Workspace'},
  {id:'browse',label:'Browse',icon:Globe2,section:'Workspace'},
  {id:'watchers',label:'Watchers',icon:Radio,section:'Workspace'},
  {id:'metadata',label:'Metadata',icon:Fingerprint,section:'Library'},
  {id:'mappings',label:'Metadata map',icon:Network,section:'Library'},
  {id:'library',label:'Library',icon:LibraryBig,section:'Library'},
  {id:'workers',label:'Workers',icon:GitBranch,section:'Infrastructure'},
  {id:'connections',label:'Connections',icon:Link2,section:'Infrastructure'},
  {id:'account',label:'Profile & security',icon:Fingerprint,section:'Infrastructure'},
  {id:'settings',label:'Settings',icon:Settings2,section:'Infrastructure'},
];
const descriptions:Record<string,string>={
  overview:'Queue activity, runner capacity, and connected destinations.',
  transfers:'Track every transfer and add a video by URL or file.',
  mappings:'Connect source metadata to the fields and library groups on your destination panel.',
  browse:'Browse every enabled source and select videos to transfer.',
  watchers:'Manage discovery schedules and choose when automation runs.',
  metadata:'Review source records and synchronize approved fields.',
  library:'Browse videos and filter by cast, tags, studios, destination, and status.',
  workers:'Choose a worker location and manage capacity.',
  connections:'Manage Dashboard authorization and Media Panel access.',
  account:'Your Flow identity and account security methods.',
  settings:'Workspace configuration and administrator access.',
};
function subscribeLocation(callback:()=>void){
  window.addEventListener('popstate',callback);window.addEventListener('flow-navigation',callback);
  return()=>{window.removeEventListener('popstate',callback);window.removeEventListener('flow-navigation',callback);};
}
const locationQuery=()=>window.location.search;
type Overview={counts:{status:string;total:number;bytes:number;uploaded_bytes:number}[];recent:Job[];workers:{id:string;login:string;repository:string|null;state:string;enabled:number}[];watchers:{total:number;enabled:number}};
export type Connections={connections:{id:string;dashboard:string;name:string;status:string;delegated?:boolean}[];panels:Panel[]};

export function FlowDashboard(){
  return <SidebarProvider style={{'--sidebar-width':'14rem'} as CSSProperties}><Workspace/></SidebarProvider>;
}

function Workspace(){
  const member=useMember();
  const navigation=member?allNavigation.filter(item=>item.id!=='settings'):allNavigation.filter(item=>item.id!=='account');
  const query=useSyncExternalStore(subscribeLocation,locationQuery,()=>'');
  const params=new URLSearchParams(query);
  const requestedView=params.get('view')==='metadata'&&params.get('tab')==='mappings'?'mappings':params.get('view');
  const view=navigation.some(item=>item.id===requestedView)?requestedView!:'transfers';
  const {setOpenMobile}=useSidebar();
  const [trace,setTrace]=useState<string|null>(null),[searchOpen,setSearchOpen]=useState(false);
  const dark=useFlowTheme();
  useEffect(()=>{
    const key=(event:KeyboardEvent)=>{if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='k'){event.preventDefault();setSearchOpen(open=>!open);}};
    window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key);
  },[]);
  const overview=useResource<Overview>('/overview',view==='overview');
  const connections=useResource<Connections>('/connections',!member,15000);
  const issues=[view==='overview'&&overview.error,['connections','watchers','overview','transfers','browse','mappings'].includes(view)&&connections.error].filter(Boolean);
  const panels=member?.panels??connections.data?.panels.filter(panel=>panel.enabled)??[];
  const total=(states:string[])=>overview.data?.counts.filter(count=>states.includes(count.status)).reduce((sum,count)=>sum+Number(count.total),0)??0;
  const refresh=()=>{overview.refresh();connections.refresh();window.dispatchEvent(new Event('flow-refresh'));};
  function navigate(next:string,tab?:string){
    if(!window.dispatchEvent(new Event('flow-before-navigation',{cancelable:true})))return;
    const url=new URL(location.href);url.search='';url.searchParams.set('view',next);if(tab)url.searchParams.set('tab',tab);history.pushState(null,'',url);window.dispatchEvent(new Event('flow-navigation'));
    setSearchOpen(false);setOpenMobile(false);window.scrollTo({top:0});
  }
  function follow(event:MouseEvent<HTMLAnchorElement>,next:string){if(!event.metaKey&&!event.ctrlKey&&!event.shiftKey&&!event.altKey&&event.button===0){event.preventDefault();navigate(next);}}
  const current=navigation.find(item=>item.id===view)!;
  const queued=total(['queued']),running=total(['running','processing']),attention=total(['failed','blocked','followup_attention']),completed=total(['completed','transferred']);
  return <>
    <Sidebar className="flow-sidebar" collapsible="icon">
      <SidebarHeader className="gap-4 p-3">
        <Link href="/?view=transfers" onClick={event=>follow(event,'transfers')} className="flex min-h-9 items-center gap-2.5 rounded-md px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <span className="grid size-7 shrink-0 place-items-center rounded-md bg-primary text-primary-foreground"><Workflow className="size-4"/></span>
          <span className="flex min-w-0 flex-1 items-center gap-1.5 group-data-[collapsible=icon]:hidden"><strong className="text-sm font-semibold tracking-tight">Nileframe</strong><span className="text-sm text-muted-foreground">Flow</span></span>
        </Link>
        <Button variant="outline" size="sm" className="justify-start gap-2 group-data-[collapsible=icon]:hidden" onClick={()=>setSearchOpen(true)}><Search data-icon="inline-start"/>Quick navigation<kbd className="ml-auto font-mono text-[10px] text-muted-foreground">Ctrl K</kbd></Button>
      </SidebarHeader>
      <SidebarContent className="gap-1">
        {['Workspace','Library','Infrastructure'].map(section=><SidebarGroup key={section} className="px-3 py-2"><SidebarGroupLabel>{section}</SidebarGroupLabel><SidebarGroupContent><SidebarMenu>
          {navigation.filter(item=>item.section===section).map(item=><SidebarMenuItem key={item.id}><SidebarMenuButton asChild isActive={view===item.id} tooltip={item.label}>
            <Link href={'/?view='+item.id} onClick={event=>follow(event,item.id)} aria-current={view===item.id?'page':undefined}><item.icon/><span>{item.label}</span>{item.id==='transfers'&&queued+running>0&&<span className="ml-auto font-mono text-xs tabular-nums text-muted-foreground">{queued+running}</span>}</Link>
          </SidebarMenuButton></SidebarMenuItem>)}
        </SidebarMenu></SidebarGroupContent></SidebarGroup>)}
      </SidebarContent>
      <SidebarFooter className="gap-2 p-3">
        <Separator/>
        <div className="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground group-data-[collapsible=icon]:hidden"><Database className="size-3 shrink-0"/><span className="truncate">{member?.email||member?.name||'Self-hosted workspace'}</span></div>
        <SidebarMenu><SidebarMenuItem><SidebarMenuButton onClick={async()=>{try{await api('/logout',{});location.replace('/');}catch{toast.error('Sign-out failed. Please retry.');}}} tooltip="Sign out"><LogOut/><span>Sign out</span></SidebarMenuButton></SidebarMenuItem></SidebarMenu>
      </SidebarFooter>
    </Sidebar>
    <SidebarInset className="min-w-0">
      <header className="flow-topbar sticky top-0 flex h-13 shrink-0 items-center justify-between gap-3 border-b bg-background/95 px-4 backdrop-blur-sm md:px-6">
        <div className="flex min-w-0 items-center gap-2"><SidebarTrigger/><Separator orientation="vertical" className="mx-1 h-4"/><span className="hidden text-xs text-muted-foreground sm:inline">Workspace</span><ChevronRight className="hidden size-3 text-muted-foreground sm:block"/><span className="truncate text-xs font-medium">{current.label}</span></div>
        <div className="flex shrink-0 items-center gap-1.5">{(!member||member.installationOwner)&&<BrowserVerification/>}<span className="mr-2 hidden items-center gap-1.5 text-[11px] text-muted-foreground sm:flex"><RefreshCw className="size-3"/>{issues.length?'Updates delayed':'Auto refresh'}</span><Button variant="ghost" size="icon-sm" aria-label="Refresh workspace" onClick={refresh}><RefreshCw/></Button><Button variant="ghost" size="icon-sm" aria-label={dark?'Use light theme':'Use dark theme'} onClick={()=>{try{localStorage.setItem('flow-theme',dark?'light':'dark');window.dispatchEvent(new Event('flow-theme'));}catch{toast.error('Your browser could not save the theme preference.');}}}>{dark?<Sun/>:<Moon/>}</Button></div>
      </header>
      <main id="main-content" className="mx-auto flex w-full max-w-[1700px] flex-1 flex-col gap-5 p-4 md:p-6 lg:p-7">
        <div className="flex flex-wrap items-center justify-between gap-3"><div className="flex flex-col gap-1"><h1 className="text-xl font-semibold tracking-tight">{current.label}</h1><p className="text-xs leading-relaxed text-muted-foreground">{member&&view==='overview'?'Transfers, watchers and destinations for your panels.':descriptions[view]}</p></div>{view!=='transfers'&&<Button variant="outline" onClick={()=>navigate('transfers')}>Open transfers</Button>}</div>
        {issues.length>0&&<Alert variant="destructive"><AlertTitle>Workspace updates interrupted</AlertTitle><AlertDescription><p>{[...new Set(issues.map(issue=>issue&&issue.message))].join(' ')} Retrying automatically.</p><Button variant="outline" size="sm" onClick={refresh}>Retry now</Button></AlertDescription></Alert>}
        <div key={view} className="flow-page flex min-w-0 flex-1 flex-col gap-5">
          {view==='overview'&&!overview.data&&!overview.error&&<><Skeleton className="h-25"/><Skeleton className="h-80"/></>}
          {view==='overview'&&overview.data&&<>
            <section aria-label="Workspace totals" className="flow-metrics grid overflow-hidden rounded-lg border">
              {[{label:'Active transfers',value:running,note:queued+' queued',icon:Activity},{label:'Transferred',value:completed,note:'Registered in Media Panel',icon:Check},{label:'Uploaded',value:size(overview.data.counts.reduce((sum,count)=>sum+Number(count.uploaded_bytes||0),0)),note:'Confirmed storage bytes',icon:Database},{label:'Needs attention',value:attention,note:'Failed or blocked transfers',icon:Fingerprint}].map(metric=><div key={metric.label} className="flex min-w-0 flex-col gap-2 p-4"><div className="flex items-center justify-between gap-2 text-xs text-muted-foreground"><span>{metric.label}</span><metric.icon className="size-3.5"/></div><p className="text-2xl font-semibold tracking-tight tabular-nums">{metric.value}</p><p className="text-[11px] text-muted-foreground">{metric.note}</p></div>)}
            </section>
            <div className="grid min-w-0 gap-5 2xl:grid-cols-[minmax(0,1fr)_300px]">
              <div className="flex min-w-0 flex-col gap-5"><TransferTable jobs={overview.data.recent} onTrace={setTrace} onChange={refresh} title="Recent transfers" extra={<Button variant="ghost" size="sm" onClick={()=>navigate('transfers','queue')}>View all<ArrowRight data-icon="inline-end"/></Button>}/>
                <Card size="sm"><CardHeader><CardTitle>Automation</CardTitle><CardDescription>Discovery is controlled by your watcher settings.</CardDescription><CardAction><Radio className="size-4 text-muted-foreground"/></CardAction></CardHeader><CardContent className="flex flex-wrap items-center justify-between gap-4"><div className="flex items-baseline gap-2"><span className="text-2xl font-semibold tabular-nums">{overview.data.watchers.enabled}</span><span className="text-xs text-muted-foreground">enabled / {overview.data.watchers.total} configured</span></div><Button variant="outline" size="sm" onClick={()=>navigate('watchers')}>Manage watchers<ArrowRight data-icon="inline-end"/></Button></CardContent></Card>
              </div>
              <aside className="flex min-w-0 flex-col gap-5">
                {(!member||member.installationOwner)&&<Card size="sm"><CardHeader><CardTitle>Runner accounts</CardTitle><CardDescription>{overview.data.workers.filter(worker=>worker.enabled).length} enabled / {overview.data.workers.length} connected</CardDescription><CardAction><GitBranch className="size-4 text-muted-foreground"/></CardAction></CardHeader><CardContent className="flex flex-col gap-3">{overview.data.workers.length?overview.data.workers.map(worker=><div key={worker.id} className="flex min-w-0 items-center justify-between gap-2"><div className="min-w-0"><p className="truncate text-xs font-medium">{worker.login}</p><p className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground">{worker.repository??'Repository not provisioned'}</p></div><Status value={worker.enabled?worker.state:'disabled'}/></div>):<Blank title="No worker accounts" description="Choose a worker location to run transfers." icon={GitBranch}/>}</CardContent><CardFooter><Button variant="ghost" size="sm" onClick={()=>navigate('workers')}>Manage workers<ArrowUpRight data-icon="inline-end"/></Button></CardFooter></Card>}
                <Card size="sm"><CardHeader><CardTitle>Destinations</CardTitle><CardDescription>{panels.length} available panels</CardDescription><CardAction><Layers3 className="size-4 text-muted-foreground"/></CardAction></CardHeader><CardContent className="flex flex-col gap-3">{panels.length?panels.map(panel=><div key={panel.id} className="flex min-w-0 items-center justify-between gap-2"><div className="min-w-0"><p className="truncate text-xs font-medium">{panel.name}</p><p className="mt-0.5 truncate text-[10px] text-muted-foreground">{new URL(panel.origin).host}</p></div><Badge variant="outline">{panel.role}</Badge></div>):<Blank title="No destinations" description="Connect Nileframe to choose a panel." icon={Link2}/>}</CardContent><CardFooter><Button variant="ghost" size="sm" onClick={()=>navigate('connections')}>Manage connections<ArrowUpRight data-icon="inline-end"/></Button></CardFooter></Card>
              </aside>
            </div>
          </>}
          {view==='transfers'&&<TransfersView panels={panels} onTrace={setTrace} onChange={refresh}/>}
          {view==='browse'&&<SiteBrowser panels={panels} onWorkers={()=>navigate('workers')} onQueued={refresh}/>}
          {view==='watchers'&&<WatcherConfigurationsView panels={panels} onChange={refresh} onWorkers={()=>navigate('workers')}/>}
          {view==='connections'&&(member?<MemberConnections member={member} onChange={refresh}/>:<ConnectionsView data={connections.data} onChange={refresh}/>)}
          {view==='account'&&member&&<FlowAccountSecurity member={member}/>}
          {view==='workers'&&<WorkersView member={member??undefined} onChange={refresh}/>}
          {view==='metadata'&&<MetadataView jobs={[]} onTrace={setTrace} onChange={refresh}/>}
          {view==='mappings'&&(member||connections.data?<MetadataMappings panels={panels} query={query}/>:!connections.error&&<Skeleton className="h-40"/>)}
          {view==='library'&&<MetadataLibrary onTrace={setTrace}/>}
          {view==='settings'&&<SettingsView/>}
        </div>
        <footer className="mt-1 flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-[10px] text-muted-foreground"><span>Nileframe Flow<span className="mx-2 text-border">/</span>Media operations</span><span>{member?'Signed in through Nileframe Dashboard':'Self-hosted workspace'}</span></footer>
      </main>
    </SidebarInset>
    <CommandDialog open={searchOpen} onOpenChange={setSearchOpen} title="Quick navigation" description="Jump to a workspace page."><CommandInput placeholder="Go to a page…"/><CommandList><CommandEmpty>No pages found.</CommandEmpty>{['Workspace','Library','Infrastructure'].map(section=><CommandGroup key={section} heading={section}>{navigation.filter(item=>item.section===section).map(item=><CommandItem key={item.id} value={item.label} onSelect={()=>navigate(item.id)}><item.icon/><span>{item.label}</span>{item.id===view&&<CommandShortcut>Current</CommandShortcut>}</CommandItem>)}</CommandGroup>)}<CommandSeparator/><CommandGroup heading="Actions"><CommandItem onSelect={()=>{refresh();setSearchOpen(false);}}><RefreshCw/>Refresh workspace</CommandItem></CommandGroup></CommandList></CommandDialog>
    <Dialog open={!!trace} onOpenChange={open=>!open&&setTrace(null)}><DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-3xl"><DialogHeader><DialogTitle>Transfer details</DialogTitle><DialogDescription>Source activity, registration identity, and processing receipts.</DialogDescription></DialogHeader>{trace&&<TraceView id={trace}/>}</DialogContent></Dialog>
  </>;
}
