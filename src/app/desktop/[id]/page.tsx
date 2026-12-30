import {notFound} from 'next/navigation';
import {AccessGate} from '@/components/sign-in';
import {ConnectDesktop} from '@/components/chrome-desktops';

export default async function Desktop({params}:{params:Promise<{id:string}>}){
  const {id}=await params;
  if(!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id))notFound();
  return <AccessGate operatorOnly><ConnectDesktop key={id} id={id}/></AccessGate>;
}
