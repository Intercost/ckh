const { chromium } = require('playwright');
const BASE='http://localhost:8123';
const fs=require('fs');
const STUB=fs.readFileSync('pw-live2.js','utf8').match(/const STUB = `([\s\S]*?)`;/)[1];
(async()=>{const b=await chromium.launch();
for(const w of [390,1280]){const c=await b.newContext({viewport:{width:w,height:w>800?900:844}});const p=await c.newPage();
await p.route('**/@supabase/supabase-js@2',r=>r.fulfill({contentType:'application/javascript',body:STUB}));
await p.route(/fonts\.(googleapis|gstatic)\.com/,r=>r.abort());
await p.goto(BASE+'/teacher/live.html',{waitUntil:'load'});await p.waitForTimeout(2500);
const m=await p.evaluate(()=>{const a=document.querySelectorAll('.tip-strip a')[1];const rs=[...a.getClientRects()].map(r=>({x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)}));const bb=a.getBoundingClientRect();const cx=bb.x+bb.width/2,cy=bb.y+bb.height/2;const hit=document.elementFromPoint(cx,cy);return{rects:rs,bb:{x:Math.round(bb.x),y:Math.round(bb.y),w:Math.round(bb.width),h:Math.round(bb.height)},center:{x:Math.round(cx),y:Math.round(cy)},hit:hit?hit.tagName+'.'+hit.className:'null',pe:getComputedStyle(a).pointerEvents,disp:getComputedStyle(a).display}});
console.log('W'+w,JSON.stringify(m));
// real mouse click at first client-rect center
const r0=m.rects&&m.rects[0];if(r0){await p.mouse.click(r0.x+r0.w/2,r0.y+r0.h/2);await p.waitForTimeout(1200);console.log('W'+w,'click->',p.url());await p.goBack();await p.waitForTimeout(800);}
await c.close();}await b.close();})();
