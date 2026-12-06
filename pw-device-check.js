const { chromium } = require('playwright');
const STUB = `
(function(){
  const rows = [{ id:'1', name:'Mathematics', curriculum:'Cambridge', status:'open' }];
  function q(){ const p = new Proxy(function(){}, { get(_, k){ if (k==='then') return (res,rej)=>Promise.resolve({data:rows,error:null}).then(res,rej); return () => p; } }); return p; }
  window.supabase = { createClient: () => ({ from: q, rpc: async()=>({data:null,error:null}), auth:{ getSession: async()=>({data:{session:null}}) }, storage:{from:()=>({})} }) };
})();`;
(async () => {
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1000, height: 900 } })).newPage();
  const errs = [];
  page.on('pageerror', e => errs.push(e.message));
  await page.route('**/@supabase/supabase-js@2', r => r.fulfill({ contentType: 'application/javascript', body: STUB }));
  await page.route(/fonts\.(googleapis|gstatic)\.com/, r => r.abort());
  await page.goto('http://localhost:8123/apply-teacher.html', { waitUntil: 'load' });
  await page.waitForTimeout(1200);
  const state = () => page.evaluate(() => ({
    groupShown: getComputedStyle(document.getElementById('otherDeviceGroup')).display !== 'none',
    otherRequired: document.getElementById('otherDevice').required
  }));
  console.log('initial       :', JSON.stringify(await state()));
  await page.evaluate(() => { const s = document.getElementById('hasPenTablet'); s.value = 'no'; s.dispatchEvent(new Event('change', { bubbles: true })); });
  console.log('tablet = no   :', JSON.stringify(await state()));
  await page.evaluate(() => { const s = document.getElementById('hasPenTablet'); s.value = 'yes'; s.dispatchEvent(new Event('change', { bubbles: true })); });
  console.log('tablet = yes  :', JSON.stringify(await state()));
  console.log('ERRORS:', errs.length ? errs : 'none');
  await browser.close();
})();
