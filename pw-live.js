const { chromium } = require('playwright');
const BASE='http://localhost:8123';
const STUB=`(function(){const p={id:'t1',role:'teacher',name:'Ms Test',email:'t@ckh.test',subjects:['Math'],curriculum:'Cambridge',agreement_signed:true,agreementSigned:true};const vc=[{id:'c1',title:'Algebra',subject:'Math',grade:'Y8',scheduled_at:new Date(Date.now()-3600e3).toISOString(),duration_minutes:60,room_name:'abc12345',started_at:new Date(Date.now()-7200e3).toISOString(),status:'scheduled'}];function rows(t){return t==='virtual_classes'?vc:t==='profiles'?[p]:[];}function qb(t){const st={single:false};const b={select(){return b},eq(){return b},in(){return b},order(){return b},limit(){return b},neq(){return b},ilike(){return b},gte(){return b},lte(){return b},single(){st.single=true;return b},maybeSingle(){st.single=true;return b},insert(){return b},update(){return b},upsert(){return b},delete(){return b},then(r,j){const d=rows(t);return Promise.resolve(st.single?{data:Array.isArray(d)?d[0]:d,error:null}:{data:d,error:null}).then(r,j)}};return b}window.supabase={createClient:()=>({from:qb,rpc:async()=>({data:null,error:null}),auth:{getSession:async()=>({data:{session:{user:{id:'t1'}}}}),getUser:async()=>({data:{user:{id:'t1'}}}),signOut:async()=>({}),onAuthStateChange(){return{data:{subscription:{unsubscribe(){}}}}}},storage:{from:()=>({createSignedUrl:async()=>({data:{signedUrl:'#'}}),upload:async()=>({data:{}})})},channel(){return{on(){return this},subscribe(){return this}}},functions:{invoke:async()=>({data:{success:true}})})})})();`;
(async()=>{const b=await chromium.launch();const errs=[];
const c=await b.newContext({viewport:{width:1280,height:800}});const p=await c.newPage();
p.on('pageerror',e=>errs.push('PAGEERR '+e.message));p.on('console',m=>{if(m.type()==='error')errs.push('CON '+m.text().slice(0,150))});
await p.route('**/@supabase/supabase-js@2',r=>r.fulfill({contentType:'application/javascript',body:STUB}));
await p.route(/fonts\.(googleapis|gstatic)\.com/,r=>r.abort());
await p.goto(BASE+'/teacher/live.html',{waitUntil:'load'});await p.waitForTimeout(2500);
console.log('URL',p.url());
const info=await p.evaluate(()=>{const a=[...document.querySelectorAll('.tip-strip a')].map(x=>({t:x.textContent.trim(),href:x.getAttribute('href'),r:x.getBoundingClientRect()}));const el=document.elementFromPoint(a[0]?.r.x+5,a[0]?.r.y+5);return{links:a,topEl:el?el.tagName+'.'+el.className:null,tipDisplay:getComputedStyle(document.getElementById('liveRecordingTip')).display,tipCls:document.getElementById('liveRecordingTip').className}});
console.log(JSON.stringify(info,null,1));
// click take attendance
try{await p.click('.tip-strip a >> nth=0',{timeout:4000});await p.waitForTimeout(1200);console.log('after click URL',p.url());}catch(e){console.log('CLICK FAIL',e.message.split('\n')[0]);}
console.log('ERRS',errs.slice(0,10));
await b.close();})();
