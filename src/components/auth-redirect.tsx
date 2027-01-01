'use client';
import {useEffect} from 'react';
import {useRouter} from 'next/navigation';
export function AuthenticatedHome(){
  const router=useRouter();
  useEffect(()=>router.replace('/transfers'),[router]);
  return <main aria-busy="true"/>;
}
