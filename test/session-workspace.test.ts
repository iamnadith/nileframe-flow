import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {ApiError} from '../src/lib/api';
import {sessionCheckInterrupted} from '../src/lib/session-access';
import {SessionWorkspace} from '../src/components/sign-in';
import type {DashboardMember} from '../src/lib/flow-access';

Object.assign(globalThis,{React});
const member:DashboardMember={name:'Member',email:'member@example.test',dashboard:'https://dashboard.example.test',connectionId:'member',panels:[]};

test('only transport and temporary service failures preserve an already authenticated workspace',()=>{
  for(const status of [0,408,429,500,502,503,504])assert.equal(sessionCheckInterrupted(new ApiError('Temporary',status)),true);
  for(const status of [400,401,403,404,409,410,422])assert.equal(sessionCheckInterrupted(new ApiError('Denied',status)),false);
});

test('temporary access failures keep workspace content mounted but pause its controls without displaying sign-in',()=>{
  const render=(error?:ApiError)=>renderToStaticMarkup(React.createElement(SessionWorkspace,{member,error,onRetry(){}},
    React.createElement('form',null,React.createElement('input',{defaultValue:'Unsaved draft'}))));
  const normal=render();
  assert.match(normal,/Unsaved draft/);assert.doesNotMatch(normal,/inert=""|Retry access check/);
  const interrupted=render(new ApiError('Temporary',503));
  assert.match(interrupted,/Unsaved draft/);assert.match(interrupted,/inert=""/);
  assert.match(interrupted,/Your session and unsaved work are preserved/);assert.match(interrupted,/Retry access check/);
  assert.doesNotMatch(interrupted,/Sign in to Flow|Sign out/);
});

test('cached panel membership never unlocks the worker desktop for an ordinary member',()=>{
  const html=renderToStaticMarkup(React.createElement(SessionWorkspace,{member,operatorOnly:true,
    error:new ApiError('Temporary',503),onRetry(){}},'Privileged desktop'));
  assert.match(html,/Installation owner access required/);assert.doesNotMatch(html,/Privileged desktop/);
});
