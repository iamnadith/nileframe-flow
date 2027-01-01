import {AccessGate} from '@/components/sign-in';
import {AuthenticatedHome} from '@/components/auth-redirect';
export default function Page(){return <AccessGate><AuthenticatedHome/></AccessGate>;}
