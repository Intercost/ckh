/* =====================================================================
   CKH Parent Portal - shared shell, data helpers and page renderers.

   Every page in /parent is a tiny HTML file that loads this script and calls
   ParentPortal.boot('<page key>'). Parents are READ-ONLY: what they can see is
   decided by the database (migration_23_parent_portal.sql), not by this file.
   Needs: supabase client (sb) and js/db.js loaded first.
   ===================================================================== */
(function () {
  'use strict';

  const CHILD_KEY = 'ckh-parent-child';
  const DAY_ORDER = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const SUPPORT_WA = 'https://wa.me/254791197950?text=' + encodeURIComponent('Hello CKH support, I need help with the parent portal.');
  let ppRecById = {};
  let ppWatchApi = null;

  // The parent menu lives in js/nav.js (CKHNav.PARENT_NAV) - the single
  // shared definition for every portal's sidebar.
  const navHtml = activeKey => (window.CKHNav ? CKHNav.parentNavHtml(activeKey) : '');

  const CSS = `
.pp-card{background:#fff;border:1px solid var(--line);border-radius:14px;padding:18px 20px;margin-bottom:16px;}
.pp-card h2{font-family:'Fraunces',serif;font-size:19px;margin:0 0 4px;color:var(--navy-900);}
.pp-card h3{font-size:14px;margin:16px 0 8px;color:var(--navy-900);}
.pp-sub{color:var(--ink-soft);font-size:13px;margin:0 0 14px;}
.pp-muted{color:var(--ink-soft);font-size:13.5px;}
.pp-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin:12px 0;}
.pp-stat{background:var(--ivory-100);border:1px solid var(--line);border-radius:12px;padding:12px 14px;}
.pp-stat .k{font-size:12px;color:var(--ink-soft);}
.pp-stat .v{font-family:'Fraunces',serif;font-size:24px;font-weight:600;color:var(--navy-900);margin-top:2px;}
.pp-stat .n{font-size:12px;color:var(--ink-soft);margin-top:2px;}
.pp-pill{display:inline-block;font-size:12px;font-weight:600;padding:3px 10px;border-radius:999px;background:var(--gold-100);color:var(--gold-700);}
.pp-pill.ok{background:#eaf6ef;color:#176b3a;}
.pp-pill.warn{background:#fff8df;color:#8a6a1f;}
.pp-pill.bad{background:#fdecea;color:#b3261e;}
.pp-scroll{overflow-x:auto;}
.pp-table{width:100%;border-collapse:collapse;font-size:13.5px;}
.pp-table th{text-align:left;color:var(--ink-soft);font-weight:600;font-size:12px;padding:8px 10px;border-bottom:1px solid var(--line);white-space:nowrap;}
.pp-table td{padding:9px 10px;border-bottom:1px solid var(--line);vertical-align:top;}
.pp-childbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:0 0 16px;font-size:13.5px;color:var(--ink-soft);}
.pp-childbar select,.pp-select{padding:8px 12px;border:1px solid var(--line);border-radius:8px;font:inherit;background:#fff;color:var(--ink);}
.pp-bar{height:8px;background:#e9edf2;border-radius:99px;overflow:hidden;margin-top:8px;}
.pp-bar>span{display:block;height:100%;background:var(--gold-500);}
.pp-row{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center;}
.pp-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;}
.pp-field{margin-bottom:14px;}
.pp-field label{display:block;font-size:13px;font-weight:600;margin-bottom:4px;color:var(--ink);}
.pp-field input{width:100%;max-width:380px;padding:10px 12px;border:1px solid var(--line);border-radius:8px;font:inherit;box-sizing:border-box;}
.pp-notice{border-radius:12px;padding:12px 14px;font-size:13.5px;margin-bottom:14px;background:#fff8e6;border:1px solid #f0d78c;color:var(--navy-900);}
.pp-notice.ok{background:#eaf6ef;border-color:#b7dfc6;}
`;

  // ---------------------------------------------------------------- helpers
  const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const kes = n => 'KES ' + Number(n || 0).toLocaleString('en-KE');
  const usd = n => '$' + Number(n || 0).toLocaleString('en-US');
  const fmtDate = d => {
    if (!d) return '-';
    const dt = new Date(d);
    return isNaN(dt) ? esc(d) : dt.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  };
  const hhmm = t => String(t || '').slice(0, 5);
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const $ = id => document.getElementById(id);
  const firstName = name => String(name || '').trim().split(/\s+/)[0] || '';
  const learningTypeOf = child => String(child.learningType || 'Full-Time');

  const state = { user: null, children: [], child: null, page: '' };
  const accessCache = new Map();

  // ---------------------------------------------------------------- shell
  function shellHtml(activeKey) {
    const nav = navHtml(activeKey);
    return `
<div class="mobile-header">
  <button class="hamburger-btn" onclick="toggleSidebar()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 6h16M4 12h16M4 18h16"/></svg></button>
  <div class="mobile-brand"><img src="../ckh-nobg.png" alt="CKH Crest"><span class="name">CKH Parent Portal</span></div>
  <div style="width:40px;"></div>
</div>
<div class="overlay" id="sidebarOverlay" onclick="toggleSidebar()"></div>
<div class="dash-shell">
  <aside class="dash-sidebar" id="sidebar">
    <div class="dash-brand">
      <div class="dash-brand-mark"><img src="../ckh-nobg.png" alt="CKH Crest"><span class="name">Parent Portal</span></div>
      <button class="sidebar-close-btn" onclick="toggleSidebar()" aria-label="Close menu"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg></button>
    </div>
    <div class="dash-nav-container">${nav}</div>
    <a href="${SUPPORT_WA}" target="_blank" rel="noopener" class="dash-nav-item" style="margin:10px 0 4px;border:1px solid var(--line-on-navy);">
      <svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 11.5a8.5 8.5 0 0 1-12.6 7.4L3 20.5l1.7-5.2A8.5 8.5 0 1 1 21 11.5Z"/></svg>
      Help (WhatsApp)
    </a>
    <div class="dash-bottom-section">
      <div class="dash-user-info">
        <div class="dash-user-avatar" id="userAvatar"></div>
        <div class="dash-user-details"><p class="dash-user-name" id="userName"></p><p class="dash-user-role">Parent</p></div>
      </div>
      <button class="dash-logout-btn" onclick="ParentPortal.logout(event)">Sign Out</button>
    </div>
  </aside>
  <main class="dash-main">
    <div class="dash-topbar">
      <div><h1 id="pageTitle"></h1><div class="who" id="pageSub"></div></div>
    </div>
    <div class="pp-childbar" id="childBar" style="display:none;"></div>
    <div id="pageContent"></div>
  </main>
</div>`;
  }

  window.toggleSidebar = function () {
    const sidebar = $('sidebar'), overlay = $('sidebarOverlay');
    if (sidebar) sidebar.classList.toggle('open');
    if (overlay) overlay.classList.toggle('open');
  };

  async function logout(e) {
    if (e) e.preventDefault();
    await sb.auth.signOut();
    sessionStorage.removeItem(CHILD_KEY);
    window.location.href = '../index.html';
  }

  function renderChildBar(page) {
    const bar = $('childBar');
    if (!state.children.length || page.allChildren) { bar.style.display = 'none'; return; }
    bar.style.display = 'flex';
    if (state.children.length === 1) {
      bar.innerHTML = `Showing: <strong>${esc(state.child.name)}</strong> <span class="pp-pill">${esc(state.child.grade || 'Student')}</span>`;
      return;
    }
    bar.innerHTML = `<label for="childSelect">Showing:</label><select id="childSelect">${state.children.map(c =>
      `<option value="${esc(c.id)}"${c.id === state.child.id ? ' selected' : ''}>${esc(c.name)}${c.grade ? ' - ' + esc(c.grade) : ''}</option>`).join('')}</select>`;
    $('childSelect').addEventListener('change', e => {
      state.child = state.children.find(c => c.id === e.target.value) || state.child;
      sessionStorage.setItem(CHILD_KEY, state.child.id);
      renderPage();
    });
  }

  function noChildHtml() {
    return `<div class="pp-card"><h2>No student linked yet</h2>
      <p class="pp-muted">We could not find a student linked to this parent account. If your child has just been admitted, please give the school a little time, or contact the school office and we will link them for you.</p>
      <div class="pp-actions"><a class="btn btn-gold btn-sm" href="${SUPPORT_WA}" target="_blank" rel="noopener">Contact the school on WhatsApp</a></div></div>`;
  }

  async function renderPage() {
    const page = PAGES[state.page];
    const el = $('pageContent');
    $('pageTitle').textContent = page.title;
    $('pageSub').textContent = typeof page.sub === 'function' ? page.sub(state) : page.sub;
    renderChildBar(page);
    if (!page.skipChildCheck && !state.child) { el.innerHTML = noChildHtml(); return; }
    el.innerHTML = '<p class="pp-muted">Loading...</p>';
    try {
      await page.render(el, state);
    } catch (err) {
      console.error('Parent portal page error:', err);
      el.innerHTML = '<div class="pp-card"><h2>Sorry, this page could not load</h2><p class="pp-muted">Please refresh. If it keeps happening, contact the school.</p></div>';
    }
  }

  // The unread badge on the Messages link is drawn by messaging.js. Only messages.html
  // includes that file itself, so every other parent page loads it here.
  function startUnreadBadge() {
    const start = () => { if (window.Messaging) Messaging.watchUnread('#sidebar a[href="messages.html"]'); };
    if (window.Messaging) { start(); return; }
    const s = document.createElement('script');
    s.src = '../js/messaging.js';
    s.onload = start;
    s.onerror = () => console.error('Could not load messaging.js for the unread badge.');
    document.head.appendChild(s);
  }

  async function boot(pageKey) {
    const user = await getCurrentUser();
    if (!user) { window.location.href = '../index.html'; return; }
    if (user.role !== 'parent') {
      window.location.href = user.role === 'teacher' ? '../teacher/dashboard.html'
        : user.role === 'admin' ? '../admin/dashboard.html' : '../student/dashboard.html';
      return;
    }
    const style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);
    $('app').innerHTML = shellHtml(pageKey);
    // The shell (topbar + mobile header) only exists now, so the shared
    // notification bell and mobile-header chrome start here.
    setTimeout(() => {
      if (typeof initPortalNotificationBell === 'function') initPortalNotificationBell(state.user || user);
      if (typeof initMobilePortalHeader === 'function') initMobilePortalHeader(state.user || user);
    }, 0);
    startUnreadBadge();

    const parts = String(user.name || 'Parent').trim().split(/\s+/);
    $('userAvatar').textContent = (parts[0][0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
    $('userName').textContent = user.name;
    showUserAvatar(user);

    state.user = user;
    state.page = pageKey;
    state.children = await loadChildren();
    const saved = sessionStorage.getItem(CHILD_KEY);
    state.child = state.children.find(c => c.id === saved) || state.children[0] || null;
    await renderPage();
  }

  function openChild(childId, href) {
    sessionStorage.setItem(CHILD_KEY, childId);
    window.location.href = href;
  }

  // ---------------------------------------------------------------- data
  async function loadChildren() {
    const { data: links, error } = await sb.from('parent_students').select('student_id, created_at').order('created_at');
    if (error || !links || !links.length) { if (error) console.error('loadChildren:', error.message); return []; }
    const ids = links.map(l => l.student_id);
    const { data: profiles } = await sb.from('profiles').select('*').in('id', ids);
    const byId = new Map((profiles || []).map(p => [p.id, rowToCamel(p)]));
    return ids.map(id => byId.get(id)).filter(Boolean);
  }

  async function getAccess(child) {
    if (!accessCache.has(child.id)) accessCache.set(child.id, await getMyAdmissionAccess(child));
    return accessCache.get(child.id);
  }

  async function getAttendance(child) {
    const { data, error } = await sb.rpc('parent_child_attendance', { p_student: child.id });
    if (error) { console.error('attendance:', error.message); return { error: error.message, rows: [] }; }
    return { rows: (data || []).map(r => ({ date: r.log_date, course: r.course, status: r.status })) };
  }

  function attendanceSummary(rows) {
    const present = rows.filter(r => r.status === 'present').length;
    const absent = rows.filter(r => r.status === 'absent').length;
    const total = present + absent;
    return { present, absent, total, pct: total ? Math.round(present / total * 100) : null };
  }

  async function getGrades(child) {
    const { data, error } = await sb.from('gradebook').select('*').eq('student_id', child.id);
    if (error) { console.error('grades:', error.message); return []; }
    return (data || []).map(rowToCamel);
  }

  function gradeSummary(rows) {
    const scored = rows.filter(r => r.score !== null && r.score !== undefined && r.score !== '');
    return { count: scored.length, average: scored.length ? Math.round(scored.reduce((s, r) => s + Number(r.score), 0) / scored.length * 10) / 10 : null };
  }

  // Courses the child can see: enrolled ones, plus - for tuition students who
  // are never enrolled - courses matching their curriculum and grade (the same
  // rule the student portal uses in student/assignments.html).
  async function getCourses(child) {
    const { data: enrollments } = await sb.from('course_enrollments').select('course_id').eq('student_id', child.id);
    const enrolledIds = new Set((enrollments || []).map(e => e.course_id));
    const { data } = await sb.from('courses').select('*');
    const isTuition = String(child.learningType || '').toLowerCase() === 'tuition';
    return (data || []).map(rowToCamel).filter(c => {
      if (enrolledIds.has(c.id)) return true;
      return isTuition
        && learningLabelsMatch(c.curriculum, child.curriculum)
        && (!String(c.grade || '').trim() || learningLabelsMatch(c.grade, child.grade));
    });
  }

  // Assignments for the visible courses. Rows with no course_id are matched by
  // course name, like the student portal does; archived ones are hidden.
  async function getAssignments(courses) {
    const ids = new Set(courses.map(c => c.id));
    const names = new Set(courses.map(c => c.name));
    const { data, error } = await sb.from('assignments').select('*').order('due_date', { ascending: true });
    if (error) { console.error('assignments:', error.message); return []; }
    return (data || []).map(rowToCamel)
      .filter(a => a.status !== 'archived' && (a.courseId ? ids.has(a.courseId) : names.has(a.course)))
      .sort((a, b) => String(a.dueDate || '9999').localeCompare(String(b.dueDate || '9999')));
  }

  // This child's submissions plus their uploaded files, so the grades page can
  // show submitted/awaiting-grading/graded per assignment.
  async function getSubmissions(child) {
    const { data, error } = await sb.from('submissions').select('*').eq('student_id', child.id);
    if (error) { console.error('submissions:', error.message); return []; }
    const subs = (data || []).map(rowToCamel);
    const { data: files } = await sb.from('submission_files').select('*').eq('student_id', child.id);
    const bySub = new Map();
    (files || []).forEach(f => {
      const k = String(f.submissionId || '');
      if (!k) return;
      if (!bySub.has(k)) bySub.set(k, []);
      bySub.get(k).push({ path: f.filePath, name: f.fileName || 'file' });
    });
    subs.forEach(s => {
      const list = bySub.get(String(s.id)) || [];
      if (s.attachmentPath && !list.some(f => f.path === s.attachmentPath)) {
        list.unshift({ path: s.attachmentPath, name: s.attachmentName || 'file' });
      }
      s.files = list;
    });
    return subs;
  }

  async function getTimetable(child, access, courses) {
    const sem = access.semester || getCurrentSchoolSemester();
    const nameOf = id => (courses.find(c => c.id === id) || {}).name;
    if (access.tuition) {
      const { data } = await sb.from('tuition_bookings').select('*').eq('student_id', child.id).eq('status', 'booked')
        .eq('academic_year_start', sem.academicYearStart).eq('semester', sem.semester);
      return (data || []).map(rowToCamel).map(b => ({ day: DAY_ORDER[b.dayOfWeek - 1], time: b.startTime, minutes: 60, course: nameOf(b.courseId) || 'Tuition lesson' }));
    }
    const ids = courses.map(c => c.id);
    if (!ids.length) return [];
    const { data } = await sb.from('timetable').select('*').in('course_id', ids)
      .eq('academic_year_start', sem.academicYearStart).eq('semester', sem.semester);
    return (data || []).map(rowToCamel).map(s => ({ day: s.day, time: s.startTime, minutes: s.durationMinutes, course: nameOf(s.courseId) || 'Class' }));
  }

  // Fee picture for one child, built from the same functions the student portal uses.
  async function feeSummary(child, access) {
    const app = access.latest;
    if (!app) return { state: 'no-application' };
    if (!access.approved) return { state: 'not-approved', application: app };
    const sem = access.semester;
    if (access.tuition) {
      const q = access.tuitionQuote || { hasFee: false };
      return { state: 'tuition', application: app, quote: q, left: access.lessonCreditsRemaining, demo: !!access.demoAvailable };
    }
    const quote = await getSemesterFeeQuote(app, sem.feeSemester, child.id);
    const paid = !!access.payment && access.payment.status === 'paid';
    return { state: 'full-time', application: app, quote, paid, due: paid ? 0 : (quote.hasFee ? quote.semesterAmount : null) };
  }

  function feePill(fee) {
    if (fee.state === 'no-application') return '<span class="pp-pill warn">No application on file</span>';
    if (fee.state === 'not-approved') return '<span class="pp-pill warn">Awaiting admission decision</span>';
    if (fee.state === 'tuition') {
      if (!fee.quote || !fee.quote.hasFee) return '<span class="pp-pill warn">Fee not set yet</span>';
      return fee.left > 0 ? `<span class="pp-pill ok">${fee.left} prepaid lesson${fee.left === 1 ? '' : 's'} left</span>` : (fee.demo ? '<span class="pp-pill ok">Free demo available</span>' : '<span class="pp-pill warn">Prepay next lessons</span>');
    }
    if (fee.due === null) return '<span class="pp-pill warn">Fee not set yet</span>';
    return fee.paid ? '<span class="pp-pill ok">Semester fee paid</span>' : `<span class="pp-pill warn">${kes(fee.due)} due</span>`;
  }

  function statCard(label, value, note) {
    return `<div class="pp-stat"><div class="k">${esc(label)}</div><div class="v">${value}</div>${note ? `<div class="n">${esc(note)}</div>` : ''}</div>`;
  }

  // ---------------------------------------------------------------- pages
  const PAGES = {};

  // ---- Overview (all children) ----
  PAGES.dashboard = {
    title: 'Overview',
    sub: s => `Welcome, ${firstName(s.user && s.user.name)}. Here is how your ${state.children.length > 1 ? 'children are' : 'child is'} doing.`,
    allChildren: true,
    async render(el, s) {
      const cards = await Promise.all(s.children.map(async child => {
        const [access, attendance, grades] = await Promise.all([getAccess(child), getAttendance(child), getGrades(child)]);
        const fee = await feeSummary(child, access);
        const att = attendanceSummary(attendance.rows);
        const gr = gradeSummary(grades);
        const unlocked = access.unlocked;
        const statusPill = !access.latest ? '<span class="pp-pill warn">No application</span>'
          : access.latest.status === 'approved'
            ? (unlocked ? '<span class="pp-pill ok">Active</span>' : '<span class="pp-pill warn">Awaiting payment confirmation</span>')
            : '<span class="pp-pill warn">Application under review</span>';
        return `<div class="pp-card">
          <div class="pp-row"><div><h2>${esc(child.name)}</h2>
            <div class="pp-muted">${[child.grade, child.curriculum, learningTypeOf(child)].filter(Boolean).map(esc).join(' &middot; ')}</div></div>${statusPill}</div>
          <div class="pp-grid">
            ${statCard('Attendance', att.pct === null ? '--' : att.pct + '%', att.total ? `${att.present} of ${att.total} lessons attended` : 'No attendance recorded yet')}
            ${statCard('Average score', gr.average === null ? '--' : gr.average, gr.count ? `across ${gr.count} subject${gr.count === 1 ? '' : 's'}` : 'No scores recorded yet')}
            ${statCard('Fees', feePill(fee), '')}
            ${access.tuition ? statCard('Prepaid lessons left', access.lessonCreditsRemaining, access.demoAvailable ? 'Plus a free 30-minute demo lesson' : 'Tuition lessons') : ''}
          </div></div>`;
      }));
      el.innerHTML = cards.join('');
    }
  };

  // ---- Attendance ----
  PAGES.attendance = {
    title: 'Attendance',
    sub: s => `${s.child ? s.child.name : ''} - every lesson the teacher has marked`,
    async render(el, s) {
      const { rows, error } = await getAttendance(s.child);
      if (error) { el.innerHTML = `<div class="pp-card"><h2>Attendance</h2><p class="pp-muted">Attendance could not be loaded right now. Please try again later.</p></div>`; return; }
      if (!rows.length) { el.innerHTML = `<div class="pp-card"><h2>Attendance</h2><p class="pp-muted">No attendance has been recorded for ${esc(s.child.name)} yet. It appears here after their teachers mark the register.</p></div>`; return; }
      const sum = attendanceSummary(rows);
      const byCourse = new Map();
      rows.forEach(r => {
        const c = byCourse.get(r.course) || { present: 0, absent: 0 };
        if (r.status === 'present') c.present++; else if (r.status === 'absent') c.absent++;
        byCourse.set(r.course, c);
      });
      const courseRows = Array.from(byCourse.entries()).sort((a, b) => a[0].localeCompare(b[0])).map(([course, c]) => {
        const total = c.present + c.absent;
        return `<tr><td>${esc(course)}</td><td>${c.present}</td><td>${c.absent}</td><td>${total ? Math.round(c.present / total * 100) + '%' : '--'}</td></tr>`;
      }).join('');
      const courses = Array.from(byCourse.keys()).sort();
      el.innerHTML = `<div class="pp-card"><h2>Overall attendance</h2>
          <div class="pp-grid">${statCard('Attendance rate', sum.pct + '%', `${sum.total} lessons recorded`)}${statCard('Present', sum.present, '')}${statCard('Absent', sum.absent, '')}</div>
          <div class="pp-bar"><span style="width:${sum.pct}%"></span></div></div>
        <div class="pp-card"><h2>By subject</h2><div class="pp-scroll"><table class="pp-table"><thead><tr><th>Subject</th><th>Present</th><th>Absent</th><th>Rate</th></tr></thead><tbody>${courseRows}</tbody></table></div></div>
        <div class="pp-card"><div class="pp-row"><h2>Lesson by lesson</h2>
          <select class="pp-select" id="attFilter"><option value="">All subjects</option>${courses.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('')}</select></div>
          <div class="pp-scroll"><table class="pp-table"><thead><tr><th>Date</th><th>Subject</th><th>Status</th></tr></thead><tbody id="attBody"></tbody></table></div></div>`;
      const draw = () => {
        const f = $('attFilter').value;
        $('attBody').innerHTML = rows.filter(r => !f || r.course === f).slice(0, 200).map(r =>
          `<tr><td>${fmtDate(r.date)}</td><td>${esc(r.course)}</td><td>${r.status === 'present' ? '<span class="pp-pill ok">Present</span>' : '<span class="pp-pill bad">Absent</span>'}</td></tr>`).join('');
      };
      $('attFilter').addEventListener('change', draw);
      draw();
    }
  };

  // ---- Grades & assignments ----
  // Two clearly separated sections: exam/test scores recorded by teachers in
  // the gradebook, and assignment work with each child's submission status.
  PAGES.grades = {
    title: 'Grades & Assignments',
    sub: s => `${s.child ? s.child.name : ''} - exam scores and assignment work`,
    async render(el, s) {
      const [grades, courses, submissions] = await Promise.all([getGrades(s.child), getCourses(s.child), getSubmissions(s.child)]);
      const assignments = await getAssignments(courses);
      const sum = gradeSummary(grades);

      // Match submissions to assignments by id, falling back to course|name.
      const subByKey = new Map();
      submissions.forEach(sub => {
        const key = sub.assignmentId ? String(sub.assignmentId) : `${sub.course}|${sub.assignment}`;
        subByKey.set(key, sub);
      });
      const subFor = a => subByKey.get(a.id ? String(a.id) : `${a.course}|${a.title}`) || null;

      const gradeRows = grades.slice().sort((a, b) => String(a.course).localeCompare(String(b.course))).map(g =>
        `<tr><td>${esc(g.course)}</td><td>${g.score === null || g.score === undefined ? '<span class="pp-muted">Not graded yet</span>' : '<strong>' + esc(g.score) + '</strong>'}</td></tr>`).join('');

      const courseName = id => (courses.find(c => c.id === id) || {}).name || '';
      const today = new Date().toISOString().slice(0, 10);
      const statusFor = a => {
        const sub = subFor(a);
        if (sub && sub.status === 'graded') {
          const fb = sub.feedback ? `<div class="pp-muted" style="margin-top:2px;">${esc(sub.feedback)}</div>` : '';
          return `<span class="pp-pill ok">Graded${sub.grade != null ? ': ' + esc(sub.grade) + '%' : ''}</span>${fb}`;
        }
        if (sub) {
          const bits = [sub.submittedAt ? `Submitted ${fmtDate(sub.submittedAt)}` : 'Submitted', (sub.files || []).length ? `${sub.files.length} file${sub.files.length === 1 ? '' : 's'}` : ''].filter(Boolean).join(' &middot; ');
          return `<span class="pp-pill warn">Awaiting grading</span><div class="pp-muted" style="margin-top:2px;">${esc(bits)}</div>`;
        }
        if (a.dueDate && a.dueDate < today) return '<span class="pp-pill bad">Not submitted - overdue</span>';
        return '<span class="pp-pill">Not submitted</span>';
      };
      const assignRows = assignments.map(a => `<tr>
        <td>${esc(a.title)}<div class="pp-muted" style="margin-top:2px;">${esc(courseName(a.courseId) || a.course)}${a.dueDate ? ` &middot; Due ${esc(fmtDate(a.dueDate) || a.dueDate)}` : ''}</div></td>
        <td>${statusFor(a)}</td></tr>`).join('');

      el.innerHTML = `<div class="pp-card"><h2>Exam &amp; test scores</h2>
          <p class="pp-sub" style="margin:0 0 12px;">Marks the teachers record for exams and class tests. These are separate from assignment work below.</p>
          ${grades.length ? `<div class="pp-grid">${statCard('Average score', sum.average === null ? '--' : sum.average, sum.count ? `${sum.count} subject${sum.count === 1 ? '' : 's'} scored` : '')}</div>
          <div class="pp-scroll"><table class="pp-table"><thead><tr><th>Subject</th><th>Score</th></tr></thead><tbody>${gradeRows}</tbody></table></div>`
          : `<p class="pp-muted">No exam or test scores have been recorded for ${esc(s.child.name)} yet.</p>`}</div>
        <div class="pp-card"><h2>Assignment work</h2>
          <p class="pp-sub" style="margin:0 0 12px;">Assignments set by the teachers, and whether ${esc(s.child.name)} has submitted them and what they were graded.</p>
          ${assignments.length ? `<div class="pp-scroll"><table class="pp-table"><thead><tr><th>Assignment</th><th>Status</th></tr></thead><tbody>${assignRows}</tbody></table></div>`
          : `<p class="pp-muted">No assignments have been set for ${esc(s.child.name)}'s subjects yet.</p>`}</div>`;
    }
  };

  // The school's fee schedule (CKH_Fee_Structure.pdf sits in the site root). Shown first on the
  // fees page, whatever state the child's application is in.
  function feeStructureCard() {
    return `<div class="pp-card"><div class="pp-row"><div><h2>Fee structure</h2>
      <p class="pp-sub" style="margin:0;">The school's current fees by curriculum and Key Stage, and how to pay.</p></div>
      <a class="btn btn-gold btn-sm" href="../CKH_Fee_Structure.pdf" download="CKH_Fee_Structure.pdf">Download PDF</a></div></div>`;
  }

  // ---- Fees & payments ----
  PAGES.fees = {
    title: 'Fees & Payments',
    sub: s => `${s.child ? s.child.name : ''} - what is paid and what is still due`,
    async render(el, s) {
      const child = s.child;
      const access = await getAccess(child);
      const fee = await feeSummary(child, access);
      const sem = access.semester;
      const semLabel = getSemesterLabel(sem.academicYearStart, sem.feeSemester);
      let html = feeStructureCard();

      if (fee.state === 'no-application' || fee.state === 'not-approved') {
        html += `<div class="pp-card"><h2>Fees</h2><p class="pp-muted">${fee.state === 'no-application'
          ? 'There is no admission application on file for this student yet.'
          : 'Fees are shown once the admission application has been approved. It is still under review.'}</p></div>`;
        el.innerHTML = html;
        return;
      }

      const programme = (fee.quote && fee.quote.programme && fee.quote.programme.name) || fee.application.programmeName || 'Programme';

      if (fee.state === 'full-time') {
        const q = fee.quote;
        html += `<div class="pp-card"><div class="pp-row"><div><h2>${esc(semLabel)}</h2><div class="pp-muted">${esc(programme)} &middot; Full-time</div></div>${feePill(fee)}</div>`;
        if (!q.hasFee) {
          html += `<p class="pp-muted" style="margin-top:12px;">The school has not set the fee for this programme yet. Please contact the school for the amount.</p>`;
        } else {
          html += `<div class="pp-grid">
            ${statCard('Annual fee', usd(q.annualFee), '')}
            ${statCard('This semester', usd(q.semesterAmount), q.registrationFee ? 'includes the one-time $78 registration fee' : '')}
            ${statCard('Status', fee.paid ? 'Paid' : 'Not yet paid', fee.paid ? 'Confirmed by the school' : 'Waiting for payment confirmation')}
            ${statCard('Balance this semester', usd(fee.due), 'M-Pesa and bank payments settle in KES at the day\'s rate')}</div>`;
        }
        html += `</div>`;
      } else {
        const q = fee.quote;
        // Which lesson type(s) the paid packs were bought as - older packs may
        // not record it, in which case the parent is asked to confirm.
        const packTypes = Array.from(new Set((access.tuitionPackages || []).map(p => p.sessionType).filter(Boolean)));
        const typeLabel = packTypes.length
          ? packTypes.map(t => TUITION_SESSION_TYPES[t] || t).join(' and ')
          : ((access.tuitionPackages || []).length ? 'Not recorded on older packs - please confirm with the school' : 'None purchased yet');
        html += `<div class="pp-card"><div class="pp-row"><div><h2>${esc(semLabel)}</h2><div class="pp-muted">${esc(programme)} &middot; Tuition</div></div>${feePill(fee)}</div>`;
        if (!q.hasFee) {
          html += `<p class="pp-muted" style="margin-top:12px;">${esc(q.message || 'The school has not finished setting the tuition rates yet. Please contact the school.')}</p>`;
        } else {
          html += `<div class="pp-grid">
            ${statCard('Lesson type purchased', esc(typeLabel), 'Small group or one-on-one, per paid pack')}
            ${['group', 'one_on_one'].filter(t => q.types[t]).map(t => statCard(TUITION_SESSION_TYPES[t] + ' - pack of 5', formatUsd(q.types[t].packUsd), `${formatUsd(q.types[t].sessionUsd)} a lesson, about ${kes(q.types[t].packKes)}`)).join('')}
            ${statCard('Paid so far', kes(q.amountPaid), `${q.packagesPurchased} lesson pack${q.packagesPurchased === 1 ? '' : 's'} this semester`)}
            ${statCard('Prepaid lessons left', access.lessonCreditsRemaining, (access.demoAvailable ? 'Plus a free 30-minute demo lesson. ' : '') + 'A lesson is used when the teacher marks attendance')}</div>`;
        }
        html += `</div>`;
      }

      // Payment history
      const { data: payRows } = await sb.from('semester_fee_payments').select('*').eq('student_id', child.id)
        .order('academic_year_start', { ascending: false }).order('semester');
      const packs = await getTuitionLessonPackages(child.id);
      const history = [];
      (payRows || []).map(rowToCamel).forEach(p => history.push({
        when: p.paidAt || p.updatedAt, label: getSemesterLabel(p.academicYearStart, p.semester) + ' fee',
        amount: p.amount, status: p.status === 'paid' ? 'Paid' : 'Pending'
      }));
      packs.forEach(p => history.push({
        when: p.paidAt,
        label: `Tuition pack${p.sessionType ? ' (' + (TUITION_SESSION_TYPES[p.sessionType] || p.sessionType) + ')' : ''} - ${getSemesterLabel(p.academicYearStart, p.semester)}`,
        amount: p.amount, status: 'Paid'
      }));
      history.sort((a, b) => String(b.when || '').localeCompare(String(a.when || '')));
      html += `<div class="pp-card"><h2>Payment history</h2>${history.length
        ? `<div class="pp-scroll"><table class="pp-table"><thead><tr><th>Date</th><th>For</th><th>Amount</th><th>Status</th></tr></thead><tbody>${history.map(h =>
            `<tr><td>${h.status === 'Paid' ? fmtDate(h.when) : '-'}</td><td>${esc(h.label)}</td><td>${kes(h.amount)}</td><td>${h.status === 'Paid' ? '<span class="pp-pill ok">Paid</span>' : '<span class="pp-pill warn">Pending</span>'}</td></tr>`).join('')}</tbody></table></div>`
        : '<p class="pp-muted">No payments have been confirmed yet.</p>'}</div>`;

      // How to pay (only when something is outstanding)
      const owing = fee.state === 'full-time' ? (!fee.paid && fee.due) : (!!fee.quote && fee.quote.hasFee && fee.left <= 0);
      if (owing) {
        const pay = await getPaymentSettings();
        const rows = [];
        if (pay.paybill) rows.push(['M-Pesa Paybill (business no.)', pay.paybill]);
        if (pay.accountNumber) rows.push(['Account number', pay.accountNumber]);
        if (pay.bankName) rows.push(['Bank', pay.bankName]);
        if (pay.accountName) rows.push(['Account name', pay.accountName]);
        const paypal = pay.paypalEmail || (typeof DEFAULT_PAYPAL_EMAIL !== 'undefined' ? DEFAULT_PAYPAL_EMAIL : '');
        const ref = fee.application.id;
        const wa = `Hello CKH, I have paid the school fees for ${child.name}. Application reference: ${ref}. I will share my payment confirmation here.`;
        html += `<div class="pp-card"><h2>How to pay</h2>
          <p class="pp-sub">Use the student's application reference <strong>${esc(ref)}</strong> when you pay, then send the confirmation to the school. The school marks the payment as received.</p>
          <div class="pp-grid">${rows.map(r => statCard(r[0], esc(r[1]), '')).join('')}${paypal ? statCard('PayPal email', `<span style="font-size:16px;word-break:break-all;">${esc(paypal)}</span>`, '') : ''}</div>
          ${pay.notes ? `<p class="pp-muted">${esc(pay.notes)}</p>` : ''}
          <div class="pp-actions"><a class="btn btn-gold btn-sm" href="https://wa.me/254791197950?text=${encodeURIComponent(wa)}" target="_blank" rel="noopener">Send payment confirmation on WhatsApp</a>
          <a class="btn btn-outline btn-sm" href="mailto:admissions@ckhinternationalschool.com?subject=${encodeURIComponent('Fee payment ' + ref)}">Email the school</a></div></div>`;
      }
      el.innerHTML = html;
    }
  };

  // ---- Lessons: timetable + recordings ----
  PAGES.lessons = {
    title: 'Lessons & Recordings',
    sub: s => `${s.child ? s.child.name : ''} - when lessons happen, and recordings to watch`,
    async render(el, s) {
      const child = s.child;
      const access = await getAccess(child);
      const courses = await getCourses(child);
      const slots = (await getTimetable(child, access, courses))
        .sort((a, b) => (DAY_ORDER.indexOf(a.day) - DAY_ORDER.indexOf(b.day)) || String(a.time).localeCompare(String(b.time)));
      const { data: recData } = await sb.from('lesson_recordings').select('*').order('lesson_date', { ascending: false }).limit(150);
      const recordings = (recData || []).map(rowToCamel);
      ppRecById = Object.fromEntries(recordings.map(r => [String(r.id), r]));
      const names = courses.map(c => norm(c.name)).filter(Boolean);
      const mine = recordings.filter(r => names.some(n => norm(r.subject).includes(n) || n.includes(norm(r.subject)) && norm(r.subject)));
      const subjects = Array.from(new Set(recordings.map(r => r.subject).filter(Boolean))).sort();

      el.innerHTML = `<div class="pp-card"><h2>Weekly timetable</h2><p class="pp-sub">${esc(getSemesterLabel(access.semester.academicYearStart, access.semester.semester))}</p>
          ${slots.length ? `<div class="pp-scroll"><table class="pp-table"><thead><tr><th>Day</th><th>Time</th><th>Subject</th></tr></thead><tbody>${slots.map(x =>
            `<tr><td>${esc(x.day)}</td><td>${esc(hhmm(x.time))}${x.minutes ? ' (' + esc(x.minutes) + ' min)' : ''}</td><td>${esc(x.course)}</td></tr>`).join('')}</tbody></table></div>`
          : `<p class="pp-muted">${access.tuition ? 'No tuition lessons are booked for this semester yet.' : 'No classes are scheduled for this semester yet.'}</p>`}</div>
        <div class="pp-card"><div class="pp-row"><div><h2>Lesson recordings</h2><p class="pp-sub" style="margin:0;">Every lesson is recorded so you can see how it was taught and revise together.</p></div>
          <select class="pp-select" id="recFilter"><option value="__mine">${esc(child.name)}'s subjects</option><option value="">All recordings</option>${subjects.map(x => `<option value="${esc(x)}">${esc(x)}</option>`).join('')}</select></div>
          <div id="recList" style="margin-top:12px;"></div></div>`;

      const draw = () => {
        const f = $('recFilter').value;
        const list = f === '__mine' ? (mine.length ? mine : recordings) : recordings.filter(r => !f || r.subject === f);
        $('recList').innerHTML = list.length ? `<div class="pp-scroll"><table class="pp-table"><thead><tr><th>Date</th><th>Lesson</th><th>Subject</th><th>Teacher</th><th></th></tr></thead><tbody>${list.slice(0, 100).map(r => {
          const safe = /^https:\/\/drive\.google\.com\//.test(String(r.driveUrl || ''));
          return `<tr><td>${fmtDate(r.lessonDate)}</td><td>${esc(r.title)}${r.notes ? `<div class="pp-muted">${esc(r.notes)}</div>` : ''}</td><td>${esc(r.subject || '-')}</td><td>${esc(r.teacherName || '-')}</td><td>${safe ? `<button type="button" class="btn btn-outline btn-sm" onclick="ParentPortal.openRecording('${esc(String(r.id))}')">Watch</button>` : ''}</td></tr>`;
        }).join('')}</tbody></table></div>` : '<p class="pp-muted">No recordings have been uploaded yet.</p>';
      };
      $('recFilter').addEventListener('change', draw);
      draw();
    }
  };

  // ---- Lesson recording player (in-page, with expand/theatre controls) ----
  function ensureWatchModal() {
    let modal = document.getElementById('ppWatchModal');
    if (modal) return modal;
    modal = document.createElement('div');
    modal.id = 'ppWatchModal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.style.cssText = 'position:fixed;inset:0;background:rgba(7,27,58,.6);z-index:5000;display:none;align-items:center;justify-content:center;padding:16px;';
    modal.innerHTML = `<div style="background:#fff;border-radius:16px;max-width:900px;width:100%;max-height:92vh;overflow-y:auto;padding:20px;position:relative;box-shadow:0 20px 60px rgba(0,0,0,.3);">
      <button type="button" id="ppWatchClose" aria-label="Close" style="position:absolute;top:10px;right:12px;background:none;border:none;font-size:22px;cursor:pointer;color:var(--ink-soft);z-index:2;">&#10005;</button>
      <h2 id="ppWatchTitle" style="font-family:'Fraunces',serif;color:var(--navy-900);margin:0 0 4px;font-size:19px;padding-right:34px;"></h2>
      <div id="ppWatchMeta" style="font-size:12.5px;color:var(--ink-soft);margin-bottom:12px;"></div>
      <iframe id="ppWatchFrame" style="display:none;width:100%;aspect-ratio:16/9;border:0;border-radius:12px;background:#000;" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe>
      <div id="ppWatchErr" style="display:none;text-align:center;padding:20px;color:#991b1b;">The video could not be loaded. <a id="ppWatchOpen" href="#" target="_blank" rel="noopener">Open it in Google Drive instead</a>.</div>
    </div>`;
    document.body.appendChild(modal);
    const close = () => { modal.style.display = 'none'; const f = document.getElementById('ppWatchFrame'); if (f) f.src = 'about:blank'; if (ppWatchApi) ppWatchApi.exitTheatre(); };
    document.getElementById('ppWatchClose').addEventListener('click', close);
    modal.addEventListener('click', e => { if (e.target === modal) close(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && modal.style.display !== 'none') close(); });
    if (window.RecordingPlayer) {
      ppWatchApi = RecordingPlayer.attach({
        backdrop: modal,
        box: modal.firstElementChild,
        player: document.getElementById('ppWatchFrame'),
        close
      });
    }
    return modal;
  }

  function openRecording(id) {
    const r = ppRecById[String(id)];
    if (!r) return;
    const modal = ensureWatchModal();
    document.getElementById('ppWatchTitle').textContent = r.title || 'Lesson recording';
    document.getElementById('ppWatchMeta').textContent = [r.subject, r.grade, r.lessonDate ? fmtDate(r.lessonDate) : '', r.teacherName ? 'Teacher: ' + r.teacherName : ''].filter(Boolean).join(' · ');
    const frame = document.getElementById('ppWatchFrame');
    const errBox = document.getElementById('ppWatchErr');
    frame.style.display = 'none';
    errBox.style.display = 'none';
    frame.src = 'about:blank';
    document.getElementById('ppWatchOpen').href = r.driveUrl || '#';
    const fileId = r.driveFileId || (String(r.driveUrl || '').match(/\/d\/([^/?#]+)/) || [])[1] || (String(r.driveUrl || '').match(/[?&]id=([^&]+)/) || [])[1];
    if (fileId) {
      frame.src = 'https://drive.google.com/file/d/' + encodeURIComponent(fileId) + '/preview';
      frame.style.display = 'block';
    } else {
      errBox.style.display = 'block';
    }
    modal.style.display = 'flex';
  }

  // ---- Messages (teachers of their children + the school office) ----
  PAGES.messages = {
    title: 'Messages',
    sub: "Message your child's teachers or the school office",
    allChildren: true,
    skipChildCheck: true,
    async render(el) {
      if (typeof Messaging === 'undefined') { el.innerHTML = '<div class="pp-card"><h2>Messages</h2><p class="pp-muted">Messaging could not load. Please refresh.</p></div>'; return; }
      el.innerHTML = '<div id="messagingRoot"></div>';
      await Messaging.mount($('messagingRoot'), { role: 'parent' });
    }
  };

  // ---- Account ----
  PAGES.account = {
    title: 'My Account',
    sub: 'Your details and password',
    allChildren: true,
    skipChildCheck: true,
    async render(el, s) {
      const u = s.user;
      el.innerHTML = `<div class="pp-card"><h2>Profile photo</h2><div id="avatarBox"></div></div>
        <div class="pp-card"><h2>Your details</h2>
          <div class="pp-field"><label for="accName">Full name</label><input id="accName" value="${esc(u.name)}"></div>
          <div class="pp-field"><label for="accPhone">Phone number</label><input id="accPhone" value="${esc(u.phone || '')}"></div>
          <div class="pp-field"><label>Email (used to sign in)</label><input value="${esc(u.email)}" disabled></div>
          <div class="pp-actions"><button class="btn btn-gold btn-sm" id="saveProfile">Save details</button></div><div id="profileMsg" class="pp-muted" style="margin-top:8px;"></div></div>
        <div class="pp-card"><h2>Change password</h2>
          <div class="pp-field"><label for="accPassCur">Current password</label><input id="accPassCur" type="password" autocomplete="current-password"></div>
          <div class="pp-field"><label for="accPass">New password</label><input id="accPass" type="password" minlength="8" autocomplete="new-password" placeholder="At least 8 characters"></div>
          <div class="pp-field"><label for="accPass2">Confirm new password</label><input id="accPass2" type="password" minlength="8" autocomplete="new-password"></div>
          <div class="pp-actions"><button class="btn btn-gold btn-sm" id="savePass">Update password</button></div>
          <div id="passError" class="error-message"></div>
          <div id="passSuccess" class="success-message" style="display:none;">Password updated.</div></div>
        <div class="pp-card"><h2>Linked students</h2>${s.children.length
          ? s.children.map(c => `<div class="list-row"><div><div class="t">${esc(c.name)}</div><div class="d">${[c.grade, c.curriculum, learningTypeOf(c)].filter(Boolean).map(esc).join(' &middot; ')}</div></div></div>`).join('')
          : '<p class="pp-muted">No student is linked to this account yet.</p>'}</div>`;

      renderAvatarUploader($('avatarBox'), u);
      $('saveProfile').addEventListener('click', async () => {
        const name = $('accName').value.trim();
        if (!name) { $('profileMsg').textContent = 'Please enter your name.'; return; }
        const res = await updateMyProfile({ name, phone: $('accPhone').value.trim() });
        $('profileMsg').textContent = res ? 'Saved.' : 'Could not save your details. Please try again.';
        if (res) { $('userName').textContent = name; state.user.name = name; }
      });
      if (typeof attachPasswordStrength === 'function') attachPasswordStrength('accPass');
      $('savePass').addEventListener('click', async () => {
        const current = $('accPassCur').value;
        const p1 = $('accPass').value, p2 = $('accPass2').value;
        const errEl = $('passError'), okEl = $('passSuccess'), btn = $('savePass');
        errEl.textContent = '';
        okEl.style.display = 'none';
        if (p1 !== p2) { errEl.textContent = 'New passwords do not match.'; return; }
        if (p1.length < 8) { errEl.textContent = 'New password must be at least 8 characters.'; return; }
        btn.disabled = true;
        btn.textContent = 'Updating...';
        // Re-authenticate with the current password first, same as the student
        // and teacher portals - Supabase Auth never stores it in plain text.
        const { error: reauthError } = await sb.auth.signInWithPassword({ email: u.email, password: current });
        if (reauthError) {
          btn.disabled = false;
          btn.textContent = 'Update password';
          errEl.textContent = 'Current password is incorrect.';
          return;
        }
        const { error } = await sb.auth.updateUser({ password: p1 });
        btn.disabled = false;
        btn.textContent = 'Update password';
        if (error) { errEl.textContent = error.message || 'Could not update your password.'; return; }
        okEl.style.display = 'block';
        $('accPassCur').value = ''; $('accPass').value = ''; $('accPass2').value = '';
      });
    }
  };

  window.ParentPortal = { boot, openChild, logout, openRecording };
})();
