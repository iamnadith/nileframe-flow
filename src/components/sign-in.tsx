'use client';

import {createContext,useContext,useEffect,useState,useSyncExternalStore,type FormEvent,type ReactNode} from 'react';
import {ArrowRight,Eye,EyeOff,Fingerprint,LoaderCircle,Mail,ShieldCheck} from 'lucide-react';
import Link from 'next/link';
import {api,useResource} from '@/lib/api';
import type {DashboardMember,DashboardLogin,FlowAccessStatus,LoginMethods} from '@/lib/flow-access';
import {Alert,AlertDescription,AlertTitle} from './ui/alert';
import {Button} from './ui/button';
import {Field,FieldDescription,FieldGroup,FieldLabel,FieldSeparator} from './ui/field';
import {Input} from './ui/input';
import {InputGroup,InputGroupAddon,InputGroupButton,InputGroupInput} from './ui/input-group';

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

function GoogleMark(){
  return <svg viewBox="0 0 48 48" data-icon="inline-start" aria-hidden>
    <path fill="#4285F4" d="M43.6 24.5c0-1.4-.1-2.7-.4-4H24v7.7h11a9 9 0 0 1-4.1 6v5h6.6c3.8-3.5 6.1-8.6 6.1-14.7Z"/>
    <path fill="#34A853" d="M24 44c5.5 0 10.1-1.8 13.5-4.8l-6.6-5a12.6 12.6 0 0 1-18.8-6.6H5.3v5.2A20.3 20.3 0 0 0 24 44Z"/>
    <path fill="#FBBC05" d="M12.1 27.6a12 12 0 0 1 0-7.2v-5.2H5.3a20 20 0 0 0 0 17.6Z"/>
    <path fill="#EA4335" d="M24 11.8c3 0 5.8 1.1 7.9 3.1l5.9-5.8A19.4 19.4 0 0 0 24 4 20.3 20.3 0 0 0 5.3 15.2l6.8 5.2A12.4 12.4 0 0 1 24 11.8Z"/>
  </svg>;
}
function notice(){
  if(typeof window==='undefined')return '';
  switch(new URLSearchParams(location.search).get('signIn')){
    case 'denied':return 'Sign-in was cancelled or access changed. Check your Flow access and panel permissions in Dashboard.';
    case 'expired':return 'This sign-in request expired or was already used. Start again in this tab.';
    case 'unavailable':return 'Flow could not confirm the Dashboard connection. Please try again.';
    case 'disconnected':return 'Your account was disconnected from Flow.';
    case 'revoke':return 'Disconnected locally. Open Dashboard applications to confirm revocation before reconnecting.';
    default:return '';
  }
}

type Choice = keyof LoginMethods | 'dashboard';

// The browser posts only the email and the one-time OAuth request to Dashboard.
// Credentials and verification codes never pass through Flow.
function continueOnDashboard(target: URL, method: Choice, email?: string) {
  const form = document.createElement('form');
  form.hidden = true;
  form.method = 'post';
  form.action = new URL('/api/v1/flow/sign-in', target.origin).href;
  target.searchParams.delete('method');
  const values = { returnTo: target.pathname + target.search, method, ...(email ? { email } : {}) };
  for (const [name, value] of Object.entries(values)) {
    const field = document.createElement('input');
    field.type = 'hidden';
    field.name = name;
    field.value = value;
    form.append(field);
  }
  document.body.append(form);
  try { form.submit(); } finally { form.remove(); }
}

