import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {SourceTargetSelector} from '../src/components/source-target-selector';
import {sourceCatalog} from '../src/lib/source-catalog';

test('transfer platforms include every available adapter independently of watcher support',()=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,'React');
  Object.defineProperty(globalThis,'React',{configurable:true,value:React});
  try{
    for(const context of ['transfer','watcher'] as const){
      const html=renderToStaticMarkup(React.createElement(SourceTargetSelector,{context,value:[],panelId:'',onChange(){}}));
      const labels=html.match(/<label[^>]*>.*?<\/label>/g)??[];
      const expected=sourceCatalog.filter(site=>site.available&&(context==='transfer'||site.watchable));
      assert.deepEqual(labels.map(label=>label.replace(/<[^>]*>/g,'')),expected.map(site=>site.name));
      for(const label of labels){
        assert.match(label,/role="checkbox"/);
        assert.doesNotMatch(label,/ disabled[ =>]/);
      }
    }
  }finally{
    if(previous)Object.defineProperty(globalThis,'React',previous);
    else Reflect.deleteProperty(globalThis,'React');
  }
});
