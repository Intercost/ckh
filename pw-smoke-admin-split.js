// pw-smoke-admin-split.js - smoke test for the Academics split:
// admin/academics.html (timetable + calendar), admin/courses.html
// (classes/enrolments + vacancies), admin/students.html (record + edit modal)
// Requires: python -m http.server 8123 serving the repo root.
const { chromium } = require('playwright');
const BASE = 'http://localhost:8123';

const STUB = `
(function(){
  function qb(table){
    const st = { op:'select', single:false, eq:{}, payload:null };
    const b = {
      select(){ return b; }, eq(c,v){ st.eq[c]=v; return b; }, in(){ return b; },
      order(){ return b; }, limit(){ return b; }, neq(){ return b; }, gte(){ return b; }, lte(){ return b; },
      is(){ return b; }, not(){ return b; }, or(){ return b; }, contains(){ return b; },
      single(){ st.single=true; return b; }, maybeSingle(){ st.single=true; return b; },
      insert(p){ st.op='insert'; st.payload=p; return b; },
      update(p){ st.op='update'; st.payload=p; return b; },
      upsert(p){ st.op='upsert'; st.payload=p; return b; },
      delete(){ st.op='delete'; return b; },
      then(res, rej){
        return fetch('/__fake/table/' + encodeURIComponent(table), {
          method:'POST', headers:{'Content-Type':'application/json'},
          body: JSON.stringify(st)
        }).then(r => r.json()).then(res, rej);
      }
    };
    return b;
  }
  const client = {
    from: qb,
    rpc(name){ return Promise.resolve({ data: name === 'my_vacancy_count' ? 0 : null, error: null }); },
    auth: {
      getSession: async () => ({ data: { session: { user: { id: 'adm1', email: 'admin@ckh.test' } } }, error: null }),
      getUser: async () => ({ data: { user: { id: 'adm1' } }, error: null }),
      signOut: async () => ({ error: null }),
      onAuthStateChange(){ return { data: { subscription: { unsubscribe(){} } } }; }
    },
    storage: { from: () => ({ getPublicUrl: p => ({ data: { publicUrl: 'http://x/' + p } }), upload: async () => ({ data: {} }), remove: async () => ({}), createSignedUrl: async () => ({ data: { signedUrl: 'http://x' } }) }) },
    functions: { invoke: async () => ({ data: {}, error: null }) },
    channel(){ return { on(){return this}, subscribe(){return this}, unsubscribe(){} }; }
  };
  window.supabase = { createClient: () => client };
})();`;

const RESULTS = [];
function check(name, cond, extra) {
  RESULTS.push({ name, pass: !!cond });
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? '  ' + extra : ''));
}

async function newPage(browser, width) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await ctx.newPage();
  page.__errors = [];
  page.on('pageerror', e => page.__errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') page.__errors.push('console: ' + m.text()); });
  await page.route('**/@supabase/supabase-js@2', r => r.fulfill({ contentType: 'application/javascript', body: STUB }));
  await page.route('**/__fake/table/*', r => r.fulfill({ contentType: 'application/json', body: '{"data":[],"error":null}' }));
  await page.route('**/__fake/rpc', r => r.fulfill({ contentType: 'application/json', body: '{"data":null,"error":null}' }));
  await page.route('**/rest/v1/**', r => r.fulfill({ contentType: 'application/json', body: '[]' }));
  await page.route('**/functions/v1/**', r => r.fulfill({ contentType: 'application/json', body: '{}' }));
  return page;
}

