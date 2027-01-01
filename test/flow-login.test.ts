import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {FlowLogin} from '../src/components/flow-login';
Object.assign(globalThis,{React});

test('Flow email and password is the normal sign-in when Flow email is configured',()=>{
  const html=renderToStaticMarkup(React.createElement(FlowLogin,{
    settings:{enabled:true,dashboard:'https://dashboard.example.test',flowEmailPassword:true,
      methods:{password:true,google:true,passkey:true,email:true}},
    refresh(){},
  }));
  assert.ok(html.indexOf('Sign in with Flow')<html.indexOf('First-time setup or panel account recovery'));
  assert.match(html,/First-time setup or panel account recovery/);
  assert.match(html,/Your Flow email and password remain separate/);
  assert.match(html,/Connect Media Panel account/);
  assert.doesNotMatch(html,/Sign in with email and password|Continue with Google|Sign in with a passkey/);
});

test('Flow email sign-in remains available without a connected Dashboard session',()=>{
  const html=renderToStaticMarkup(React.createElement(FlowLogin,{
    settings:{enabled:false,flowEmailPassword:true},refresh(){},
  }));
  assert.match(html,/Sign in with Flow/);
  assert.doesNotMatch(html,/Dashboard sign-in options/);
});

test('normal Flow provider buttons follow Flow configuration independently of Dashboard methods',()=>{
  const render=(flowGoogle:boolean,flowPasskeys:boolean)=>renderToStaticMarkup(React.createElement(FlowLogin,{
    settings:{enabled:false,flowEmailPassword:true,flowGoogle,flowPasskeys,
      methods:{password:true,google:true,passkey:true,email:true}},refresh(){},
  }));
  const passwordOnly=render(false,false);
  assert.match(passwordOnly,/type="email"/);
  assert.match(passwordOnly,/Sign in with Flow/);
  assert.doesNotMatch(passwordOnly,/Continue with Google|Sign in with a Flow passkey|Opening Dashboard|\/oauth\/authorize/);
  const providers=render(true,true);
  assert.match(providers,/Continue with Google/);
  assert.match(providers,/Sign in with a Flow passkey/);
  assert.doesNotMatch(providers,/Opening Dashboard|First-time setup/);
});