function DashboardEntry({ settings }: { settings: DashboardLogin }) {
  const [pending, setPending] = useState<Choice | null>(null);
  const [failure, setFailure] = useState('');
  const [code, setCode] = useState(false);
  const methods = settings.methods;
  const direct = !!settings.directSignIn;
  const passkey = !!methods?.passkey && typeof window !== 'undefined' && 'PublicKeyCredential' in window;
  // Restore an interactive form if the user navigates back from Dashboard.
  useEffect(() => {
    const restore = () => setPending(null);
    window.addEventListener('pageshow', restore);
    return () => window.removeEventListener('pageshow', restore);
  }, []);

  async function start(method: Choice, email?: string) {
    if (pending) return;
    setPending(method);
    setFailure('');
    try {
      const response = await api<{url:string;directSignIn?:boolean}>('/auth/dashboard', { method });
      const target = new URL(response.url);
      if (target.origin !== settings.dashboard || target.pathname !== '/oauth/authorize' ||
          target.username || target.password || target.searchParams.get('method') !== method)
        throw new Error('Dashboard configuration changed. Refresh the page before continuing.');
      if (method !== 'dashboard' && direct && response.directSignIn) {
        continueOnDashboard(target, method, email);
      } else {
        location.assign(target.href);
      }
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'Unable to start Dashboard sign-in.');
      setPending(null);
    }
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const email = String(new FormData(event.currentTarget).get('email') ?? '').trim();
    if (email) void start(code || !methods?.password ? 'email' : 'password', email);
  }
  function provider(method: Choice, label: string, icon: ReactNode) {
    return <Button type="button" className="w-full" variant={method === 'dashboard' ? 'default' : 'outline'}
      onClick={() => void start(method)} disabled={!!pending}>
      {pending === method ? <LoaderCircle className="animate-spin" data-icon="inline-start"/> : icon}
      {pending === method ? 'Continuing…' : label}
    </Button>;
  }
  return <>
    {failure && <Alert variant="destructive"><AlertDescription role="alert">{failure}</AlertDescription></Alert>}
    {direct && (methods?.email || methods?.password) ?
      <form onSubmit={submit} method="post">
        <FieldGroup>
          <Field>
            <div className="flex items-center justify-between gap-2">
              <FieldLabel htmlFor="sign-in-email">Email</FieldLabel>
              {methods.email && methods.password && <button type="button" disabled={!!pending}
                className="text-[.8125rem] underline underline-offset-4" onClick={() => setCode(value => !value)}>
                {code ? 'Use account sign-in' : 'Use an email code'}
              </button>}
            </div>
            <Input id="sign-in-email" name="email" type="email" autoComplete="username" autoCapitalize="none"
              spellCheck={false} placeholder="m@example.com" required maxLength={254} disabled={!!pending}/>
          </Field>
          <Button type="submit" className="w-full" disabled={!!pending}>
            {pending === 'password' || pending === 'email' ? <><LoaderCircle className="animate-spin" data-icon="inline-start"/>
              {pending === 'email' ? 'Sending code…' : 'Continuing…'}</> : code || !methods.password ? 'Send sign-in code' : 'Continue'}
          </Button>
        </FieldGroup>
      </form> :
      provider('dashboard', 'Continue with Nileframe', <ArrowRight data-icon="inline-start"/>)}
    {(passkey || methods?.google || (!direct && methods?.email)) && <div className="flex flex-col gap-5">
      <FieldSeparator>Or</FieldSeparator>
      <FieldGroup className="gap-2">
        {methods?.google && provider('google', 'Continue with Google', <GoogleMark/>)}
        {passkey && provider('passkey', 'Continue with passkey', <Fingerprint data-icon="inline-start"/>)}
        {!direct && methods?.email && provider('email', 'Use an email code', <Mail data-icon="inline-start"/>)}
      </FieldGroup>
    </div>}
    {direct && <button type="button" disabled={!!pending} onClick={() => void start('dashboard')}
      className="self-center text-[.8125rem] underline underline-offset-4">
      {pending === 'dashboard' ? 'Opening Dashboard…' : 'Use an existing Dashboard session'}
    </button>}
  </>;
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

