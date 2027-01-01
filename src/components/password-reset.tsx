'use client';
import {useRouter} from 'next/navigation';
import {useResource} from '@/lib/api';
import type {DashboardLogin} from '@/lib/flow-access';
import {FlowLogin} from './flow-login';
import {useFlowTheme} from './sign-in';
import {useEffect} from 'react';
export function PasswordReset(){
  const options=useResource<DashboardLogin>('/auth/options',true,0,undefined,false),router=useRouter(),dark=useFlowTheme();
  useEffect(()=>{document.documentElement.classList.toggle('dark',dark);},[dark]);
  return <main className="flow-auth flex min-h-svh items-center justify-center p-4 sm:p-6 md:p-10"><section className="w-full max-w-[22rem]">
    {options.data?<FlowLogin settings={options.data} resetMode refresh={()=>router.replace('/profile')}/>:<p role="status">{options.error?.message||'Loading…'}</p>}
  </section></main>;
}
