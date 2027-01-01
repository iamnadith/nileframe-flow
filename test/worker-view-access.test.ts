import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {WorkersView} from '../src/components/flow-views';
import type {DashboardMember} from '../src/lib/flow-access';

Object.assign(globalThis,{React});
const member:DashboardMember={name:'Member',email:'member@example.test',dashboard:'https://dashboard.example.test',connectionId:'member',panels:[{
  id:'panel',installation_id:'fixture',connection_id:'member',name:'Fixture panel',origin:'https://panel.example.test',role:'admin',enabled:1,
}]};
test('worker UI exposes infrastructure only to a local operator or a verified application owner',()=>{
  const render=(account?:DashboardMember)=>renderToStaticMarkup(React.createElement(WorkersView,{member:account,onChange(){}}));
  const ordinary=render(member);
  assert.match(ordinary,/Workers for your panels/);
  assert.match(ordinary,/Retry connection-blocked transfers/);
  assert.match(ordinary,/Manage your transfers/);
  assert.doesNotMatch(ordinary,/Full Chrome desktops|External workers|Worker location/);
  for(const privileged of [undefined,{...member,installationOwner:true}]){
    const html=render(privileged);
    assert.match(html,/Worker location/);assert.match(html,/Full Chrome desktops/);
    assert.doesNotMatch(html,/Workers for your panels/);
  }
});