export function AccessGate({children,operatorOnly=false}:{children:ReactNode;operatorOnly?:boolean}){
  const dark=useFlowTheme();
  useEffect(()=>{document.documentElement.classList.toggle('dark',dark);},[dark]);
  const {data,error,refresh}=useResource<FlowAccessStatus>('/auth/status',true,30000);
  const options=useResource<DashboardLogin>('/auth/options',!!data?.initialized&&!data.authenticated,0);
  const refreshOptions=options.refresh;
  const [operator,setOperator]=useState(false);
  useEffect(()=>{
    const expired=()=>location.replace('/');
    const visible=()=>{if(document.visibilityState==='visible'){
      refresh();
      if(data?.initialized&&!data.authenticated)refreshOptions();
    }};
    window.addEventListener('flow-session-expired',expired);
    window.addEventListener('flow-access-changed',refresh);
    document.addEventListener('visibilitychange',visible);
    return()=>{
      window.removeEventListener('flow-session-expired',expired);
      window.removeEventListener('flow-access-changed',refresh);
      document.removeEventListener('visibilitychange',visible);
    };
  },[refresh,refreshOptions,data?.initialized,data?.authenticated]);
  if(data?.authenticated&&!error){
    if(operatorOnly&&data.member)return <main className="flow-auth mx-auto flex min-h-svh w-full max-w-sm flex-col justify-center gap-4 p-6">
      <Alert><ShieldCheck aria-hidden/><AlertTitle>Administrator access required</AlertTitle>
        <AlertDescription>Worker desktops and browser verification are available to the local Flow administrator.</AlertDescription>
      </Alert>
      <Link className="text-sm underline" href="/">Return to Flow</Link>
    </main>;
    // Do not reuse another account's cached query results, drafts or dialogs.
    const identity=data.member?JSON.stringify([data.member.connectionId,data.member.panels.map(panel=>[panel.id,panel.role])]):'operator';
    return <Account.Provider key={identity} value={data.member}>{children}</Account.Provider>;
  }
  const setup=!!data&&!data.initialized;
  const dashboard=options.data?.enabled&&!options.error;
  const local=setup||operator||(!dashboard&&!!(options.data||options.error));
  const waiting=!data||!setup&&!operator&&!options.data&&!options.error;
  const message=notice();
  return <main className="flow-auth mx-auto flex min-h-svh w-full flex-col items-center justify-center p-4 sm:p-6 md:p-10">
    <section className="flex w-full min-w-0 max-w-[22rem] flex-col gap-6">
      <header className="flex w-full flex-col items-center gap-2 text-center">
        <Link href="/" prefetch={false} aria-label="Nileframe Flow home" className="mb-2 flex items-center justify-center">
          <svg width={48} height={24*48/28} viewBox="0 0 28 24" fill="none" stroke="currentColor" aria-hidden>
            <rect x="5.5" y="6.5" width="17" height="11" rx="1"/><path d="M5 3.5h18M5 20.5h18"/>
          </svg>
        </Link>
        <h1 className="text-2xl leading-[1.2] font-semibold tracking-[-.035em] wrap-anywhere">
          {setup?'Set up your workspace':local?'Administrator sign-in':'Welcome to Nileframe'}
        </h1>
        {local&&<p className="max-w-xs text-[.8125rem] leading-relaxed text-muted-foreground">
          {setup?'Create the local administrator for this installation.':'Use the administrator account for this Flow installation.'}
        </p>}
      </header>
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
          local?<>
            {!setup&&options.error&&!operator&&<Alert><AlertDescription>
              Dashboard sign-in is unavailable.
              <Button variant="outline" size="sm" onClick={options.refresh}>Retry Dashboard</Button>
            </AlertDescription></Alert>}
            <OperatorForm key={String(setup)} setup={setup} refresh={refresh}/>
            {!setup&&!operator&&!dashboard&&!options.error&&<div className="flex flex-col items-center gap-2 text-center text-[.8125rem] leading-relaxed text-muted-foreground">
              <p>Dashboard sign-in needs a connected Flow installation and a grant in Dashboard’s Flow access settings.</p>
              <button type="button" className="underline underline-offset-4" onClick={refreshOptions}>Check Dashboard sign-in</button>
            </div>}
          </>:dashboard&&options.data&&<DashboardEntry settings={options.data}/>}
        {!setup&&data&&(dashboard||waiting)&&<Button type="button" variant="link" className="self-center text-xs text-muted-foreground" onClick={()=>setOperator(value=>!value)}>
          <ShieldCheck data-icon="inline-start"/>{operator?'Back to Dashboard sign-in':'Local administrator'}
        </Button>}
      </>}
    </section>
  </main>;
}