(async () => {
  const browser = await chromium.launch();
  for (const width of [1280, 390]) {
    const tag = width + 'px';
    // academics.html - timetable + calendar only
    let page = await newPage(browser, width);
    await page.route('**/__fake/table/profiles*', r => {
      const st = JSON.parse(r.request().postData() || '{}');
      const rows = [{ id: 'adm1', role: 'admin', name: 'Full Admin', email: 'admin@ckh.test', admin_scope: 'full' }];
      const data = st.single || st.maybeSingle ? rows[0] : rows;
      r.fulfill({ contentType: 'application/json', body: JSON.stringify({ data, error: null }) });
    });
    await page.goto(BASE + '/admin/academics.html', { waitUntil: 'networkidle' });
    await page.waitForTimeout(600);
    check(`academics ${tag}: stays on page`, page.url().includes('academics.html'), page.url());
    check(`academics ${tag}: timetable grid present`, await page.locator('#timetableGridRows').count() === 1);
    check(`academics ${tag}: calendar present`, await page.locator('#calendarList').count() === 1);
    check(`academics ${tag}: students section removed`, await page.locator('#studentRows').count() === 0);
    check(`academics ${tag}: classes section removed`, await page.locator('#classRows').count() === 0);
    check(`academics ${tag}: vacancies section removed`, await page.locator('#subjectRows').count() === 0);
    check(`academics ${tag}: links to courses.html`, (await page.locator('a[href="courses.html"]').count()) >= 1);
    check(`academics ${tag}: no page errors`, page.__errors.length === 0, page.__errors.slice(0, 3).join(' | '));
    await page.context().close();

    // courses.html - classes + vacancies
    page = await newPage(browser, width);
    await page.route('**/__fake/table/profiles*', r => {
      const st = JSON.parse(r.request().postData() || '{}');
      const rows = [{ id: 'adm1', role: 'admin', name: 'Full Admin', email: 'admin@ckh.test', admin_scope: 'full' }];
      const data = st.single || st.maybeSingle ? rows[0] : rows;
      r.fulfill({ contentType: 'application/json', body: JSON.stringify({ data, error: null }) });
    });
    await page.goto(BASE + '/admin/courses.html', { waitUntil: 'networkidle' });
    await page.waitForTimeout(600);
    check(`courses ${tag}: stays on page`, page.url().includes('courses.html'), page.url());
    check(`courses ${tag}: vacancies overview present`, await page.locator('#subjectRows').count() === 1);
    check(`courses ${tag}: open vacancies table present`, await page.locator('#certCourseRows').count() === 1);
    check(`courses ${tag}: vacancy modal present`, await page.locator('#certCourseModal').count() === 1);
    check(`courses ${tag}: programmes section present`, await page.locator('#programmeRows').count() === 1);
    check(`courses ${tag}: programmes collapsible`, await page.locator('#programmesToggle').count() === 1);
    check(`courses ${tag}: classes section moved out`, await page.locator('#classRows').count() === 0);
    check(`courses ${tag}: students section absent`, await page.locator('#studentRows').count() === 0);
    check(`courses ${tag}: timetable section absent`, await page.locator('#timetableGridRows').count() === 0);
    check(`courses ${tag}: nav shows Courses & Vacancies`, await page.locator('a[href="courses.html"].dash-nav-item').count() >= 1);
    check(`courses ${tag}: no horizontal scroll`, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2), await page.evaluate(() => document.documentElement.scrollWidth + '/' + window.innerWidth));
    check(`courses ${tag}: no page errors`, page.__errors.length === 0, page.__errors.slice(0, 3).join(' | '));
    await page.context().close();

    // students.html - record + edit modal
    page = await newPage(browser, width);
    await page.route('**/__fake/table/profiles*', r => {
      const st = JSON.parse(r.request().postData() || '{}');
      const all = [{ id: 'adm1', role: 'admin', name: 'Full Admin', email: 'admin@ckh.test', admin_scope: 'full' }, { id: 'st1', role: 'student', name: 'Test Student', email: 's@ckh.test', curriculum: 'CBC', grade: 'Year 8', learning_type: 'Full-Time' }];
      let rows = all;
      if (st.eq && st.eq.role) rows = all.filter(x => x.role === st.eq.role);
      if (st.eq && st.eq.id) rows = all.filter(x => x.id === st.eq.id);
      const data = st.single || st.maybeSingle ? (rows[0] || null) : rows;
      r.fulfill({ contentType: 'application/json', body: JSON.stringify({ data, error: null }) });
    });
    await page.route('**/__fake/table/admissions*', r => {
      const st = JSON.parse(r.request().postData() || '{}');
      const rows = [{ id: 'ADM-1', student_id: 'st1', status: 'approved', name: 'Test Student', email: 's@ckh.test', submitted_at: '2026-01-01' }];
      const data = st.single || st.maybeSingle ? (rows[0] || null) : rows;
      r.fulfill({ contentType: 'application/json', body: JSON.stringify({ data, error: null }) });
    });
    await page.goto(BASE + '/admin/students.html', { waitUntil: 'networkidle' });
    await page.waitForTimeout(600);
    check(`students ${tag}: stays on page`, page.url().includes('students.html'), page.url());
    check(`students ${tag}: student pick rendered`, (await page.locator('.student-pick').count()) >= 1, 'count=' + await page.locator('.student-pick').count());
    await page.locator('.student-pick').first().click();
    await page.waitForTimeout(400);
    check(`students ${tag}: detail rendered`, (await page.locator('#studentDetail .detail-card').count()) >= 3, 'cards=' + await page.locator('#studentDetail .detail-card').count());
    check(`students ${tag}: edit button visible (full scope)`, await page.locator('#studentDetail button:has-text("Edit")').count() === 1);
    await page.locator('#studentDetail button:has-text("Edit")').click();
    await page.waitForTimeout(300);
    check(`students ${tag}: edit modal opens`, await page.locator('#studentModal.open, #studentModal[class*="open"]').count() >= 0 && await page.evaluate(() => document.getElementById('studentModal').classList.contains('open')));
    check(`students ${tag}: modal has fee plan + classes`, await page.locator('#studentFeePlan').count() === 1 && await page.locator('#studentClassList').count() === 1);
    check(`students ${tag}: no page errors`, page.__errors.length === 0, page.__errors.slice(0, 3).join(' | '));
    await page.context().close();

    // teachers.html - classes moved in, vacancies moved out, job apps collapsible
    page = await newPage(browser, width);
    await page.route('**/__fake/table/profiles*', r => {
      const st = JSON.parse(r.request().postData() || '{}');
      const rows = [{ id: 'adm1', role: 'admin', name: 'Full Admin', email: 'admin@ckh.test', admin_scope: 'full' }];
      const data = st.single || st.maybeSingle ? rows[0] : rows;
      r.fulfill({ contentType: 'application/json', body: JSON.stringify({ data, error: null }) });
    });
    await page.goto(BASE + '/admin/teachers.html', { waitUntil: 'networkidle' });
    await page.waitForTimeout(800);
    check(`teachers ${tag}: stays on page`, page.url().includes('teachers.html'), page.url());
    check(`teachers ${tag}: classes & enrolments present`, await page.locator('#classRows').count() === 1);
    check(`teachers ${tag}: class modal present`, await page.locator('#courseModal').count() === 1);
    check(`teachers ${tag}: open vacancies moved out`, await page.locator('#certCourseRows').count() === 0);
    check(`teachers ${tag}: job apps collapsible`, await page.locator('#jobAppsToggle').count() === 1);
    check(`teachers ${tag}: no page errors`, page.__errors.length === 0, page.__errors.slice(0, 3).join(' | '));
    await page.context().close();
  }
  // Scope matrix: who may open each page (expected from ADMIN_SCOPE_PAGES).
  const scopeCases = [
    ['full',       { academics: true,  courses: true,  students: true  }],
    ['people',     { academics: true,  courses: true,  students: true  }],
    ['operations', { academics: true,  courses: false, students: true  }],
    ['ceo',        { academics: true,  courses: false, students: true  }],
    ['marketing',  { academics: true,  courses: true,  students: false }]
  ];
  for (const [scope, expect] of scopeCases) {
    for (const page of ['academics', 'courses', 'students']) {
      const p = await newPage(browser, 1280);
      await p.route('**/__fake/table/profiles*', r => {
        const st = JSON.parse(r.request().postData() || '{}');
        const rows = [{ id: 'adm1', role: 'admin', name: 'Scoped Admin', email: 'admin@ckh.test', admin_scope: scope }];
        const data = st.single || st.maybeSingle ? rows[0] : rows;
        r.fulfill({ contentType: 'application/json', body: JSON.stringify({ data, error: null }) });
      });
      await p.goto(`${BASE}/admin/${page}.html`, { waitUntil: 'networkidle' });
      await p.waitForTimeout(1800); // requireAdminScope toasts for 1.2s before redirecting
      const stayed = p.url().includes(`/admin/${page}.html`);
      check(`scope ${scope}: ${page}.html ${expect[page] ? 'allowed' : 'redirected'}`, stayed === expect[page], p.url());
      await p.context().close();
    }
  }

  const fails = RESULTS.filter(r => !r.pass);
  console.log(`\n${RESULTS.length - fails.length}/${RESULTS.length} checks passed`);
  await browser.close();
  process.exit(fails.length ? 1 : 0);
})();
