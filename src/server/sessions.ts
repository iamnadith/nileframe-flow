import type {Context} from 'hono';
import {getCookie,setCookie} from 'hono/cookie';
import {digest,now,random} from './security';
import type {ContextEnv} from './types';

type Ctx=Context<ContextEnv>;
export type FlowSession={hash:string;dashboard_connection:string|null;dashboard_grant:string|null};
const SESSION_LIFETIME=30*24*3600;
export const cookie=(c:Ctx)=>c.env.PUBLIC_ORIGIN.startsWith('https:')?'__Host-nileframe-flow':'nileframe-flow';
export async function currentSession(c:Ctx){
  const session=getCookie(c,cookie(c));
  if(!session)return null;
  return c.env.DB.prepare('SELECT hash,dashboard_connection,dashboard_grant FROM sessions WHERE hash=? AND expires_at>?')
    .bind(await digest(session),now()).first<FlowSession>();
}

// A delegated login must save its credential, panels and session together.
// Publish the cookie only once the caller has committed these statements.
export async function prepareSession(c:Ctx,member?:{connectionId:string;grantId:string}){
  const value=random();
  const statements=[
    c.env.DB.prepare('DELETE FROM sessions WHERE expires_at<=? OR hash=?').bind(now(),await digest(getCookie(c,cookie(c))??'')),
    c.env.DB.prepare('INSERT INTO sessions(hash,expires_at,dashboard_connection,dashboard_grant) VALUES(?,?,?,?)')
      .bind(await digest(value),now()+SESSION_LIFETIME,member?.connectionId??null,member?.grantId??null),
    ...(!member?[c.env.DB.prepare('DELETE FROM flow_login_limit WHERE id=1')]:[]),
  ];
  return {statements,publish:()=>setCookie(c,cookie(c),value,{
    httpOnly:true,secure:c.env.PUBLIC_ORIGIN.startsWith('https:'),sameSite:'Lax',path:'/',maxAge:SESSION_LIFETIME,
  })};
}

export async function issueSession(c:Ctx){
  const session=await prepareSession(c);
  await c.env.DB.batch(session.statements);
  session.publish();
}
