import test from 'node:test';
import assert from 'node:assert/strict';
import {verificationPoint} from '../src/lib/browser-verification-input';

const shown={id:'shown-session',width:1280,height:720,frame_version:3};
const bounds={left:100,top:50,width:640,height:360};
test('resized image gestures retain the displayed frame and map to its viewport',()=>{
  const frame={...shown};
  const gesture=verificationPoint(frame,frame.id,bounds,420,230)!;
  assert.equal(gesture.x,640);assert.equal(gesture.y,360);
  frame.frame_version=4;
  assert.equal(gesture.target.frame_version,3,'A queued gesture cannot acquire a newer unseen frame version');
});
test('switching verification sessions or an unloaded image cannot send input to the old worker',()=>{
  assert.equal(verificationPoint(shown,'different-session',bounds,420,230),null);
  assert.equal(verificationPoint(null,shown.id,bounds,420,230),null);
  assert.equal(verificationPoint(shown,shown.id,{...bounds,width:0},420,230),null);
});
test('coordinates outside the actual image and nonfinite gestures are rejected',()=>{
  for(const [x,y] of [[99,50],[740,50],[100,49],[100,410],[NaN,50]])
    assert.equal(verificationPoint(shown,shown.id,bounds,x,y),null);
  const edge=verificationPoint(shown,shown.id,bounds,739.9,409.9)!;
  assert.equal(edge.x,1279);assert.equal(edge.y,719);
});
