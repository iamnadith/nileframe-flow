import {FlowDashboard} from './flow-dashboard';
import {Suspense} from 'react';
export function WorkspacePage(){return <Suspense fallback={<main aria-busy="true"/>}><FlowDashboard/></Suspense>;}
