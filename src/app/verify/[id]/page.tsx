import {notFound} from 'next/navigation';
import {AccessGate} from '@/components/sign-in';
import {VerificationDesktop} from '@/components/browser-verification';

export default async function Verify({params}:{params:Promise<{id:string}>}){
  const {id}=await params;
  if(!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id))notFound();
  return <AccessGate operatorOnly><VerificationDesktop key={id} selected={id}/></AccessGate>;
}
