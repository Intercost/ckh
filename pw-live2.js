const { chromium } = require('playwright');
const BASE = 'http://localhost:8123';
const SHOTS = __dirname + '/pw-shots';
require('fs').mkdirSync(SHOTS, { recursive: true });

const STUB = `
(function(){
  const teacher = { id:'t1', role:'teacher', name:'Ms Test Teacher', email:'t@ckh.test', subjects:['Mathematics'], curriculum:'Cambridge', agreement_signed:true, agreementSigned:true };
  const now = Date.now();
  const iso = ms => new Date(now + ms).toISOString();
  const vc = [
    { id:'c-live', title:'Algebra live now', subject:'Mathematics', grade:'Year 8', scheduled_at: iso(-30*60000), duration_minutes:60, room_name:'roomlive1', started_at: iso(-20*60000), status:'scheduled' },
    { id:'c-end', title:'Finished lesson', subject:'Mathematics', grade:'Year 8', scheduled_at: iso(-3*3600e3), duration_minutes:60, room_name:'roomend1', started_at: iso(-4*3600e3), status:'scheduled' },
    { id:'c-up', title:'Upcoming quiz class', subject:'Mathematics', grade:'Year 9', scheduled_at: iso(26*3600e3), duration_minutes:45, room_name:'roomup01', started_at:null, status:'scheduled' }
  ];
  const recs = []; // no recordings -> afterBanner should show for c-end
  function rows(t){
    if (t==='virtual_classes') return vc;
    if (t==='lesson_recordings') return recs;
    if (t==='profiles') return [teacher];
    return [];
  }
  function exec(t, st){
    if (st.op!=='select') return Promise.resolve({data: st.single?{}:null,error:null});
    const d = rows(t);
    if (st.single) { const r = Array.isArray(d)?d[0]:d; return Promise.resolve({data:r||null,error:r?null:{message:'nf'}}); }
    return Promise.resolve({data:d,error:null});
  }
  function qb(t){ const st={op:'select',single:false}; const b={
    select(){return b},eq(){return b},in(){return b},order(){return b},limit(){return b},neq(){return b},ilike(){return b},gte(){return b},lte(){return b},lt(){return b},gt(){return b},is(){return b},not(){return b},or(){return b},filter(){return b},contains(){return b},overlaps(){return b},match(){return b},textSearch(){return b},
    single(){st.single=true;return b},maybeSingle(){st.single=true;return b},
    insert(){st.op='insert';return b},update(){st.op='update';return b},upsert(){st.op='upsert';return b},delete(){st.op='delete';return b},
    then(r,j){return exec(t,st).then(r,j)} }; return b; }
  window.supabase={createClient:()=>({
    from:qb, rpc:async()=>({data:null,error:null}),
    auth:{getSession:async()=>({data:{session:{user:{id:'t1',email:'t@ckh.test'}}}}),getUser:async()=>({data:{user:{id:'t1'}}}),signOut:async()=>({error:null}),onAuthStateChange(){return{data:{subscription:{unsubscribe(){}}}}}},
    storage:{from:()=>({createSignedUrl:async()=>({data:{signedUrl:'about:blank'},error:null}),upload:async()=>({data:{},error:null}),remove:async()=>({})})},
    channel(){return{on(){return this},subscribe(){return this},unsubscribe(){}}},
    functions:{invoke:async()=>({data:{success:true},error:null})}
  })};
})();`;

(async () => {
  const browser = await chromium.launch();
  const errs = [];
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('PAGEERR ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errs.push('CON ' + m.text().slice(0, 160)); });
  page.on('dialog', d => { console.log('DIALOG:', d.message().slice(0, 80)); d.accept(); });
  await page.route('**/@supabase/supabase-js@2', r => r.fulfill({ contentType: 'application/javascript', body: STUB }));
  await page.route(/fonts\.(googleapis|gstatic)\.com/, r => r.abort());
  await page.route('**/meet.jit.si/**', r => r.fulfill({ contentType: 'text/html', body: '<html>jitsi</html>' }));
  await page.goto(BASE + '/teacher/live.html', { waitUntil: 'load' });
  await page.waitForTimeout(3000);
  console.log('URL after load:', page.url());

  // inventory of clickable things
  const inv = await page.evaluate(() => {
    const els = [...document.querySelectorAll('button, a.btn-start, a[href], .class-actions a, .ab-actions a, .tip-strip a')];
    return els.filter(e => e.offsetParent !== null).map(e => ({
      tag: e.tagName, text: (e.textContent || '').trim().slice(0, 45),
      href: e.getAttribute('href'), onclick: (e.getAttribute('onclick') || '').slice(0, 60),
      disabled: e.disabled || null, cls: e.className.slice(0, 40)
    }));
  });
  console.log('CLICKABLES:', JSON.stringify(inv, null, 1));

  // elementFromPoint over the two tip links
  const hit = await page.evaluate(() => {
    const out = [];
    document.querySelectorAll('.tip-strip a, #afterBanner a').forEach(a => {
      const r = a.getBoundingClientRect();
      const el = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      out.push({ text: a.textContent.trim(), href: a.getAttribute('href'), hit: el ? (el.tagName + '.' + el.className) : 'none', same: el === a || a.contains(el) });
    });
    return out;
  });
  console.log('HIT TEST:', JSON.stringify(hit));

  // click each tip/banner link and record navigation (use context route to stay)
  for (const sel of ['.tip-strip a >> nth=0', '.tip-strip a >> nth=1', '#afterBanner .ab-actions a >> nth=0', '#afterBanner .ab-actions a >> nth=1']) {
    try {
      await page.click(sel, { timeout: 3000 });
      await page.waitForTimeout(1200);
      console.log('CLICK', sel, '->', page.url());
      await page.goBack(); await page.waitForTimeout(800);
    } catch (e) { console.log('CLICK FAIL', sel, e.message.split('\n')[0]); }
  }

  // back on live page: test buttons
  await page.goto(BASE + '/teacher/live.html', { waitUntil: 'load' });
  await page.waitForTimeout(2500);
  const btns = await page.$$('.class-card button, .schedule-btn, #afterBanner a, .modal-actions button');
  console.log('BUTTON COUNT:', btns.length);
  for (const b of btns) {
    const label = (await b.textContent())?.trim().slice(0, 40);
    const dis = await b.isDisabled();
    console.log('BTN:', JSON.stringify(label), 'disabled=' + dis);
  }
  await page.screenshot({ path: SHOTS + '/live-1280.png', fullPage: true });
  console.log('ERRS:', errs.slice(0, 15));
  await browser.close();
})();
