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
  assert.match(html,/type="email"/);
  assert.match(html,/Continue/);
  assert.doesNotMatch(html,/type="password"|First-time setup|Connect Media Panel|Dashboard|<details/);
});

test('Flow email sign-in remains available without a connected Dashboard session',()=>{
  const html=renderToStaticMarkup(React.createElement(FlowLogin,{
    settings:{enabled:false,flowEmailPassword:true},refresh(){},
  }));
  assert.match(html,/Continue/);
  assert.doesNotMatch(html,/Dashboard sign-in options/);
});

test('normal Flow provider buttons follow Flow configuration independently of Dashboard methods',()=>{
  const render=(flowGoogle:boolean,flowPasskeys:boolean)=>renderToStaticMarkup(React.createElement(FlowLogin,{
    settings:{enabled:false,flowEmailPassword:true,flowGoogle,flowPasskeys,
      methods:{password:true,google:true,passkey:true,email:true}},refresh(){},
  }));
  const passwordOnly=render(false,false);
  assert.match(passwordOnly,/type="email"/);
  assert.match(passwordOnly,/Continue/);
  assert.doesNotMatch(passwordOnly,/Continue with Google|Sign in with a Flow passkey|Opening Dashboard|\/oauth\/authorize/);
  const providers=render(true,true);
  assert.match(providers,/Continue with Google/);
  assert.match(providers,/Sign in with a passkey/);
  assert.doesNotMatch(providers,/Opening Dashboard|First-time setup/);
});

test('recovery has its own email-first screen without social provider options',()=>{
  const html=renderToStaticMarkup(React.createElement(FlowLogin,{settings:{enabled:true,flowEmailPassword:true,flowGoogle:true,flowPasskeys:true},resetMode:true,refresh(){}}));
  assert.match(html,/Reset your password/);assert.match(html,/type="email"/);
  assert.match(html,/href="\/sign-in"/);
  assert.doesNotMatch(html,/Continue with Google|Sign in with a passkey|type="password"/);
});
