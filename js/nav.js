/* CKH portal navigation - SINGLE SOURCE OF TRUTH for every sidebar menu.
 *
 * Each portal role has one menu definition below (href + label + icon).
 * renderPortalNav() fills .dash-nav-container on student/teacher/admin
 * pages and marks the current page active from location.pathname, so every
 * page shows the identical menu. The parent portal renders its menu via
 * parentNavHtml() inside js/parent-portal.js shellHtml().
 *
 * Role-specific visibility stays where it already lives: admin scope
 * hiding (applyAdminScopeChrome in db.js) and messaging/interview badges
 * all key off the rendered a[href] values, which are unchanged.
 *
 * Also loadable from node (module.exports) for test/check-nav.js.
 */
(function () {
  'use strict';

  const svg = inner => `<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">${inner}</svg>`;

  const ICON = {
    dashboard: '<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>',
    courses: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v16H6.5A2.5 2.5 0 0 0 4 21.5v-16Z"/><path d="M4 19V5.5"/>',
    timetable: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/>',
    live: '<rect x="2" y="6" width="14" height="12" rx="2"/><path d="M16 10l6-4v12l-6-4"/>',
    assignments: '<path d="M9 3h6l1 3h3v15H5V6h3l1-3Z"/><path d="M9 12h6M9 16h6"/>',
    assessments: '<path d="M4 4h16v16H4z"/><path d="M9 9h6v6H9z"/>',
    grades: '<path d="M4 19V9M11 19V4M18 19v-6"/>',
    attendance: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/>',
    communication: '<path d="M4 5h16v11H8l-4 4V5Z"/>',
    resources: '<path d="M4 4h11l5 5v11H4Z"/><path d="M15 4v5h5"/>',
    account: '<circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-4 5-6 8-6s6.5 2 8 6"/>',
    lessons: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 3H20v18H6.5A2.5 2.5 0 0 1 4 18.5v-13A2.5 2.5 0 0 1 6.5 3Z"/><path d="M9 8h7M9 12h7"/>',
    tracker: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m8 10 3 3 5-5"/>',
    gradebook: '<path d="M4 19V9M11 19V4M18 19v-6"/>',
    reports: '<path d="M4 21V10M10 21V3M16 21v-7M22 21H2"/>',
    vacancies: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M3 12h18"/>',
    teachers: '<circle cx="9" cy="8" r="3.2"/><path d="M2.5 20c1.2-4 4-6 6.5-6s5.3 2 6.5 6"/><circle cx="17.5" cy="9" r="2.4"/><path d="M15.8 13.2c2.6.3 4.6 2.3 5.5 5.3"/>',
    admissions: '<path d="M2 9l10-5 10 5-10 5-10-5Z"/><path d="M6 11v5c0 1.5 2.5 3 6 3s6-1.5 6-3v-5"/><path d="M22 9v6"/>',
    academics: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/>',
    recordings: '<rect x="2" y="6" width="14" height="12" rx="2"/><path d="M16 10l6-4v12l-6-4"/>',
    finance: '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="3"/><path d="M6 9h.01M18 15h.01"/>',
    password: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/><circle cx="12" cy="16" r="1.2" fill="currentColor"/>',
    messages: '<path d="M4 5h16v11H8l-4 4V5Z"/>',
    interviews: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/><circle cx="12" cy="15" r="2.2"/>',
    gallery: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>',
    recommended: '<path d="M12 2l2.4 6.9H21l-5.3 4.1 2 7L12 16l-5.7 4 2-7L3 8.9h6.6z"/>',
    answers: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="m9 15 2 2 4-4"/>',
    help: '<path d="M21 11.5a8.5 8.5 0 0 1-12.6 7.4L3 20.5l1.7-5.2A8.5 8.5 0 1 1 21 11.5Z"/>',
    fees: '<rect x="2" y="6" width="20" height="13" rx="2"/><path d="M2 10h20M6 15h4"/>',
    announcements: '<path d="M4 6h16v10H4zM8 20h8M12 16v4"/>'
  };

  const item = (href, label, icon) => ({ href, label, icon: svg(icon) });

  // href -> {label, icon}; order is the display order.
  const MENUS = {
    student: [
      item('dashboard.html', 'Dashboard', ICON.dashboard),
      item('courses.html', 'My Courses', ICON.courses),
      item('timetable.html', 'Timetable', ICON.timetable),
      item('live.html', 'Live Classes', ICON.live),
      item('assignments.html', 'Assignments', ICON.assignments),
      item('assessments.html', 'Assessments & Exams', ICON.assessments),
      item('grades.html', 'Grades & Reports', ICON.grades),
      item('attendance.html', 'Attendance', ICON.attendance),
      item('communication.html', 'Communication', ICON.communication),
      item('resources.html', 'Resources Library', ICON.resources),
      item('account.html', 'My Account', ICON.account)
    ],
    teacher: [
      item('dashboard.html', 'Dashboard', ICON.dashboard),
      item('courses.html', 'My Courses', ICON.courses),
      item('students.html', 'My Students', ICON.students || ICON.courses),
      item('timetable.html', 'Timetable', ICON.timetable),
      item('lessons.html', 'Lesson Planning', ICON.lessons),
      item('live.html', 'Live Classes', ICON.live),
      item('lessons-tracker.html', 'Lessons Tracker', ICON.tracker),
      item('assignments.html', 'Assignments', ICON.assignments),
      item('assessments.html', 'Assessments', ICON.assessments),
      item('attendance.html', 'Attendance', ICON.attendance),
      item('gradebook.html', 'Gradebook', ICON.gradebook),
      item('communication.html', 'Communication', ICON.communication),
      item('reports.html', 'Reports & Analytics', ICON.reports),
      item('vacancies.html', 'Job Vacancies', ICON.vacancies),
      item('account.html', 'My Account', ICON.account)
    ],
    admin: [
      item('dashboard.html', 'Dashboard', ICON.dashboard),
      item('teachers.html', 'Teacher Management', ICON.teachers),
      item('admissions.html', 'Admissions', ICON.admissions),
      item('students.html', 'Students', ICON.students || ICON.courses),
      item('academics.html', 'Academics', ICON.academics),
      item('courses.html', 'Courses & Vacancies', ICON.courses),
      item('recordings.html', 'Lesson Recordings', ICON.recordings),
      item('gallery.html', 'Gallery', ICON.gallery),
      item('finance.html', 'Finance', ICON.finance),
      item('reports.html', 'Reports & Analytics', ICON.reports),
      item('password-retrieval.html', 'Password Retrieval', ICON.password),
      item('communication.html', 'Messages', ICON.messages),
      item('interviews.html', 'Scheduled Interviews', ICON.interviews),
      // Written-interview review page sleeps with the feature flag
      // (js/feature-flags.js); pages that do not load it keep the old menu.
      ...(typeof WRITTEN_INTERVIEW_ENABLED === 'undefined' || WRITTEN_INTERVIEW_ENABLED
        ? [item('interview-answers.html', 'Interview Answers', ICON.answers)]
        : []),
      item('recommended.html', 'Recommended Applicants', ICON.recommended),
      item('account.html', 'My Account', ICON.account)
    ]
  };

  // WhatsApp help link shown under the nav on student/teacher sidebars.
  const HELP = {
    student: { href: 'https://wa.me/254791197950?text=Hello%20CKH%20support%2C%20I%20need%20help%20with%20the%20student%20portal.', label: 'Student Help (WhatsApp)' },
    teacher: { href: 'https://wa.me/254791197950?text=Hello%20CKH%20support%2C%20I%20need%20help%20with%20the%20teacher%20portal.', label: 'Help (WhatsApp)' }
  };

  // Parent portal menu (rendered by js/parent-portal.js shellHtml).
  const PARENT_NAV = [
    ['dashboard', 'dashboard.html', 'Overview', ICON.dashboard],
    ['attendance', 'attendance.html', 'Attendance', ICON.attendance],
    ['grades', 'grades.html', 'Grades & Assignments', ICON.grades],
    ['fees', 'fees.html', 'Fees & Payments', ICON.fees],
    ['lessons', 'lessons.html', 'Lessons & Recordings', ICON.live],
    ['messages', 'messages.html', 'Messages', ICON.messages],
    ['account', 'account.html', 'My Account', ICON.account]
  ];

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function pageFile() {
    return String((typeof location !== 'undefined' && location.pathname) || '').split('/').pop();
  }

  function roleFromPath() {
    const p = String((typeof location !== 'undefined' && location.pathname) || '');
    const m = p.match(/\/(student|teacher|admin|parent)\//);
    return m ? m[1] : '';
  }

  function navAnchor(it, active) {
    return `<a href="${esc(it.href)}" class="dash-nav-item${active ? ' active' : ''}">${it.icon}${esc(it.label)}</a>`;
  }

  // Renders the role's menu into every .dash-nav-container on the page and
  // makes sure the WhatsApp help link exists under it (student/teacher).
  function renderPortalNav(role) {
    const items = MENUS[role];
    if (!items) return 0;
    const containers = typeof document !== 'undefined'
      ? document.querySelectorAll('.dash-nav-container')
      : [];
    const current = pageFile();
    containers.forEach(c => {
      c.innerHTML = items.map(it => navAnchor(it, it.href === current)).join('\n');
    });
    if (HELP[role] && containers.length) {
      const sidebar = containers[0].closest('.dash-sidebar') || containers[0].parentElement;
      if (sidebar && !sidebar.querySelector('a[href^="https://wa.me/"]')) {
        const help = document.createElement('a');
        help.href = HELP[role].href;
        help.target = '_blank';
        help.rel = 'noopener';
        help.className = 'dash-nav-item';
        help.style.cssText = 'margin:10px 0 4px;border:1px solid var(--line-on-navy);';
        help.innerHTML = `${svg(ICON.help)}${esc(HELP[role].label)}`;
        containers[0].after(help);
      }
    }
    return containers.length;
  }

  // Parent portal: returns the nav <a> list for shellHtml(activeKey).
  function parentNavHtml(activeKey) {
    return PARENT_NAV.map(([key, href, label, icon]) =>
      `<a href="${esc(href)}" class="dash-nav-item${key === activeKey ? ' active' : ''}">${svg(icon)}${esc(label)}</a>`).join('');
  }

  const CKHNav = {
    MENUS, HELP, PARENT_NAV, ICON,
    items: role => MENUS[role] || [],
    render: renderPortalNav,
    parentNavHtml,
    roleFromPath
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CKHNav;
  if (typeof window !== 'undefined') {
    window.CKHNav = CKHNav;
    const boot = () => renderPortalNav(roleFromPath());
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
  }
})();
