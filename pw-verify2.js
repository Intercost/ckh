const { chromium } = require('playwright');
const fs = require('fs');
const BASE = 'http://localhost:8123';
const SHOTS = __dirname + '/pw-shots';
fs.mkdirSync(SHOTS, { recursive: true });

function stub(admin) {
  return `
(function(){
  const adminProfile = { id:'admin1', role:'admin', name:'Test Admin', email:'admin@ckh.test' };
  const studentProfile = { id:'stu1', role:'student', name:'Test Student', email:'s@ckh.test' };
  const recs = [{ id:'rec1', title:'Algebra basics', subject:'Mathematics', grade:'Form 1', teacher_name:'Ms Test', lesson_date:'2025-12-01', drive_url:'https://drive.google.com/file/d/FAKEID123/view', drive_file_id:'FAKEID123', size_bytes:1024*1024*50, notes:'Intro lesson' }];
  function rows(table){
    if (table==='lesson_recordings') return recs;
    if (table==='profiles') return [adminProfile];
    return [];
  }
  function exec(table, st){
    if (st.op !== 'select') return Promise.resolve({ data: st.single ? {} : null, error: null });
    let d = rows(table);
    if (st.single) {
      const row = Array.isArray(d) ? d[0] : d;
      return Promise.resolve({ data: row || null, error: row ? null : { message: 'not found' } });
    }
    return Promise.resolve({ data: d, error: null });
  }
  function qb(table){
    const st = { op:'select', single:false };
    const b = {
      select(){ return b; }, eq(){ return b; }, in(){ return b; },
      order(){ return b; }, limit(){ return b; }, neq(){ return b; }, ilike(){ return b; },
      single(){ st.single=true; return b; }, maybeSingle(){ st.single=true; return b; },
      insert(){ st.op='insert'; return b; }, update(){ st.op='update'; return b; },
      upsert(){ st.op='upsert'; return b; }, delete(){ st.op='delete'; return b; },
      then(res, rej){ return exec(table, st).then(res, rej); }
    };
    return b;
  }
  const client = {
    from: qb,
    rpc: async () => ({ data: null, error: null }),
    auth: {
      getSession: async () => ({ data: { session: ${admin ? '{ user: { id: \'admin1\', email: \'admin@ckh.test\' } }' : 'null'} } }),
      getUser: async () => ({ data: { user: ${admin ? '{ id: \'admin1\' }' : 'null'} }, error: null }),
      signOut: async () => ({ error: null }),
      onAuthStateChange(){ return { data: { subscription: { unsubscribe(){} } } }; }
    },
    storage: { from: () => ({ createSignedUrl: async () => ({ data: { signedUrl: 'about:blank' }, error: null }), upload: async () => ({ data: {}, error: null }), remove: async () => ({}) }) },
    channel(){ return { on(){return this}, subscribe(){return this}, unsubscribe(){} }; },
    functions: { invoke: async () => ({ data: { success: true }, error: null }) }
  };
  window.supabase = { createClient: () => client };
})();`;
}

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  async function newPage(w, h, admin) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h } });
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(`[${w}] ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/favicon|supabase-js|emailjs|drive\.google/i.test(m.text())) errors.push(`[${w}] ${m.text().slice(0,160)}`); });
    await page.route('**/@supabase/supabase-js@2', r => r.fulfill({ contentType: 'application/javascript', body: stub(admin) }));
    await page.route(/fonts\.(googleapis|gstatic)\.com/, r => r.abort());
    return { ctx, page };
  }

  // ---------- index.html header + tiles ----------
  for (const [w, h, tag] of [[320, 640, '320'], [360, 640, '360'], [390, 844, '390'], [1280, 800, '1280']]) {
    const { ctx, page } = await newPage(w, h, false);
    await page.goto(BASE + '/index.html', { waitUntil: 'load' });
    await page.waitForTimeout(800);
    const m = await page.evaluate(() => {
      const header = document.querySelector('header.site');
      const name = document.querySelector('.brand-text .name');
      const sub = document.querySelector('.brand-text .sub');
      const login = document.querySelector('.nav-login');
      const burger = document.getElementById('navBurger');
      const links = document.getElementById('siteNavLinks');
      const cards = [...document.querySelectorAll('.curr-card')];
      const rows = {};
      cards.forEach(c => { const t = Math.round(c.getBoundingClientRect().top); (rows[t] = rows[t] || []).push(c.offsetHeight); });
      const rowHeights = Object.values(rows).map(g => Math.max(...g) - Math.min(...g));
      const hr = header.getBoundingClientRect();
      return {
        scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth,
        headerH: Math.round(hr.height),
        nameLines: name ? Math.round(name.getBoundingClientRect().height / parseFloat(getComputedStyle(name).lineHeight || 20)) : -1,
        nameClipped: name ? name.scrollWidth > name.clientWidth + 1 : null,
        subVisible: sub ? getComputedStyle(sub).display !== 'none' : null,
        loginH: login ? Math.round(login.getBoundingClientRect().height) : null,
        burgerVisible: burger ? getComputedStyle(burger).display !== 'none' : null,
        linksDisplay: links ? getComputedStyle(links).display : null,
        cardCount: cards.length,
        maxRowDiff: Math.max(...rowHeights),
        cardHs: cards.map(c => c.offsetHeight)
      };
    });
    console.log(`INDEX ${tag}:`, JSON.stringify(m));
    await page.screenshot({ path: `${SHOTS}/index-${tag}.png` });
    // burger toggle on mobile widths
    if (w <= 980) {
      await page.click('#navBurger');
      await page.waitForTimeout(200);
      const open = await page.evaluate(() => ({
        open: document.getElementById('siteNavLinks').classList.contains('open'),
        expanded: document.getElementById('navBurger').getAttribute('aria-expanded'),
        scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth
      }));
      console.log(`BURGER ${tag}:`, JSON.stringify(open));
      await page.screenshot({ path: `${SHOTS}/index-burger-${tag}.png` });
      await page.click('#navBurger');
    }
    await ctx.close();
  }

  // ---------- coding.html images ----------
  for (const [w, h, tag] of [[360, 640, '360'], [1280, 800, '1280']]) {
    const { ctx, page } = await newPage(w, h, false);
    await page.goto(BASE + '/coding.html', { waitUntil: 'load' });
    await page.waitForTimeout(800);
    const m = await page.evaluate(() => {
      const hero = document.querySelector('.hero-img');
      const wraps = [...document.querySelectorAll('.level-img-wrap')];
      const hr = hero.getBoundingClientRect();
      return {
        scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth,
        heroRatio: +(hr.width / hr.height).toFixed(2), heroW: Math.round(hr.width), heroH: Math.round(hr.height),
        wraps: wraps.map(wp => { const r = wp.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), ratio: +(r.width / r.height).toFixed(2) }; })
      };
    });
    console.log(`CODING ${tag}:`, JSON.stringify(m));
    await page.screenshot({ path: `${SHOTS}/coding-${tag}.png`, fullPage: false });
    await page.evaluate(() => document.querySelector('.levels, #levels, main')?.scrollIntoView?.());
    await page.screenshot({ path: `${SHOTS}/coding-levels-${tag}.png` });
    await ctx.close();
  }

  // ---------- admin/recordings.html player ----------
  for (const [w, h, tag] of [[1280, 800, '1280'], [390, 844, '390']]) {
    const { ctx, page } = await newPage(w, h, true);
    await page.goto(BASE + '/admin/recordings.html', { waitUntil: 'load' });
    await page.waitForSelector('[data-watch]', { timeout: 10000 });
    await page.click('[data-watch]');
    await page.waitForTimeout(600);
    const before = await page.evaluate(() => {
      const box = document.querySelector('#watchModal .modal-box');
      const bar = box.querySelector('.rp-bar');
      const btns = bar ? [...bar.querySelectorAll('.rp-btn')].map(b => b.textContent.trim()) : [];
      const meta = document.getElementById('watchMeta').textContent;
      const title = document.getElementById('watchTitle').textContent;
      return { btns, meta, title, scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth };
    });
    console.log(`PLAYER ${tag} open:`, JSON.stringify(before));
    await page.screenshot({ path: `${SHOTS}/player-open-${tag}.png` });
    // Theatre toggle (desktop wide mode)
    await page.click('.rp-bar .rp-btn >> nth=1');
    await page.waitForTimeout(400);
    const wide = await page.evaluate(() => {
      const box = document.querySelector('#watchModal .modal-box');
      const r = box.getBoundingClientRect();
      return { wide: box.classList.contains('rp-wide'), w: Math.round(r.width), h: Math.round(r.height), vw: innerWidth, vh: innerHeight };
    });
    console.log(`PLAYER ${tag} theatre:`, JSON.stringify(wide));
    await page.screenshot({ path: `${SHOTS}/player-theatre-${tag}.png` });
    // exit theatre via button, then Expand
    await page.click('.rp-close-theatre, .rp-bar .rp-btn >> nth=1').catch(() => {});
    await page.waitForTimeout(300);
    await page.click('.rp-bar .rp-btn >> nth=0').catch(e => console.log('expand click fail', e.message));
    await page.waitForTimeout(800);
    const fs = await page.evaluate(() => ({
      fsEl: !!(document.fullscreenElement || document.webkitFullscreenElement),
      theatre: document.getElementById('watchModal').classList.contains('rp-theatre'),
      scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth
    }));
    console.log(`PLAYER ${tag} expand:`, JSON.stringify(fs));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    const after = await page.evaluate(() => ({
      theatre: document.getElementById('watchModal').classList.contains('rp-theatre'),
      fsEl: !!(document.fullscreenElement || document.webkitFullscreenElement),
      modalOpen: document.getElementById('watchModal').classList.contains('open')
    }));
    console.log(`PLAYER ${tag} after Esc:`, JSON.stringify(after));
    await ctx.close();
  }

  console.log('ERRORS:', errors.length ? errors.slice(0, 12) : 'none');
  await browser.close();
})();
