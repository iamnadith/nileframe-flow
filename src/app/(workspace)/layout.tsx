import type {ReactNode} from 'react';
import {AccessGate} from '@/components/sign-in';
export default function Layout({children}:{children:ReactNode}){return <AccessGate>{children}</AccessGate>;}
