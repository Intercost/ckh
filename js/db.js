// =====================================================================
// CKH School Portal - Supabase-backed data layer
// This replaces the old localStorage version. Function names match the
// original wherever possible so pages barely change - every one of them
// is now ASYNC, so every call site needs `await` (and its enclosing
// function needs to be `async`).
// =====================================================================

// Table names (kept as DB_KEYS so `DB_KEYS.COURSES` etc. still works)
const DB_KEYS = {
  COURSES: 'courses',
  ROSTER: 'roster',
  ANNOUNCEMENTS: 'announcements',
  ASSIGNMENTS: 'assignments',
  SUBMISSIONS: 'submissions',
  SUBMISSION_FILES: 'submission_files',
  GRADES: 'grades',
  GRADEBOOK: 'gradebook',
  LESSON_PLANS: 'lesson_plans',
  QUIZZES: 'quizzes',
  QUESTION_BANK: 'question_bank',
  ATTENDANCE_LOG: 'attendance_log',
  ATTENDANCE: 'attendance',
  PROGRAMMES: 'programmes',
  ADMISSIONS: 'admissions',
  CERT_COURSES: 'cert_courses',
  TEACHER_APPLICATIONS: 'teacher_applications'
};

// Tables whose primary key is a human-readable reference code (e.g.
// "ADM-4821") rather than a database-generated UUID.
const TEXT_ID_TABLES = new Set(['admissions', 'teacher_applications']);

// ---------------------------------------------------------------------
// camelCase <-> snake_case helpers, so pages can keep reading/writing
// dueDate / submittedAt / adminNote / programmeId etc. unchanged while
// Postgres columns stay snake_case.
// ---------------------------------------------------------------------
function camelToSnake(s) {
  return s.replace(/[A-Z]/g, m => '_' + m.toLowerCase());
}

async function getSemesterFeeQuote(application, semester, studentId) {
  const quote = await getDepositQuote(application);
  const firstSemesterAmount = quote.depositAmount;
  const baseSemesterAmount = quote.termFee != null ? Number(quote.termFee)
    : semester === 'fall' ? firstSemesterAmount : Math.max(0, quote.annualFee - firstSemesterAmount);
  let registrationFee = 0;
  if (studentId && String(application.learningType || '').toLowerCase() !== 'tuition') {
    const { data: priorRegistration } = await sb.from('semester_fee_payments').select('id')
      .eq('student_id', studentId).eq('status', 'paid').eq('includes_registration_fee', true).limit(1);
    if (!priorRegistration || priorRegistration.length === 0) registrationFee = 78; // USD (KES 10,000 at 129)
  }
  return { ...quote, registrationFee, semesterAmount: baseSemesterAmount + registrationFee };
}
// Shared HTML escaper. Several portal pages (teacher attendance, gradebook,
// assessments, lessons, communication) call escapeHtml() without defining it,
// which crashed their onload handlers as soon as there was data to render.
function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
// Returns the URL only if it is a safe http(s) link (or a same-site relative
// path); anything else - javascript:, data:, vbscript:, protocol-relative
// external links - becomes '#'. Use whenever a DB-stored URL is placed in href.
function safeUrl(value) {
  const s = String(value == null ? '' : value).trim();
  if (!s) return '';
  if (s.startsWith('/') && !s.startsWith('//')) return s;
  try {
    const u = new URL(s);
    return (u.protocol === 'https:' || u.protocol === 'http:') ? s : '';
  } catch (e) {
    return '';
  }
}

// Small toast for action feedback (bookings, cancellations, etc.). Pinned
// bottom-right on desktop and bottom-centre on phones (see .ckh-toast in
// styles.css), auto-dismisses after ~4s, announced via aria-live.
function showPortalToast(message, type) {
  if (!message) return;
  const el = document.createElement('div');
  el.className = `ckh-toast ckh-toast-${type === 'error' ? 'error' : 'success'}`;
  el.setAttribute('role', 'status');
  el.textContent = message;
  document.body.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 350);
  }, 4000);
}
function snakeToCamel(s) {
  return s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
}
function rowToCamel(row) {
  if (!row || typeof row !== 'object') return row;
  const out = {};
  for (const k in row) out[snakeToCamel(k)] = row[k];
  return out;
}

function getTeacherCourses(courses, teacher) {
  const assigned = (courses || []).filter(course => course.teacherId === teacher.id);
  if (assigned.length) return assigned;
  const subjects = Array.isArray(teacher.subjects) ? teacher.subjects : [];
  return (courses || []).filter(course => !course.teacherId && subjects.includes(course.name));
}

function getTeacherLegacyCourseNames(allCourses, teacherCourses, teacherId) {
  const otherTeacherNames = new Set((allCourses || [])
    .filter(course => course.teacherId && course.teacherId !== teacherId)
    .map(course => course.name));
  return new Set((teacherCourses || [])
    .filter(course => !otherTeacherNames.has(course.name))
    .map(course => course.name));
}

async function getCourseRoster(courseId) {
  if (!courseId) return { success: true, students: [] };
  const { data: enrollments, error: enrollmentError } = await sb.from('course_enrollments')
    .select('student_id')
    .eq('course_id', courseId);
  if (enrollmentError) {
    console.error('getCourseRoster enrollment error:', enrollmentError.message);
    return { success: false, message: enrollmentError.message, students: [] };
  }

  const studentIds = [...new Set((enrollments || []).map(enrollment => enrollment.student_id))];
  if (!studentIds.length) return { success: true, students: [] };

  const { data: profiles, error: profileError } = await sb.from('profiles')
    .select('id, name, grade, email, learning_type')
    .in('id', studentIds)
    .order('name');
  if (profileError) {
    console.error('getCourseRoster profiles error:', profileError.message);
    return { success: false, message: profileError.message, students: [] };
  }
  return { success: true, students: (profiles || []).map(rowToCamel) };
}
// The teacher's register for one class on one date: students enrolled in the class, plus
// tuition students who have booked that class on that weekday. Falls back to the plain
// roster if the database function is not installed yet (migration_27).
async function getAttendanceRoster(courseId, date) {
  if (!courseId) return { success: true, students: [] };
  const day = date || new Date().toISOString().slice(0, 10);
  const { data, error } = await sb.rpc('teacher_attendance_roster', { p_course: courseId, p_date: day });
  if (error) {
    console.error('getAttendanceRoster error:', error.message);
    return await getCourseRoster(courseId);
  }
  return { success: true, students: (data || []).map(rowToCamel).map(s => ({ id: s.studentId, name: s.name, learningType: s.learningType, demoAvailable: !!s.demoAvailable })) };
}

// The signed-in student's own attendance: [{ date, course, status }], newest first.
async function getMyAttendance() {
  const { data, error } = await sb.rpc('my_attendance');
  if (error) { console.error('getMyAttendance error:', error.message); return { success: false, message: error.message, rows: [] }; }
  return { success: true, rows: (data || []).map(r => ({ date: r.log_date, course: r.course, status: r.status })) };
}

function summariseAttendance(rows) {
  const present = rows.filter(r => r.status === 'present').length;
  const absent = rows.filter(r => r.status === 'absent').length;
  const total = present + absent;
  return { present, absent, total, pct: total ? Math.round(present / total * 100) : null };
}

function rowToSnake(obj) {
  const out = {};
  for (const k in obj) {
    if (obj[k] === undefined) continue;
    out[k === 'id' ? 'id' : camelToSnake(k)] = obj[k];
  }
  return out;
}

// =====================================================================
// Generic table helpers (replace the old getDB/setDB/addToList/
// updateInList/removeFromList localStorage helpers)
// =====================================================================

// Fetch every row of a table (RLS decides what you're actually allowed
// to see). `attendance` is a special case: it's a single overview row,
// so this returns that object directly instead of an array.
async function getDB(table) {
  const result = await getDBResult(table);
  if (!result.success) {
    console.error('getDB error:', table, result.message);
    return table === 'attendance' ? null : [];
  }
  const rows = result.data;
  return table === 'attendance' ? (rows[0] || null) : rows;
}

async function getDBResult(table) {
  const { data, error } = await sb.from(table).select('*');
  if (error) return { success: false, message: error.message, data: [] };
  return { success: true, data: (data || []).map(rowToCamel) };
}

// Insert a new row. Any client-side `id` is dropped for DB-generated-UUID
// tables (Postgres assigns the real id) but kept for reference-code
// tables like admissions/teacher_applications. Returns the inserted row
// (with its real id) or null on failure.
async function addToList(table, item) {
  const payload = rowToSnake(item);
  if (!TEXT_ID_TABLES.has(table)) delete payload.id;
  const { data, error } = await sb.from(table).insert(payload).select().single();
  if (error) {
    console.error('addToList error:', table, error.message);
    return null;
  }
  return rowToCamel(data);
}

// Same shape as the old localStorage helper: find the first row matching
// a JS predicate, then update it. (Fetches the table, applies the
// predicate client-side, then issues a targeted update by id - so every
// existing `updateInList(KEY, r => r.id === x, {...})` call site keeps
// working unchanged other than adding `await`.)
async function updateInList(table, matchFn, updates) {
  const rows = await getDB(table);
  const match = rows.find(matchFn);
  if (!match) return null;
  const { data, error } = await sb.from(table).update(rowToSnake(updates)).eq('id', match.id).select().single();
  if (error) {
    console.error('updateInList error:', table, error.message);
    return null;
  }
  return rowToCamel(data);
}

async function removeFromList(table, matchFn) {
  const rows = await getDB(table);
  const toRemove = rows.filter(matchFn);
  for (const r of toRemove) {
    const { error } = await sb.from(table).delete().eq('id', r.id);
    if (error) console.error('removeFromList error:', table, error.message);
  }
  return rows.filter(r => !toRemove.includes(r));
}

// =====================================================================
// Auth / current user
// =====================================================================

// Returns the logged-in user's profile (role, name, email, phone, grade,
// curriculum, subjects) or null if nobody is signed in.
async function getCurrentUser() {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) return null;
  const { data: profile, error } = await sb.from('profiles').select('*').eq('id', session.user.id).single();
  if (error || !profile) return null;
  const user = rowToCamel(profile);
  setTimeout(() => showUserAvatar(user), 0);
  if (document.querySelector('.dash-topbar')) {
    setTimeout(() => initPortalNotificationBell(user), 0);
  }
  if (user.role === 'teacher') setTimeout(() => initVacancyBadge(user), 0);
  if (user.role === 'admin') setTimeout(() => initAdminInterviewBadge(user), 0);
  setTimeout(() => initMobilePortalHeader(user), 80);
  return user;
}

// ---------------------------------------------------------------------
// Scoped admin accounts (migration_43_admin_scopes).
// profiles.admin_scope: 'full' (owner, default) | 'people' (Admissions &
// Staff) | 'operations' (Finance & Operations). Everything degrades to
// 'full' when the column does not exist yet, so the site keeps working
// before the migration is run.
// ---------------------------------------------------------------------
const ADMIN_SCOPE_LABELS = {
  full: 'Owner',
  people: 'Admissions & Staff admin',
  operations: 'Finance & Operations admin',
  ceo: 'Chief Executive',
  marketing: 'Marketing'
};

// pageKey -> scopes allowed to open it. THIS IS THE SINGLE PLACE to change
// when the director moves a section (e.g. Scheduled Interviews).
//   full       - the owner, sees everything
//   ceo        - dashboard, finance, reports, password retrieval, messages,
//                scheduled interviews, recommended applicants, account
//   people     - the admissions team: dashboard, teacher management,
//                admissions, academics, lesson recordings, scheduled
//                interviews, account
//   operations - finance & operations admin (keeps its original sections)
const ADMIN_SCOPE_PAGES = {
  'dashboard': ['full', 'people', 'operations', 'ceo', 'marketing'],
  'teachers': ['full', 'people', 'marketing'],
  'admissions': ['full', 'people'],
  'academics': ['full', 'people', 'operations', 'ceo', 'marketing'],
  'courses': ['full', 'people', 'marketing'],
  'students': ['full', 'people', 'operations', 'ceo'],
  'recordings': ['full', 'people'],
  'finance': ['full', 'operations', 'ceo'],
  'reports': ['full', 'operations', 'ceo'],
  'password-retrieval': ['full', 'operations', 'ceo'],
  'communication': ['full', 'people', 'operations', 'ceo', 'marketing'],
  'interviews': ['full', 'operations', 'ceo', 'people'],
  'interview-answers': ['full', 'people', 'ceo'],
  'recommended': ['full', 'ceo'],
  'gallery': ['full', 'marketing'],
  'account': ['full', 'people', 'operations', 'ceo', 'marketing']
};

function adminScopeOf(user) {
  if (!user || user.role !== 'admin') return null;
  const s = user.adminScope || user.admin_scope || 'full';
  return ADMIN_SCOPE_LABELS[s] ? s : 'full';
}

function adminScopeLabel(user) {
  const s = adminScopeOf(user);
  return s ? ADMIN_SCOPE_LABELS[s] : '';
}

// Hides sidebar links the scope cannot use and tags the account box with
// the scope label. Idempotent; safe to call on every admin page.
function applyAdminScopeChrome(user) {
  const scope = adminScopeOf(user);
  if (!scope || document.documentElement.dataset.ckhAdminScopeApplied) return;
  document.documentElement.dataset.ckhAdminScopeApplied = '1';
  document.querySelectorAll('a.dash-nav-item[href]').forEach(a => {
    const key = (a.getAttribute('href') || '').split('/').pop().replace(/\.html.*$/i, '');
    const allowed = ADMIN_SCOPE_PAGES[key];
    if (allowed && !allowed.includes(scope)) a.style.display = 'none';
  });
  const roleEl = document.querySelector('.dash-user-role');
  if (roleEl && !roleEl.dataset.ckhScopeLabel) {
    roleEl.dataset.ckhScopeLabel = '1';
    roleEl.textContent = (roleEl.textContent || 'Administrator').trim() + ' · ' + ADMIN_SCOPE_LABELS[scope];
  }
}

// Call right after requireAdmin() on every admin page. Returns false (and
// redirects to the dashboard with a notice) when the scope may not open
// the page - callers must stop loading data when it returns false.
function requireAdminScope(user, pageKey) {
  const scope = adminScopeOf(user);
  if (!scope) return true; // not an admin - requireAdmin() already handled it
  applyAdminScopeChrome(user);
  const allowed = ADMIN_SCOPE_PAGES[pageKey];
  if (allowed && allowed.includes(scope)) return true;
  showPortalToast('This section is managed by another admin.', 'error');
  setTimeout(() => { window.location.href = 'dashboard.html'; }, 1200);
  return false;
}

const TUITION_DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

function tuitionBookingWhen(booking) {
  const day = TUITION_DAY_NAMES[Number(booking.dayOfWeek) - 1] || '';
  const time = String(booking.startTime || '').slice(0, 5);
  return `${day} ${time}`.trim();
}

// Booking notifications are computed on the fly from tuition_bookings (there
// is no notifications table, and no email is sent for bookings - EmailJS is
// only wired to applications). RLS already limits each side to its own rows:
// teachers see bookings where teacher_id = them, students where student_id =
// them. Booked slots stay listed for the whole term until the bell is opened;
// cancellations only show for 14 days (updated_at is set on cancel, with
// created_at as fallback for rows cancelled before that column existed).
const BOOKING_NOTIFY_CANCEL_WINDOW_MS = 14 * 86400000;
const BOOKING_NOTIFY_MAX = 12;

function recentBookingCancellation(booking) {
  const at = new Date(booking.updatedAt || booking.createdAt || 0).getTime();
  return at >= Date.now() - BOOKING_NOTIFY_CANCEL_WINDOW_MS;
}

// Server-side notifications written by triggers (migration_46): assignment
// posts/due-date changes for students, submissions for teachers. Merged into
// the live-computed items; notif_id uses the stable dedupe_key so read/dismiss
// state survives. Returns [] when the table does not exist yet.
async function getStoredNotificationItems(user) {
  try {
    const { data, error } = await sb.from('notifications')
      .select('id,kind,title,detail,href,dedupe_key,created_at')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(30);
    if (error || !data) return [];
    return data.map(n => ({
      id: `ntf-${n.dedupe_key || n.id}`,
      title: n.title,
      detail: n.detail || '',
      href: safePortalHref(resolveStoredNotificationHref(n))
    }));
  } catch (_) {
    return [];
  }
}

// Notification hrefs are rendered into <a href> and used for
// window.location.href - a javascript:/data:/external URL stored in the
// notifications table would become a stored-XSS / open-redirect vector.
// Only same-site relative URLs are allowed through.
function safePortalHref(href) {
  const h = String(href || '').trim();
  if (!h || h === '#') return '#';
  if (/^(javascript|data|vbscript)\s*:/i.test(h)) return '#';
  if (/^\/\//.test(h)) return '#'; // protocol-relative -> external
  if (/^[a-z][a-z0-9+.-]*:/i.test(h)) {
    // Absolute URL: only allow this site's own origin.
    try {
      if (new URL(h, window.location.href).origin === window.location.origin) return h;
    } catch (_) { /* fall through */ }
    return '#';
  }
  return h; // relative path or #anchor - safe
}

// Stored notifications were saved with a plain page link (e.g. assignments.html).
// Work out the exact spot to open from the kind + dedupe key, so tapping one
// scrolls to that assignment / the submissions list. Old and new rows both work.
function resolveStoredNotificationHref(n) {
  const href = n.href || '';
  const key = String(n.dedupe_key || '');
  const plainAssignments = /^assignments\.html$/i.test(href);
  if (n.kind === 'submission' && plainAssignments) return 'assignments.html#submissions-review';
  if (n.kind === 'assignment' && plainAssignments) {
    const id = key.replace(/^assignment-/, '');
    if (id && id !== key) return `assignments.html#asg-${id}`;
  }
  if (n.kind === 'assignment_due' && plainAssignments) {
    const m = key.match(/^assignment-due-(.+)-(?:\d{4}-\d{2}-\d{2}|none)$/);
    if (m) return `assignments.html#asg-${m[1]}`;
  }
  if (n.kind === 'submission_graded' && plainAssignments) {
    const m = key.match(/^submission-graded-([0-9a-f-]{36})-/i);
    if (m) return `assignments.html#sub-${m[1]}`;
  }
  return href;
}

async function getPortalNotificationItems(user) {
  const items = [];
  const add = (id, title, detail, href) => items.push({ id: String(id), title, detail, href: safePortalHref(href) });
  items.push(...await getStoredNotificationItems(user));
  if (user.role === 'admin') {
    const [admissions, jobs] = await Promise.all([getDB(DB_KEYS.ADMISSIONS), getDB(DB_KEYS.TEACHER_APPLICATIONS)]);
    const pendingAdmissions = admissions.filter(item => item.status === 'pending').length;
    const pendingJobs = jobs.filter(item => !item.waitlistedAt && (item.status === 'pending' || item.status === 'more_info')).length;
    if (pendingAdmissions) add(`admissions-pending-${pendingAdmissions}`, `${pendingAdmissions} admission application${pendingAdmissions === 1 ? '' : 's'} need review`, 'Review student applications.', 'admissions.html#pending-review');
    if (pendingJobs) add(`teacher-apps-pending-${pendingJobs}`, `${pendingJobs} teacher application${pendingJobs === 1 ? '' : 's'} need review`, 'Review applicants and their selected subjects.', 'teachers.html?filter=pending');
    const [students, courses, enrollments] = await Promise.all([getAllStudents(), getDB(DB_KEYS.COURSES), getDB('course_enrollments')]);
    const courseById = new Map(courses.map(course => [course.id, course]));
    const assigned = new Set(enrollments.filter(enrollment => { const course = courseById.get(enrollment.courseId); return course && course.teacherId; }).map(enrollment => enrollment.studentId));
    const approvedIds = new Set(admissions.filter(app => app.status === 'approved' && app.studentId && String(app.learningType || '').toLowerCase() === 'full-time').map(app => app.studentId));
    const missing = students.filter(student => approvedIds.has(student.id) && !assigned.has(student.id)).length;
    if (missing) add(`students-no-teacher-${missing}`, `${missing} approved student${missing === 1 ? '' : 's'} have no teacher-linked class`, 'Open Teacher Management → Classes & enrolments and assign their classes.', 'teachers.html#classesSectionHead');
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date(); todayEnd.setHours(23, 59, 59, 999);
    const interviewsToday = jobs.filter(item => item.status === 'interview' && item.interviewAt && new Date(item.interviewAt) >= todayStart && new Date(item.interviewAt) <= todayEnd).length;
    if (interviewsToday) add(`interviews-today-${interviewsToday}`, `${interviewsToday} interview${interviewsToday === 1 ? '' : 's'} today`, 'Open Scheduled Interviews.', 'interviews.html#iv-today');
    // Recommended applicants waiting on the CEO (migration_48).
    try {
      const { count: recPending, error: recErr } = await sb.from('teacher_application_recommendations')
        .select('id', { count: 'exact', head: true }).eq('ceo_status', 'pending');
      if (!recErr && recPending) {
        add(`ceo-recommended-pending-${recPending}`, `${recPending} recommended applicant${recPending === 1 ? '' : 's'} awaiting your review`, 'Open Recommended Applicants.', 'recommended.html?status=pending');
      }
    } catch (_) { /* migration_48 not run yet */ }
    // Applicants who uploaded documents answering a "more info" request and
    // have not been opened since (isTeacherApplicationReplied is shared with
    // the dashboard count and the teachers.html filter).
    const repliedApps = jobs.filter(isTeacherApplicationReplied);
    if (repliedApps.length) add(`teacher-info-replies-${repliedApps.length}`, `${repliedApps.length} applicant${repliedApps.length === 1 ? '' : 's'} replied with documents`, 'Review the new documents in Teacher Management.', 'teachers.html?filter=replied');
  } else if (user.role === 'teacher') {
    const [courses, submissions] = await Promise.all([getDB(DB_KEYS.COURSES), getDB(DB_KEYS.SUBMISSIONS)]);
    const names = new Set(getTeacherCourses(courses, user).map(course => course.name));
    const pending = submissions.filter(item => names.has(item.course) && item.status === 'pending').length;
    if (pending) add(`submissions-pending-${pending}`, `${pending} student submission${pending === 1 ? '' : 's'} need review`, 'Review and give feedback.', 'assignments.html#submissions-review');
    try {
      const { data: vacancyCountData, error: vacancyCountError } = await sb.rpc('my_vacancy_count');
      if (!vacancyCountError) {
        const vacancyCount = Number(vacancyCountData) || 0;
        if (vacancyCount) add(`vacancies-open-${vacancyCount}`, `${vacancyCount} open teaching vacanc${vacancyCount === 1 ? 'y' : 'ies'}`, 'Review and apply for open vacancies.', 'vacancies.html#open-vacancies');
      }
    } catch (_) { /* migration_32 not run yet */ }
    try {
      const apps = await getTeacherApplications();
      const mine = apps.filter(a => a.status === 'more_info'
        && String(a.email || '').toLowerCase() === String(user.email || '').toLowerCase());
      mine.forEach(a => add(`teacher-info-needed-${a.id}`, `${a.id}: the school needs more information`, a.adminNote || 'Open Job Vacancies to see what is needed and reply.', 'vacancies.html#moreInfoTitle'));
    } catch (_) { /* teacher_applications unavailable */ }
    // Tuition bookings on this teacher's slots.
    try {
      const term = getCurrentSchoolSemester();
      const termBookings = (await getDB('tuition_bookings')).filter(b =>
        Number(b.academicYearStart) === term.academicYearStart && b.semester === term.semester);
      const relevant = termBookings.filter(b =>
        b.status === 'booked' || (b.status === 'cancelled' && recentBookingCancellation(b))
      ).slice(0, BOOKING_NOTIFY_MAX);
      if (relevant.length) {
        const studentIds = [...new Set(relevant.map(b => b.studentId).filter(Boolean))];
        const { data: studentRows } = await sb.from('profiles').select('id,name').in('id', studentIds);
        const studentName = id => { const s = (studentRows || []).find(x => x.id === id); return s ? s.name : 'A student'; };
        const courseName = id => { const c = courses.find(x => x.id === id); return c ? c.name : 'tuition lesson'; };
        relevant.forEach(b => {
          const when = tuitionBookingWhen(b);
          const course = courseName(b.courseId);
          // id = booking + status + last-change time, so a rebook or a second
          // cancellation is a NEW notification while dismissed ones stay hidden.
          const stamp = Date.parse(b.updatedAt || b.createdAt || '') || 0;
          if (b.status === 'booked') {
            add(`booking-${b.id}-booked-${stamp}`, `New tuition booking: ${studentName(b.studentId)}, ${when}${b.isDemo ? ' (free demo)' : ''}`, course, 'timetable.html#scheduled-lessons');
          } else {
            add(`booking-${b.id}-cancelled-${stamp}`, `Booking cancelled: ${studentName(b.studentId)}, ${when}`, course, 'timetable.html#scheduled-lessons');
          }
        });
      }
    } catch (_) { /* tuition_bookings unavailable */ }
  } else if (user.role === 'student') {
    const access = await getMyAdmissionAccess(user);
    if (access.approved && !access.unlocked) {
      add(`payment-needed-${access.semester.academicYearStart}-${access.semester.semester}`, access.tuition ? 'Five prepaid lessons are needed to continue' : `${access.semester.label} payment needs school confirmation`, 'View your payment instructions.', 'dashboard.html');
    } else if (access.tuition && access.lessonCreditsRemaining > 0) {
      add(`tuition-credit-${access.lessonCreditsRemaining}`, `${access.lessonCreditsRemaining} prepaid lesson${access.lessonCreditsRemaining === 1 ? '' : 's'} remain`, 'Book a tuition lesson from your timetable.', 'timetable.html#bookingSection');
    }
    // The student's own tuition bookings (confirmations + recent cancellations).
    try {
      const term = access.semester;
      const bookingRows = (await getDB('tuition_bookings')).filter(b =>
        b.studentId === user.id
        && Number(b.academicYearStart) === term.academicYearStart
        && b.semester === term.semester);
      const relevant = bookingRows.filter(b =>
        b.status === 'booked' || (b.status === 'cancelled' && recentBookingCancellation(b))
      ).slice(0, BOOKING_NOTIFY_MAX);
      if (relevant.length) {
        const courseRows = await getDB(DB_KEYS.COURSES);
        const courseName = id => { const c = courseRows.find(x => x.id === id); return c ? c.name : 'tuition lesson'; };
        relevant.forEach(b => {
          const when = tuitionBookingWhen(b);
          const course = courseName(b.courseId);
          const stamp = Date.parse(b.updatedAt || b.createdAt || '') || 0;
          if (b.status === 'booked') {
            add(`my-booking-${b.id}-booked-${stamp}`, `Booking confirmed: ${when}${b.isDemo ? ' (free demo)' : ''}`, course, 'timetable.html#bookingsSection');
          } else {
            add(`my-booking-${b.id}-cancelled-${stamp}`, `Booking cancelled: ${when}`, course, 'timetable.html#bookingsSection');
          }
        });
      }
    } catch (_) { /* tuition_bookings unavailable */ }
    const announcements = await getDB(DB_KEYS.ANNOUNCEMENTS);
    const recent = announcements.filter(item => { const date = new Date(item.date || item.createdAt || 0).getTime(); return date && Date.now() - date < 7 * 86400000; });
    if (recent.length) add('announcements-recent', `${recent.length} recent school announcement${recent.length === 1 ? '' : 's'}`, 'Open your communication page.', 'communication.html');
  } else if (user.role === 'parent') {
    // Parents get the same fee/lesson reminders as their children, phrased
    // per child and deep-linked into the parent portal pages.
    try {
      const { data: links } = await sb.from('parent_students').select('student_id');
      const ids = (links || []).map(l => l.student_id);
      if (ids.length) {
        const { data: kids } = await sb.from('profiles').select('*').in('id', ids);
        for (const kid of (kids || []).map(rowToCamel)) {
          const access = await getMyAdmissionAccess(kid);
          const who = String(kid.name || 'Your child').trim().split(/\s+/)[0] || 'Your child';
          if (access.approved && !access.unlocked) {
            add(`parent-fees-${kid.id}-${access.semester.academicYearStart}-${access.semester.semester}`,
              `${who}: ${access.tuition ? 'prepaid lessons are needed to continue' : access.semester.label + ' payment needs school confirmation'}`,
              'View fees and payment instructions.', 'fees.html');
          } else if (access.tuition && access.lessonCreditsRemaining > 0) {
            add(`parent-lessons-${kid.id}-${access.lessonCreditsRemaining}`,
              `${who}: ${access.lessonCreditsRemaining} prepaid lesson${access.lessonCreditsRemaining === 1 ? '' : 's'} left`,
              'View lessons and recordings.', 'lessons.html');
          }
        }
      }
    } catch (_) { /* parent tables not migrated yet */ }
  }
  if (user.role === 'admin') {
    // Scoped admins only see notifications for sections they manage:
    // people -> admissions/teachers/academics items, operations -> interviews.
    const scope = adminScopeOf(user);
    if (scope === 'marketing') {
      // Marketing officer: message notifications and gallery-relevant items
      // only - no finance, approvals, interviews or recommendations.
      return items.filter(item => /communication\.html|gallery\.html/i.test(item.href || ''));
    }
    if (scope === 'ceo') {
      // CEO sees his own items: stored notifications (new recommendations,
      // decisions), the pending-review count, and interviews-today since he
      // now owns the Scheduled Interviews section.
      return items.filter(item => item.id.startsWith('ntf-') || item.id.startsWith('ceo-recommended') || item.id.startsWith('interviews-today'));
    }
    if (scope === 'people') {
      // Admissions sees everything except the CEO queue - including
      // interviews-today now that they share the Scheduled Interviews page.
      return items.filter(item => !item.id.startsWith('ceo-recommended'));
    }
    if (scope === 'operations') {
      return items.filter(item => item.id.startsWith('interviews-today') || item.id.startsWith('ntf-'));
    }
  }
  return items;
}

// ---------------------------------------------------------------------
// Notification read/dismiss state (migration_42_notification_state).
// Each generated item has a stable id; per user, an item is unread (no
// row), 'read' or 'dismissed' (hidden). State is stored in the
// notification_state table so it follows the user across devices;
// localStorage is a per-device cache and the fallback when the table is
// missing or unreachable - the bell must never break because of it.
// ---------------------------------------------------------------------
const PORTAL_NOTIF_STATE_CACHE_PREFIX = 'ckh-portal-notif-state:';
const PORTAL_NOTIF_STATE_MAX_AGE_MS = 60 * 86400000;

function notifStateCacheKey(userId) { return PORTAL_NOTIF_STATE_CACHE_PREFIX + userId; }
function readNotifStateCache(userId) {
  try { return JSON.parse(localStorage.getItem(notifStateCacheKey(userId)) || '{}') || {}; }
  catch (_) { return {}; }
}
function writeNotifStateCache(userId, map) {
  try { localStorage.setItem(notifStateCacheKey(userId), JSON.stringify(map)); } catch (_) {}
}

// Returns { [notifId]: { s: 'read'|'dismissed', t: epochMs } }.
async function loadPortalNotificationState(user) {
  try {
    const { data, error } = await sb.from('notification_state')
      .select('notif_id,state,updated_at').eq('user_id', user.id);
    if (error) throw error;
    const map = {};
    (data || []).forEach(row => {
      map[row.notif_id] = { s: row.state, t: new Date(row.updated_at || 0).getTime() || Date.now() };
    });
    writeNotifStateCache(user.id, map);
    return map;
  } catch (_) {
    return readNotifStateCache(user.id);
  }
}

async function setPortalNotificationState(user, notifId, state) {
  const map = readNotifStateCache(user.id);
  map[String(notifId)] = { s: state, t: Date.now() };
  writeNotifStateCache(user.id, map);
  try {
    const { error } = await sb.from('notification_state').upsert(
      { user_id: user.id, notif_id: String(notifId), state, updated_at: new Date().toISOString() },
      { onConflict: 'user_id,notif_id' }
    );
    if (error) throw error;
  } catch (_) { /* table not migrated yet - the localStorage cache already holds it */ }
}

// Drops state rows whose notification no longer exists and which are older
// than 60 days. Runs in the background; failures are ignored.
function prunePortalNotificationState(user, state, items) {
  const live = new Set(items.map(item => item.id));
  const cutoff = Date.now() - PORTAL_NOTIF_STATE_MAX_AGE_MS;
  const stale = Object.keys(state).filter(id => !live.has(id) && (state[id].t || 0) < cutoff);
  if (!stale.length) return;
  stale.forEach(id => { delete state[id]; });
  writeNotifStateCache(user.id, state);
  (async () => {
    try {
      const { error } = await sb.from('notification_state').delete().eq('user_id', user.id).in('notif_id', stale);
      if (error) throw error;
    } catch (_) { /* best effort */ }
  })();
}

async function initPortalNotificationBell(user) {
  const topbar = document.querySelector('.dash-topbar');
  if (!topbar || !user || topbar.querySelector('.portal-notification-wrap')) return;
  const wrap = document.createElement('div');
  wrap.className = 'portal-notification-wrap';
  // Back-to-home arrow: every portal page is one level deep, so ../index.html
  // is the public homepage. Plain link - does NOT sign the user out.
  const home = document.createElement('a');
  home.className = 'portal-notification-bell portal-home-link';
  home.href = '../index.html?home=1';
  home.setAttribute('aria-label', 'Back to the CKH homepage');
  home.title = 'Back to homepage';
  home.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 11.5 12 4l9 7.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 10.5V20h12v-9.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  wrap.appendChild(home);
  const button = document.createElement('button');
  button.type = 'button'; button.className = 'portal-notification-bell';
  button.setAttribute('aria-label', 'Notifications');
  button.setAttribute('aria-expanded', 'false');
  button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/></svg><span class="portal-notification-count" hidden></span>';
  const panel = document.createElement('div'); panel.className = 'portal-notification-panel'; panel.hidden = true;
  panel.innerHTML = '<div class="portal-notification-heading"><span>Notifications</span><span class="portal-notification-actions"><button type="button" class="portal-notif-action" data-notif-action="read">Mark all as read</button><button type="button" class="portal-notif-action" data-notif-action="clear">Clear all</button></span></div><div class="portal-notification-items"></div>';
  wrap.append(button, panel);
  const exitLink = topbar.querySelector('.exit-link');
  if (exitLink) exitLink.before(wrap); else topbar.append(wrap);
  const badge = button.querySelector('.portal-notification-count');
  const list = panel.querySelector('.portal-notification-items');
  let bellItems = [];
  let bellState = {};

  const render = async () => {
    const items = await getPortalNotificationItems(user);
    bellItems = items;
    bellState = await loadPortalNotificationState(user);
    prunePortalNotificationState(user, bellState, items);
    const visible = items.filter(item => (bellState[item.id] || {}).s !== 'dismissed');
    const unread = visible.filter(item => (bellState[item.id] || {}).s !== 'read').length;
    badge.hidden = unread === 0;
    badge.textContent = unread > 9 ? '9+' : String(unread);
    list.innerHTML = '';
    if (!visible.length) {
      const empty = document.createElement('div');
      empty.className = 'portal-notification-empty'; empty.textContent = 'You are all caught up.';
      list.appendChild(empty);
      return;
    }
    visible.forEach(item => {
      const isUnread = (bellState[item.id] || {}).s !== 'read';
      const row = document.createElement('div');
      row.className = 'portal-notification-row';
      const link = document.createElement('a');
      link.className = 'portal-notification-item' + (isUnread ? ' is-unread' : '');
      link.href = item.href;
      const title = document.createElement('strong'); title.textContent = item.title;
      const detail = document.createElement('span'); detail.textContent = item.detail;
      link.append(title, detail);
      if (isUnread) {
        const dot = document.createElement('span');
        dot.className = 'portal-notification-dot'; dot.setAttribute('aria-hidden', 'true');
        link.appendChild(dot);
      }
      link.addEventListener('click', event => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        // Navigate first, mark-as-read in the background - awaiting the
        // upsert before navigating could leave the click looking dead when
        // the request stalls.
        window.location.href = item.href;
        setPortalNotificationState(user, item.id, 'read').catch(() => {});
      });
      const dismiss = document.createElement('button');
      dismiss.type = 'button';
      dismiss.className = 'portal-notification-dismiss';
      dismiss.setAttribute('aria-label', 'Dismiss notification');
      dismiss.textContent = '×';
      dismiss.addEventListener('click', async event => {
        event.preventDefault(); event.stopPropagation();
        await setPortalNotificationState(user, item.id, 'dismissed');
        render();
      });
      row.append(link, dismiss);
      list.appendChild(row);
    });
  };

  panel.querySelector('[data-notif-action="read"]').addEventListener('click', async () => {
    const targets = bellItems.filter(item => {
      const s = (bellState[item.id] || {}).s;
      return s !== 'dismissed' && s !== 'read';
    });
    await Promise.all(targets.map(item => setPortalNotificationState(user, item.id, 'read')));
    render();
  });
  panel.querySelector('[data-notif-action="clear"]').addEventListener('click', async () => {
    await Promise.all(bellItems.map(item => setPortalNotificationState(user, item.id, 'dismissed')));
    render();
  });

  button.addEventListener('click', async () => {
    const open = panel.hidden; panel.hidden = !open; button.setAttribute('aria-expanded', String(open));
    if (open) {
      // On phones the panel is position:fixed - pin its top just under the
      // topbar however tall the wrapped header currently is.
      if (window.innerWidth <= 980) {
        const bar = document.querySelector('.mobile-header') || document.querySelector('.dash-topbar');
        const bottom = bar ? bar.getBoundingClientRect().bottom : 64;
        panel.style.top = Math.max(8, bottom + 8) + 'px';
      } else {
        panel.style.top = '';
      }
      await render();
    }
  });
  document.addEventListener('click', event => { if (!wrap.contains(event.target)) { panel.hidden = true; button.setAttribute('aria-expanded', 'false'); } });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !panel.hidden) { panel.hidden = true; button.setAttribute('aria-expanded', 'false'); } });
  await render();
  setInterval(() => render(), 60000);
  syncMobileChrome();
}

// ---------------------------------------------------------------------
// Teacher "Job vacancies" badge - a round briefcase button next to the
// notification bell on teacher portal pages, with a red count of open
// vacancies the teacher could still apply for (my_vacancy_count()).
// ---------------------------------------------------------------------
let vacancyBadgeTimer = null;

async function refreshVacancyBadge() {
  const btn = document.querySelector('.portal-vacancy-link');
  if (!btn) return;
  const badge = btn.querySelector('.portal-notification-count');
  try {
    const { data, error } = await sb.rpc('my_vacancy_count');
    if (error) throw error;
    const count = Number(data) || 0;
    badge.hidden = count === 0;
    badge.textContent = count > 99 ? '99+' : String(count);
    btn.title = count ? `${count} open teaching vacanc${count === 1 ? 'y' : 'ies'}` : 'Job vacancies';
  } catch (_) { /* migration_32 not run yet - keep the button, hide the count */ }
}

function initVacancyBadge(user) {
  if (!user || user.role !== 'teacher') return;
  const topbar = document.querySelector('.dash-topbar');
  if (!topbar || topbar.querySelector('.portal-vacancy-link')) return;
  const link = document.createElement('a');
  link.className = 'portal-notification-bell portal-vacancy-link';
  link.href = 'vacancies.html';
  link.setAttribute('aria-label', 'Job vacancies');
  link.title = 'Job vacancies';
  link.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="7" width="18" height="13" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M3 12h18"/></svg><span class="portal-notification-count" hidden></span>';
  const wrap = topbar.querySelector('.portal-notification-wrap');
  const exitLink = topbar.querySelector('.exit-link');
  if (wrap) wrap.after(link); else if (exitLink) exitLink.before(link); else topbar.append(link);
  refreshVacancyBadge();
  clearInterval(vacancyBadgeTimer);
  vacancyBadgeTimer = setInterval(() => { if (!document.hidden) refreshVacancyBadge(); }, 60000);
  syncMobileChrome();
}

// ---------------------------------------------------------------------
// Mobile portal header (<=980px): the sticky .mobile-header shows the
// current page title plus the notification bell (and, for teachers, the
// vacancies icon) which are MOVED here from .dash-topbar at runtime -
// never duplicated, so their handlers/badges keep working. On desktop
// everything moves back and the layout is unchanged. The in-page title
// block (h1 + .who) is hidden by CSS on mobile and ".exit-link" elements
// are removed everywhere (Sign Out in the sidebar remains).
// ---------------------------------------------------------------------
const PORTAL_MOBILE_MQ = '(max-width: 980px)';
let portalHeaderObserver = null;
let portalHeaderMqBound = false;

function portalPageTitle() {
  const h1 = document.querySelector('.dash-topbar h1');
  if (h1 && h1.textContent.trim()) return h1.textContent.trim();
  const dt = document.querySelector('[data-page-title]');
  const dtTitle = dt && dt.getAttribute('data-page-title');
  if (dtTitle && dtTitle.trim()) return dtTitle.trim();
  return String(document.title || '')
    .replace(/\s*[-|–—]\s*CKH[^-|–—]*$/i, '')
    .trim() || 'Portal';
}

function syncMobileChrome() {
  const isMobile = window.matchMedia(PORTAL_MOBILE_MQ).matches;
  const topbar = document.querySelector('.dash-topbar');
  const header = document.querySelector('.mobile-header');

  // Remove "Exit to school site" / duplicate sign-out links everywhere.
  // NOTE: a few pages reuse .exit-link for a "<- Dashboard" back link -
  // only links that actually say exit/sign-out are removed.
  document.querySelectorAll('.exit-link').forEach(el => {
    if (/exit to school|sign out/i.test(el.textContent || '')) el.remove();
  });

  // Collapse the topbar on mobile once only the (CSS-hidden) title block
  // and moved icons remain, so no empty gap is left behind.
  if (topbar) {
    const hasVisibleContent = [...topbar.children].some(el => {
      if (el.classList.contains('portal-notification-wrap') || el.classList.contains('portal-vacancy-link')) return false;
      const cs = getComputedStyle(el);
      return cs.display !== 'none' && cs.visibility !== 'hidden' && el.getBoundingClientRect().height > 0;
    });
    topbar.classList.toggle('mh-collapsed', isMobile && !hasVisibleContent);
  }
  if (!header) return;

  let titleEl = header.querySelector('.mh-title');
  if (!titleEl) {
    titleEl = document.createElement('span');
    titleEl.className = 'mh-title';
    const burger = header.querySelector('.hamburger-btn');
    if (burger) burger.after(titleEl); else header.prepend(titleEl);
  }
  const title = portalPageTitle();
  if (titleEl.textContent !== title) titleEl.textContent = title;
  titleEl.title = title;

  let actions = header.querySelector('.mh-actions');
  if (!actions) {
    actions = document.createElement('div');
    actions.className = 'mh-actions';
    header.appendChild(actions);
  }
  // Brand block and the fixed-width spacer are replaced by title + icons.
  header.querySelectorAll('.mobile-brand').forEach(el => el.remove());
  [...header.children].forEach(el => {
    if (el !== titleEl && el !== actions && el.tagName === 'DIV' && !el.className && el.style.width) el.remove();
  });

  const wrap = document.querySelector('.portal-notification-wrap');
  const vac = document.querySelector('.portal-vacancy-link');
  if (isMobile) {
    if (wrap && wrap.parentElement !== actions) actions.appendChild(wrap);
    if (vac && vac.parentElement !== actions) actions.appendChild(vac);
  } else if (topbar) {
    // Desktop: icons stay in the topbar, bell before vacancies, right side.
    const misplaced = (wrap && wrap.parentElement !== topbar)
      || (vac && vac.parentElement !== topbar)
      || (wrap && vac && (wrap.compareDocumentPosition(vac) & Node.DOCUMENT_POSITION_PRECEDING));
    if (misplaced) {
      // Keep the icons ahead of any remaining topbar link (e.g. the
      // "<- Dashboard" back link on timetable pages).
      const anchor = topbar.querySelector('.exit-link');
      if (wrap) { if (anchor) anchor.before(wrap); else topbar.appendChild(wrap); }
      if (vac) { if (anchor) anchor.before(vac); else topbar.appendChild(vac); }
    }
  }
}

function initMobilePortalHeader(user) {
  syncMobileChrome();
  if (!portalHeaderMqBound) {
    portalHeaderMqBound = true;
    const mq = window.matchMedia(PORTAL_MOBILE_MQ);
    const onChange = () => syncMobileChrome();
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
  }
  if (!portalHeaderObserver) portalHeaderObserver = new MutationObserver(() => syncMobileChrome());
  // The bell/vacancy icons and the h1 title are injected asynchronously and
  // the parent portal rebuilds its shell - (re)observe whenever a topbar or
  // mobile header exists. Safe to call more than once.
  const observe = () => {
    const target = document.querySelector('.dash-topbar') || document.querySelector('.mobile-header');
    if (target) portalHeaderObserver.observe(target, { childList: true, subtree: true, characterData: true });
  };
  observe();
  setTimeout(observe, 400);
  setTimeout(observe, 1500);
  setTimeout(observe, 4000);
}
window.syncMobileChrome = syncMobileChrome;

// ---------------------------------------------------------------------
// Admin "Scheduled Interviews" sidebar badge - counts teacher applications
// with status 'interview' scheduled in the next 7 days.
// ---------------------------------------------------------------------
let interviewBadgeTimer = null;

async function refreshAdminInterviewBadge() {
  const links = document.querySelectorAll('.dash-sidebar a[href="interviews.html"], #sidebar a[href="interviews.html"]');
  if (!links.length) return;
  let count = 0;
  try {
    const now = new Date();
    const until = new Date(now.getTime() + 7 * 86400000);
    const { data, error } = await sb.from('teacher_applications')
      .select('id, interview_at')
      .eq('status', 'interview')
      .gte('interview_at', now.toISOString())
      .lte('interview_at', until.toISOString());
    if (error) throw error;
    count = (data || []).length;
  } catch (e) { console.error('interview badge:', e.message); return; }
  links.forEach(link => {
    let b = link.querySelector('.nav-badge');
    if (!count) { if (b) b.remove(); return; }
    if (!b) { b = document.createElement('span'); b.className = 'nav-badge'; link.appendChild(b); }
    b.textContent = count > 99 ? '99+' : String(count);
    b.title = `${count} interview${count === 1 ? '' : 's'} in the next 7 days`;
  });
}

function initAdminInterviewBadge(user) {
  if (!user || user.role !== 'admin') return;
  // Scheduled Interviews lives under the 'operations' scope.
  const scope = adminScopeOf(user);
  if (scope !== 'full' && scope !== 'operations') return;
  if (!document.querySelector('.dash-sidebar a[href="interviews.html"], #sidebar a[href="interviews.html"]')) return;
  refreshAdminInterviewBadge();
  clearInterval(interviewBadgeTimer);
  interviewBadgeTimer = setInterval(() => { if (!document.hidden) refreshAdminInterviewBadge(); }, 60000);
}

// Teacher self-service vacancy application (migration_32). The database
// validates vacancies, skips ones already taught/applied for, and enforces
// the daily rate limit; it returns { reference, created, skipped }.
async function applyForVacancies(vacancyIds, notes, teachingLevels, registrationDoc) {
  const { data, error } = await sb.rpc('apply_for_vacancies', {
    p_vacancy_ids: vacancyIds,
    p_notes: notes || null,
    p_teaching_levels: teachingLevels || null,
    p_registration_doc: registrationDoc || null
  });
  if (error) return { success: false, message: error.message };
  const row = Array.isArray(data) ? data[0] : data;
  return { success: true, result: row || null };
}

async function myVacancyCount() {
  const { data, error } = await sb.rpc('my_vacancy_count');
  if (error) return 0;
  return Number(data) || 0;
}

// Admin-only: voids a tuition lesson pack that has not been used yet
// (migration_32). Returns { success, message?, package? }.
async function voidTuitionLessonPackage(packageId) {
  const { data, error } = await sb.rpc('void_tuition_lesson_package', { p_package_id: packageId });
  if (error) return { success: false, message: error.message };
  const row = Array.isArray(data) ? data[0] : data;
  return { success: true, package: row ? rowToCamel(row) : null };
}

// Signs in with email + password and returns the profile on success, or
// null on failure - same shape as the old `getUser(email, password)`.
async function getUser(email, password) {
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  if (error || !data.user) return null;
  return await getCurrentUser();
}

async function logout() {
  await sb.auth.signOut();
}

// Update the CURRENT user's own profile (e.g. a teacher adding a subject
// when they create a course). Admin-privileged changes to OTHER users
// (creating/resetting/removing teacher accounts) go through the Edge
// Function further down, since those need the service-role key.
async function updateMyProfile(updates) {
  const user = await getCurrentUser();
  if (!user) return null;
  const { data, error } = await sb.from('profiles').update(rowToSnake(updates)).eq('id', user.id).select().single();
  if (error) {
    console.error('updateMyProfile error:', error.message);
    return null;
  }
  return rowToCamel(data);
}

// =====================================================================
// Profile photo (migration_29). A photo lives in the private `avatars` bucket as
// <user id>/<random>.jpg and profiles.avatar_path points at the current one. Anyone
// without a photo shows the school crest, which styles.css draws behind every
// .dash-user-avatar, so nothing needs loading for them.
// =====================================================================
const AVATAR_BUCKET = 'avatars';
const AVATAR_CACHE_KEY = 'ckh-avatar-cache';
const avatarState = { url: null, seq: 0, el: null, observer: null };

// A short-lived signed link for a photo, remembered for this browser tab.
async function getAvatarUrl(path) {
  if (!path) return null;
  try {
    const cached = JSON.parse(sessionStorage.getItem(AVATAR_CACHE_KEY) || 'null');
    if (cached && cached.path === path && cached.exp > Date.now()) return cached.url;
  } catch (e) { /* ignore a broken cache */ }
  const { data, error } = await sb.storage.from(AVATAR_BUCKET).createSignedUrl(path, 3600);
  if (error || !data) { console.error('getAvatarUrl error:', error && error.message); return null; }
  try { sessionStorage.setItem(AVATAR_CACHE_KEY, JSON.stringify({ path, url: data.signedUrl, exp: Date.now() + 50 * 60 * 1000 })); } catch (e) { /* ignore */ }
  return data.signedUrl;
}

// Put the photo over the crest in one avatar circle (or take it off when url is empty).
function paintAvatar(el, url) {
  if (!el) return;
  const current = el.querySelector('img.avatar-img');
  if (!url || el.dataset.avatarFailed === url) { if (current) current.remove(); return; }
  if (current && current.getAttribute('src') === url) return;
  if (current) current.remove();
  const img = document.createElement('img');
  img.className = 'avatar-img';
  img.alt = 'Profile photo';
  img.onerror = () => { el.dataset.avatarFailed = url; img.remove(); };
  img.src = url;
  el.appendChild(img);
}

// Shows the signed-in user's photo in the sidebar circle (#userAvatar). Pages write initials
// into that circle after loading, so it is watched and the photo is put back if it is wiped.
async function showUserAvatar(user) {
  const el = document.getElementById('userAvatar');
  if (!el || !user) return;
  const seq = ++avatarState.seq;
  const url = await getAvatarUrl(user.avatarPath);
  if (seq !== avatarState.seq) return;
  avatarState.url = url;
  if (avatarState.el !== el) {
    if (avatarState.observer) avatarState.observer.disconnect();
    avatarState.el = el;
    avatarState.observer = new MutationObserver(() => paintAvatar(el, avatarState.url));
    avatarState.observer.observe(el, { childList: true });
  }
  paintAvatar(el, url);
}

// Crops to a centred square and shrinks it, so uploads stay small whatever the camera produced.
async function resizeToSquareJpeg(file, size) {
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = size; canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, size, size);
  ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
  if (bitmap.close) bitmap.close();
  return await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.88));
}

async function uploadMyAvatar(user, file) {
  if (!file) return { success: false, message: 'Choose a photo first.' };
  if (!/^image\/(png|jpe?g|webp)$/i.test(file.type)) return { success: false, message: 'Please choose a JPG, PNG or WebP image.' };
  if (file.size > 15 * 1024 * 1024) return { success: false, message: 'That photo is too large. Please choose one under 15 MB.' };
  let blob = null;
  try { blob = await resizeToSquareJpeg(file, 512); } catch (e) { blob = null; }
  if (!blob) return { success: false, message: 'We could not read that image. Please try another photo.' };
  const path = `${user.id}/${Date.now()}-${Math.random().toString(36).slice(2, 10)}.jpg`;
  const upload = await sb.storage.from(AVATAR_BUCKET).upload(path, blob, { contentType: 'image/jpeg', cacheControl: '3600', upsert: false });
  if (upload.error) return { success: false, message: 'Could not upload the photo: ' + upload.error.message };
  const updated = await updateMyProfile({ avatarPath: path });
  if (!updated) {
    await sb.storage.from(AVATAR_BUCKET).remove([path]);
    return { success: false, message: 'Could not save your photo. Please try again, or ask the school to check the latest database update.' };
  }
  if (user.avatarPath && user.avatarPath !== path) await sb.storage.from(AVATAR_BUCKET).remove([user.avatarPath]);
  user.avatarPath = path;
  try { sessionStorage.removeItem(AVATAR_CACHE_KEY); } catch (e) { /* ignore */ }
  await showUserAvatar(user);
  return { success: true, path };
}

async function removeMyAvatar(user) {
  const oldPath = user.avatarPath;
  const updated = await updateMyProfile({ avatarPath: null });
  if (!updated) return { success: false, message: 'Could not remove your photo. Please try again.' };
  if (oldPath) await sb.storage.from(AVATAR_BUCKET).remove([oldPath]);
  user.avatarPath = null;
  try { sessionStorage.removeItem(AVATAR_CACHE_KEY); } catch (e) { /* ignore */ }
  await showUserAvatar(user);
  return { success: true };
}

// The "Profile photo" control for a My Account page: preview, upload / change, remove.
async function renderAvatarUploader(container, user) {
  if (!container || !user) return;
  container.innerHTML = `
    <div style="display:flex;align-items:center;gap:20px;flex-wrap:wrap;">
      <div class="dash-user-avatar avatar-lg" id="avatarPreview" aria-label="Your profile picture"></div>
      <div style="flex:1;min-width:220px;">
        <p style="margin:0 0 12px;font-size:13.5px;color:var(--ink-soft);">Add a photo of yourself. Until you do, the school crest is used as your picture. JPG, PNG or WebP; it is cropped to a square.</p>
        <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
          <button type="button" class="btn btn-gold btn-sm" id="avatarPick"></button>
          <button type="button" class="btn btn-outline btn-sm" id="avatarRemove" style="display:none;">Remove photo</button>
          <input type="file" id="avatarFile" accept="image/png,image/jpeg,image/webp" style="display:none;">
        </div>
        <div id="avatarMsg" role="status" style="font-size:13.5px;margin-top:10px;"></div>
      </div>
    </div>`;
  const preview = container.querySelector('#avatarPreview');
  const pick = container.querySelector('#avatarPick');
  const remove = container.querySelector('#avatarRemove');
  const input = container.querySelector('#avatarFile');
  const msg = container.querySelector('#avatarMsg');
  const say = (text, ok) => { msg.style.color = ok ? '#1a7f45' : '#b42318'; msg.textContent = text; };
  const refresh = async () => {
    paintAvatar(preview, await getAvatarUrl(user.avatarPath));
    pick.textContent = user.avatarPath ? 'Change photo' : 'Upload photo';
    remove.style.display = user.avatarPath ? '' : 'none';
  };
  pick.addEventListener('click', () => input.click());
  input.addEventListener('change', async () => {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    pick.disabled = remove.disabled = true;
    msg.style.color = 'var(--ink-soft)'; msg.textContent = 'Uploading...';
    const result = await uploadMyAvatar(user, file);
    pick.disabled = remove.disabled = false;
    if (!result.success) { say(result.message, false); return; }
    say('Photo updated.', true);
    await refresh();
  });
  remove.addEventListener('click', async () => {
    if (!confirm('Remove your profile photo? The school crest will be used instead.')) return;
    pick.disabled = remove.disabled = true;
    const result = await removeMyAvatar(user);
    pick.disabled = remove.disabled = false;
    if (!result.success) { say(result.message, false); return; }
    say('Photo removed.', true);
    await refresh();
  });
  await refresh();
}

// ---------------------------------------------------------------------
// Other people's photos (migration_30). The database decides whose photo you may see
// (people you can message, your own family, everyone for an admin); anyone else shows the crest.
//   avatarCircleHtml(id)   -> a small round placeholder to put in your HTML, tagged with the person's id
//   hydratePeerAvatars(el) -> fills every tagged circle inside `el` with that person's photo
// ---------------------------------------------------------------------
const peerAvatarCache = new Map(); // user id -> { url, exp }

function injectPeerAvatarCss() {
  if (document.getElementById('ckh-peer-avatar-css')) return;
  const style = document.createElement('style');
  style.id = 'ckh-peer-avatar-css';
  style.textContent =
    '.ckh-peer-av{position:relative;overflow:hidden;border-radius:50%;flex:none;width:34px;height:34px;font-size:0;vertical-align:middle;}' +
    '.ckh-peer-av.ckh-peer-av-lg{width:48px;height:48px;}' +
    '.ckh-peer-av img.avatar-img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border-radius:50%;}';
  document.head.appendChild(style);
}

async function getPeerAvatarUrls(ids) {
  const wanted = [...new Set((ids || []).filter(Boolean))];
  const now = Date.now();
  const need = wanted.filter(id => { const hit = peerAvatarCache.get(id); return !hit || hit.exp <= now; });
  for (let i = 0; i < need.length; i += 100) {
    const batch = need.slice(i, i + 100);
    const { data: rows, error } = await sb.rpc('visible_avatars', { p_ids: batch });
    if (error) { console.error('getPeerAvatarUrls error:', error.message); batch.forEach(id => peerAvatarCache.set(id, { url: null, exp: now + 60 * 1000 })); continue; }
    const pathById = new Map((rows || []).map(r => [r.id, r.avatar_path]));
    const paths = [...new Set(pathById.values())];
    const signed = new Map();
    if (paths.length) {
      const { data: links, error: linkError } = await sb.storage.from(AVATAR_BUCKET).createSignedUrls(paths, 3600);
      if (linkError) console.error('getPeerAvatarUrls sign error:', linkError.message);
      (links || []).forEach(l => { if (l && l.signedUrl && l.path) signed.set(l.path, l.signedUrl); });
    }
    batch.forEach(id => {
      const url = signed.get(pathById.get(id)) || null;
      // People without a visible photo are re-checked after five minutes; links live for an hour.
      peerAvatarCache.set(id, { url, exp: now + (url ? 50 : 5) * 60 * 1000 });
    });
  }
  return new Map(wanted.map(id => [id, (peerAvatarCache.get(id) || {}).url || null]));
}

function avatarCircleHtml(userId, large) {
  injectPeerAvatarCss();
  return `<span class="dash-user-avatar ckh-peer-av${large ? ' ckh-peer-av-lg' : ''}" data-avatar-id="${escapeHtml(userId)}" aria-hidden="true"></span>`;
}

async function hydratePeerAvatars(root) {
  const scope = root || document;
  const circles = Array.from(scope.querySelectorAll('[data-avatar-id]'));
  if (!circles.length) return;
  const urls = await getPeerAvatarUrls(circles.map(el => el.dataset.avatarId));
  circles.forEach(el => paintAvatar(el, urls.get(el.dataset.avatarId)));
}

async function getAllTeachers() {
  const { data, error } = await sb.from('profiles').select('*').eq('role', 'teacher');
  if (error) {
    console.error('getAllTeachers error:', error.message);
    return [];
  }
  return data.map(rowToCamel);
}

async function getAllStudents() {
  const { data, error } = await sb.from('profiles').select('*').eq('role', 'student');
  if (error) {
    console.error('getAllStudents error:', error.message);
    return [];
  }
  return data.map(rowToCamel);
}

// =====================================================================
// Small pure helpers (unchanged from the original)
// =====================================================================

// Generate a readable random password, e.g. "Ckh-4821"
function generateTempPassword() {
  const num = Math.floor(1000 + Math.random() * 9000);
  return `Ckh-${num}`;
}

// Country code assumed when a number is saved in local format (e.g. 0712 345 678).
// The school is Kenyan (M-Pesa / Nairobi time), so default to 254.
const DEFAULT_WHATSAPP_COUNTRY_CODE = '254';

// Normalize a phone number for wa.me links: digits only, always including the
// country code. wa.me silently fails to open the chat if the number has a
// leading 0, a 00 prefix, a "(0)" or no country code.
function normalizePhoneForWhatsApp(phone) {
  let raw = String(phone || '').trim().replace(/\(0\)/g, '');
  const hadPlus = raw.startsWith('+');
  let digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  if (!hadPlus) {
    if (digits.startsWith('00')) digits = digits.slice(2);
    else if (digits.startsWith('0')) digits = DEFAULT_WHATSAPP_COUNTRY_CODE + digits.slice(1);
    else if (digits.length <= 9) digits = DEFAULT_WHATSAPP_COUNTRY_CODE + digits;
  }
  // e.g. "+254 0712..." -> "254712..."
  if (digits.startsWith(DEFAULT_WHATSAPP_COUNTRY_CODE + '0')) {
    digits = DEFAULT_WHATSAPP_COUNTRY_CODE + digits.slice(DEFAULT_WHATSAPP_COUNTRY_CODE.length + 1);
  }
  return digits;
}

// Build a WhatsApp link that opens the chat with the number and pre-types the message.
function buildWhatsAppLink(phone, message) {
  const digits = normalizePhoneForWhatsApp(phone);
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

// Build a wa.me link pre-filled with the teacher's login credentials
function buildWhatsAppCredentialsLink(teacher, password) {
  const message =
    `Hello ${teacher.name}, welcome to CKH International School.\n\n` +
    `Your Teacher Portal account has been created.\n` +
    `Login email: ${teacher.email}\n` +
    `Temporary password: ${password}\n\n` +
    `Please sign in at the school portal and change your password after your first login.`;
  return buildWhatsAppLink(teacher.phone, message);
}

// Generate a short, human-friendly admission reference, e.g. "ADM-4821"
function generateAdmissionRef() {
  const num = Math.floor(1000 + Math.random() * 9000);
  return `ADM-${num}`;
}

// Generate a short, human-friendly job application reference, e.g. "JOB-4821"
function generateJobApplicationRef() {
  const num = Math.floor(1000 + Math.random() * 9000);
  return `JOB-${num}`;
}

// Generates the meeting link for a teacher interview.
// Default provider: Jitsi Meet, with an unguessable room name
// (CKH-Interview-<ref>-<random chars>). To switch to Google Meet or Zoom later,
// change this one function - or back it with an Edge Function that calls the
// provider's API, since that needs API keys and cannot live in the browser.
function generateMeetingLink(applicationRef) {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  const rand = Array.from(bytes, b => b.toString(36).padStart(2, '0')).join('').slice(0, 12);
  const ref = String(applicationRef || 'interview').replace(/[^A-Za-z0-9-]/g, '') || 'interview';
  return `https://meet.jit.si/CKH-Interview-${ref}-${rand}`;
}

// =====================================================================
// Teacher accounts - PRIVILEGED. Only an admin, generating a temporary
// password, can create/reset/remove a teacher's login. This can't be
// done with the public anon key (creating an auth user needs the
// service-role key), so it goes through the `manage-teacher-account`
// Edge Function, which checks the caller is an admin before doing
// anything. See supabase/functions/manage-teacher-account/index.ts.
// =====================================================================

async function createTeacherAccount({ name, email, phone, subjects }) {
  const { data, error } = await sb.functions.invoke('manage-teacher-account', {
    body: { action: 'create', name, email, phone, subjects }
  });
  if (error) return { success: false, message: error.message || 'Could not create the account.' };
  if (!data || !data.success) return { success: false, message: (data && data.message) || 'Could not create the account.' };
  const whatsappLink = buildWhatsAppCredentialsLink(data.teacher, data.tempPassword);
  return { success: true, user: data.teacher, tempPassword: data.tempPassword, whatsappLink };
}

async function resetTeacherPassword(teacherId) {
  const { data, error } = await sb.functions.invoke('manage-teacher-account', {
    body: { action: 'reset_password', teacherId }
  });
  if (error) return { success: false, message: error.message || 'Could not reset the password.' };
  if (!data || !data.success) return { success: false, message: (data && data.message) || 'Could not reset the password.' };
  const whatsappLink = buildWhatsAppCredentialsLink(data.teacher, data.tempPassword);
  return { success: true, user: data.teacher, tempPassword: data.tempPassword, whatsappLink };
}

async function removeTeacherAccount(teacherId) {
  const { data, error } = await sb.functions.invoke('manage-teacher-account', {
    body: { action: 'remove', teacherId }
  });
  if (error) return { success: false, message: error.message || 'Could not remove the account.' };
  return data || { success: true };
}

// ---------------------------------------------------------------------
// Curriculum / grade label matching (mirrors learning_labels_match() in SQL).
// The application form saves "CBC", "IB", "Cambridge IGCSE" while courses use
// "Competency-Based Education", "International Baccalaureate", "Cambridge
// International" - these must be treated as the same curriculum.
// ---------------------------------------------------------------------
function canonicalLearningLabel(value) {
  const v = String(value || '').toLowerCase()
    .replace(/(^|[^a-z0-9])(year|grade|class|level)(?=[^a-z0-9]|$)/g, ' ')
    .replace(/[^a-z0-9]/g, '');
  if (!v || /\d/.test(v)) return v;
  if (/competency/.test(v) || v === 'cbc' || v === 'cbe') return 'cbc';
  if (/baccalaureate/.test(v) || v === 'ib') return 'ib';
  if (/edexcel|pearson/.test(v)) return 'edexcel';
  if (/cambridge|igcse/.test(v)) return 'cambridge';
  return v;
}

// Levels a teacher can pick per subject when applying (mirrors the student
// form's Year/Grade split; Coding uses beginner stages).
const TEACHING_LEVEL_YEARS = Array.from({ length: 13 }, (_, i) => `Year ${i + 1}`);
const TEACHING_LEVEL_GRADES = Array.from({ length: 12 }, (_, i) => `Grade ${i + 1}`);
const TEACHING_LEVEL_STAGES = ['Beginner', 'Intermediate', 'Advanced'];

function teachingLevelsForCurriculum(curriculum) {
  const c = canonicalLearningLabel(curriculum);
  if (c === 'coding') return TEACHING_LEVEL_STAGES;
  if (c === 'cbc' || c === 'american' || c === 'americancurriculum') return TEACHING_LEVEL_GRADES;
  return TEACHING_LEVEL_YEARS;
}

function learningLabelsMatch(left, right) {
  const a = canonicalLearningLabel(left), b = canonicalLearningLabel(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const canonical = ['cbc', 'ib', 'edexcel', 'cambridge'];
  if (canonical.includes(a) || canonical.includes(b)) return false;
  return !/\d/.test(a) && !/\d/.test(b) && (a.includes(b) || b.includes(a));
}

// ---------------------------------------------------------------------
// Class enrolments. Students are enrolled automatically (source 'auto') when
// their admission is approved, and an admin can add/remove them by hand
// (source 'manual'). Manual rows are never touched by the automatic sync.
// ---------------------------------------------------------------------

// The signed-in student's own enrolled course ids (RLS limits this to them).
async function getMyEnrolledCourseIds(studentId) {
  let query = sb.from('course_enrollments').select('course_id');
  if (studentId) query = query.eq('student_id', studentId);
  const { data, error } = await query;
  if (error) return { success: false, message: error.message, ids: [] };
  return { success: true, ids: (data || []).map(row => row.course_id) };
}

async function enrollStudentInCourse(studentId, courseId) {
  const { data, error } = await sb.from('course_enrollments')
    .insert({ student_id: studentId, course_id: courseId, source: 'manual' })
    .select().single();
  if (error) return { success: false, message: error.message };
  return { success: true, enrollment: rowToCamel(data) };
}

async function unenrollStudent(enrollmentId) {
  const { error } = await sb.from('course_enrollments').delete().eq('id', enrollmentId);
  if (error) return { success: false, message: error.message };
  return { success: true };
}

// Admin: edit another user's profile (name, phone, grade, curriculum,
// learningType, subjects). Role changes and logins are not touched here.
async function adminUpdateProfile(userId, updates) {
  const allowed = ['name', 'phone', 'grade', 'curriculum', 'learningType', 'subjects', 'employmentType'];
  const clean = {};
  allowed.forEach(key => { if (updates[key] !== undefined) clean[key] = updates[key]; });
  let { data, error } = await sb.from('profiles').update(rowToSnake(clean)).eq('id', userId).select().single();
  // profiles.employment_type only exists after migration_35 - retry without it
  // so name/phone/subjects still save if the migration has not been run yet.
  if (error && clean.employmentType !== undefined && /employment_type/i.test(error.message || '')) {
    delete clean.employmentType;
    ({ data, error } = await sb.from('profiles').update(rowToSnake(clean)).eq('id', userId).select().single());
  }
  if (error) return { success: false, message: error.message };
  return { success: true, profile: rowToCamel(data) };
}

// Admin: set which programme (fee plan) a student's approved admission uses.
// Pass null/'' to clear it so the programme is matched from the application
// again. Used for Coding sub-programmes like Robotics & Coding / Python
// Programming that the application form cannot express.
async function adminSetStudentFeeProgramme(studentId, programmeId) {
  const { data: apps, error: fetchErr } = await sb.from('admissions')
    .select('id').eq('student_id', studentId).eq('status', 'approved');
  if (fetchErr) return { success: false, message: fetchErr.message };
  const ids = (apps || []).map(a => a.id);
  if (!ids.length) return { success: false, message: 'This student has no approved admission to attach a fee plan to.' };
  if (programmeId) {
    const programmes = await getProgrammes();
    if (!programmes.some(p => p.id === programmeId)) return { success: false, message: 'Programme not found.' };
  }
  const { error } = await sb.from('admissions')
    .update({ programme_id: programmeId || null })
    .in('id', ids);
  if (error) return { success: false, message: error.message };
  return { success: true };
}

// Admin: change which teacher takes a course. Keeps the display name and the
// timetable's teacher in step (a DB trigger updates the timetable rows).
async function adminAssignCourseTeacher(courseId, teacherId) {
  const { data: teacher, error: teacherError } = await sb.from('profiles').select('id, name').eq('id', teacherId).eq('role', 'teacher').single();
  if (teacherError || !teacher) return { success: false, message: 'Teacher not found.' };
  const { data, error } = await sb.from('courses')
    .update({ teacher_id: teacher.id, teacher: teacher.name })
    .eq('id', courseId).select().single();
  if (error) return { success: false, message: error.message };
  return { success: true, course: rowToCamel(data) };
}

async function adminDeleteTimetableSlot(slotId) {
  const { error } = await sb.from('timetable').delete().eq('id', slotId);
  if (error) return { success: false, message: error.message };
  return { success: true };
}

// Reset the password for ANY user (student or teacher) and return the new
// temp password + user profile. Used by the admin "Password retrieval" tool.
async function resetUserPassword(userId) {
  const { data, error } = await sb.functions.invoke('manage-teacher-account', {
    body: { action: 'reset_password_for_user', userId }
  });
  if (error) return { success: false, message: error.message || 'Could not reset the password.' };
  if (!data || !data.success) return { success: false, message: (data && data.message) || 'Could not reset the password.' };
  const user = data.user;
  const roleLabel = user.role === 'teacher' ? 'Teacher' : 'Student';
  const message =
    `Hello ${user.name}, this is CKH International School.\n\n` +
    `Your ${roleLabel} Portal login credentials:\n` +
    `Email: ${user.email}\n` +
    `New password: ${data.tempPassword}\n\n` +
    `Please sign in at the school portal and update your password afterwards.`;
  const whatsappLink = buildWhatsAppLink(user.phone, message);
  return { success: true, user, tempPassword: data.tempPassword, whatsappLink };
}

// ---------------------------------------------------------------------
// Supabase Storage helpers for application documents
// ---------------------------------------------------------------------

// Upload an application document through the upload-application-document
// Edge Function - the ONLY write path into the 'applications' bucket since
// migration_61 removed the anonymous storage INSERT policy. The function
// verifies the real file type by magic bytes, enforces per-type size caps,
// generates the storage path itself and rate-limits uploads.
//
// applicationId: the application reference the file belongs to (e.g. the
//   JOB-#### ref apply-teacher.html generates, or the ref on the tracking
//   page). docKey chooses the allowed types:
//     tsc | certificate | idPassport | response | registration -> PDF/JPG/PNG
//     cv -> PDF or DOCX (macro-free)   attachment -> admin attach (PDF/JPG/PNG/DOCX)
// Returns { success, path, name, type, ext } or { success:false, message }.
const APPLICATION_DOC_RULES = {
  idPassport:   { exts: ['pdf', 'jpg', 'jpeg', 'png'], maxBytes: 5 * 1024 * 1024 },
  tsc:          { exts: ['pdf', 'jpg', 'jpeg', 'png'], maxBytes: 10 * 1024 * 1024 },
  certificate:  { exts: ['pdf', 'jpg', 'jpeg', 'png'], maxBytes: 10 * 1024 * 1024 },
  response:     { exts: ['pdf', 'jpg', 'jpeg', 'png'], maxBytes: 10 * 1024 * 1024 },
  registration:{ exts: ['pdf', 'jpg', 'jpeg', 'png'], maxBytes: 10 * 1024 * 1024 },
  attachment:   { exts: ['pdf', 'jpg', 'jpeg', 'png', 'docx'], maxBytes: 10 * 1024 * 1024 },
  cv:           { exts: ['pdf', 'docx'], maxBytes: 10 * 1024 * 1024 }
};

async function uploadApplicationDocument(applicationId, docKey, file) {
  const rule = APPLICATION_DOC_RULES[docKey];
  if (!rule) return { success: false, message: 'Unsupported document type.' };
  const ext = String(file && file.name ? file.name.split('.').pop() : '').toLowerCase();
  if (!rule.exts.includes(ext)) {
    const allowed = docKey === 'cv' ? 'a PDF or DOCX' : 'a PDF, JPG or PNG';
    return { success: false, message: `Please upload ${allowed} file.` };
  }
  if (file.size > rule.maxBytes) {
    const mb = Math.round(rule.maxBytes / (1024 * 1024));
    return { success: false, message: `The file must be ${mb} MB or smaller.` };
  }
  const form = new FormData();
  form.append('applicationId', String(applicationId || ''));
  form.append('docKey', docKey);
  form.append('file', file, file.name);
  let data = null, error = null;
  try {
    const res = await sb.functions.invoke('upload-application-document', { body: form });
    data = res.data; error = res.error;
  } catch (e) {
    error = e;
  }
  if (error) {
    // FunctionsHttpError carries the Response on .context - read the JSON
    // message the function sent so the user sees the real reason.
    let message = (error && error.message) || 'Upload failed.';
    try {
      if (error && error.context && typeof error.context.json === 'function') {
        const body = await error.context.json();
        if (body && body.error) message = body.error;
      }
    } catch (_) { /* keep the generic message */ }
    console.error('uploadApplicationDocument error:', message);
    return { success: false, message };
  }
  if (!data || !data.success) {
    return { success: false, message: (data && data.error) || 'Upload failed.' };
  }
  return { success: true, path: data.path, name: data.name, type: data.type, ext: data.ext };
}

// Force a safe download filename for an application document: the stored
// doc name is a label ("National ID / Passport"), the REAL extension comes
// from the generated storage path - never the client's original filename.
function applicationDocumentFileName(doc) {
  const path = String((doc && doc.path) || '');
  const ext = (path.match(/\.([a-z0-9]{2,5})$/i) || [])[1]
    || (String((doc && doc.type) || '').split('/').pop() || 'bin');
  const base = String((doc && doc.name) || 'document')
    .replace(/[^\w.\- ]+/g, '_')
    .replace(/\.[A-Za-z0-9]{2,5}$/, '')   // drop a stale extension first
    .replace(/\s+/g, '-')
    .slice(0, 60) || 'document';
  return `${base}.${String(ext).toLowerCase()}`;
}

// Admin: attach a document to a teacher application on the applicant's behalf
// (e.g. they emailed or WhatsApped it after the portal upload failed). When
// the application is waiting for more info it goes back to 'pending' with the
// same "Documents received" note the applicant upload uses, so the bell and
// dashboard counts treat it identically.
async function adminAttachApplicationDocument(applicationId, doc) {
  // Tolerate migration_33 not being run yet: fall back to the basic columns.
  let app = null, fetchErr = null;
  ({ data: app, error: fetchErr } = await sb.from('teacher_applications')
    .select('id,status,documents,admin_note_history,info_response_count').eq('id', applicationId).single());
  let hasHistory = !fetchErr;
  if (fetchErr) {
    ({ data: app, error: fetchErr } = await sb.from('teacher_applications')
      .select('id,status,documents').eq('id', applicationId).single());
  }
  if (fetchErr || !app) return { success: false, message: (fetchErr && fetchErr.message) || 'Application not found.' };

  const docs = Array.isArray(app.documents) ? app.documents.slice() : [];
  docs.push({ name: doc.name, path: doc.path, type: doc.type || '', kind: doc.kind || '', at: new Date().toISOString() });
  const update = { documents: docs, reviewed_at: new Date().toISOString() };

  if (hasHistory) {
    const history = Array.isArray(app.admin_note_history) ? app.admin_note_history.slice() : [];
    history.push({ at: new Date().toISOString(), by: 'admin', note: `School attached document "${doc.name}" on behalf of the applicant.` });
    update.admin_note_history = history.slice(-20);
  }
  const wasMoreInfo = app.status === 'more_info';
  if (wasMoreInfo) {
    update.status = 'pending';
    update.admin_note = 'Documents received - back in the review queue.';
    if (hasHistory) update.info_response_count = (Number(app.info_response_count) || 0) + 1;
    update.last_info_response_at = new Date().toISOString();
    update.replied_seen_at = null;
  }

  let { error } = await sb.from('teacher_applications').update(update).eq('id', applicationId);
  if (error && /last_info_response_at|replied_seen_at/i.test(error.message || '')) {
    // migration_35_replied_flag not run yet: retry without the new columns.
    const { last_info_response_at, replied_seen_at, ...fallback } = update;
    ({ error } = await sb.from('teacher_applications').update(fallback).eq('id', applicationId));
  }
  if (error) return { success: false, message: error.message };
  return { success: true, backToReview: wasMoreInfo };
}

// Generate a short-lived signed URL (5 minutes) for an admin to view or
// download a document stored in the 'applications' bucket. Each call is
// written to public.document_access_log (fire-and-forget). Returns null on
// error (e.g. if the path doesn't exist).
async function getSignedDocumentUrl(path, expiresInSeconds = 300, downloadName = null, action = 'view') {
  const opts = downloadName ? { download: downloadName } : undefined;
  const { data, error } = await sb.storage.from('applications').createSignedUrl(path, expiresInSeconds, opts);
  if (error) { console.error('getSignedDocumentUrl error:', error.message); return null; }
  try {
    sb.rpc('admin_log_document_access', {
      p_path: path,
      p_action: action === 'download' ? 'download' : 'view',
      p_application_id: String(path || '').split('/')[0] || null
    });
  } catch (_) { /* logging must never break the viewer */ }
  return data.signedUrl;
}

const TEACHER_CONTENT_BUCKET = 'teacher-uploads';
const TEACHER_CONTENT_MAX_BYTES = 50 * 1024 * 1024;

async function uploadTeacherContentFile(courseId, category, file) {
  if (!file) return { success: false, message: 'Choose a file to upload.' };
  if (file.size > TEACHER_CONTENT_MAX_BYTES) {
    return { success: false, message: 'Files must be 50 MB or smaller.' };
  }
  if (!['materials', 'assignments', 'submissions'].includes(category)) {
    return { success: false, message: 'Invalid upload type.' };
  }

  // getSession() reads the saved session locally (no network call), so a flaky
  // connection cannot fail here with "Failed to fetch" before the upload starts.
  const { data: sessionData, error: authError } = await sb.auth.getSession();
  if (authError) return { success: false, message: authError.message };
  const authUser = sessionData && sessionData.session && sessionData.session.user;
  if (!authUser) return { success: false, message: 'Sign in again before uploading.' };

  const safeName = String(file.name || 'upload').replace(/[^A-Za-z0-9._-]/g, '_').slice(-120) || 'upload';
  const uniqueName = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}_${safeName}`;
  const path = `${authUser.id}/${courseId}/${category}/${uniqueName}`;
  const contentType = file.type || 'application/octet-stream';

  // Read the whole file into memory first. On Android, files picked from
  // WhatsApp, Google Photos or Drive are lazy references; uploading the File
  // object directly can fail with "Failed to fetch" (net::ERR_UPLOAD_FILE_CHANGED).
  // A copy in memory uploads reliably.
  let body;
  try {
    body = new Blob([await file.arrayBuffer()], { type: contentType });
  } catch (readErr) {
    return { success: false, message: 'Could not read that file. Save it to your phone first (Gallery or Downloads), then choose it again.' };
  }

  try {
    const { data, error } = await sb.storage.from(TEACHER_CONTENT_BUCKET).upload(path, body, {
      cacheControl: '3600',
      contentType,
      upsert: false
    });
    if (error) return { success: false, message: friendlyUploadError(error) };
    return { success: true, path: data.path };
  } catch (err) {
    return { success: false, message: friendlyUploadError(err) };
  }
}

function friendlyUploadError(err) {
  const msg = String((err && err.message) || err || '');
  if (/failed to fetch|networkerror|network request failed|load failed/i.test(msg)) {
    return 'The upload could not reach the server. Check your internet connection and try again. If it keeps failing, choose the file again or try a smaller file.';
  }
  return msg || 'The upload failed. Please try again.';
}

// Student assignment submission (migration_46). The RPC validates course
// visibility, requires a note and/or up to 10 files, stores one
// submission_files row per file, and updates the pending submission in
// place so double submits cannot create duplicates.
async function submitAssignmentWork({ assignmentId, note, files }) {
  const { data, error } = await sb.rpc('submit_assignment', {
    p_assignment_id: assignmentId,
    p_note: note || null,
    p_files: Array.isArray(files) ? files : []
  });
  if (error) {
    const msg = /could not find the function|pgrst202|42883/i.test(error.message || '')
      ? 'Submissions are being updated, please try again soon.'
      : error.message;
    return { success: false, message: msg };
  }
  if (data && data.success === false) return { success: false, message: data.message || 'The submission could not be saved.' };
  return { success: true, submissionId: data && data.submission_id };
}

async function getTeacherContentFileUrl(path, expiresInSeconds = 3600, downloadName = null) {
  const opts = downloadName ? { download: downloadName } : undefined;
  const { data, error } = await sb.storage.from(TEACHER_CONTENT_BUCKET).createSignedUrl(path, expiresInSeconds, opts);
  if (error) return { success: false, message: error.message };
  return { success: true, url: data.signedUrl };
}

// Ready-made openDocumentViewer() options for a teacher-uploads file.
// getDownloadUrl signs with response-content-disposition so the viewer's
// Download button saves the file with the right name on any browser.
// Download URLs are cached (keyed by path+name) so card buttons and the
// viewer can click a pre-signed URL without awaiting first - browsers and
// in-app WebViews drop downloads that only start after an await.
const _teacherDlCache = new Map(); // 'path|name' -> { url, at }
const TEACHER_DL_TTL_MS = 45 * 60 * 1000;

async function prepareTeacherContentDownload(path, name) {
  const key = String(path) + '|' + String(name || '');
  const hit = _teacherDlCache.get(key);
  if (hit && Date.now() - hit.at < TEACHER_DL_TTL_MS) return hit.url;
  const r = await getTeacherContentFileUrl(path, 3600, name || 'file');
  if (!r.success) return null;
  _teacherDlCache.set(key, { url: r.url, at: Date.now() });
  return r.url;
}

function teacherDlCacheEntry(path, name) {
  const hit = _teacherDlCache.get(String(path) + '|' + String(name || ''));
  return hit && Date.now() - hit.at < TEACHER_DL_TTL_MS ? hit : null;
}

function anchorDownloadClick(url, name) {
  const a = document.createElement('a');
  a.href = url;
  a.download = name || 'file';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// Download a teacher-uploads file. Uses the cached/pre-generated
// Content-Disposition URL when ready (synchronous click inside the user
// gesture); otherwise prepares it first, then clicks. Returns a promise
// resolving to true when a download was triggered.
async function clickTeacherContentDownload(path, name, btn) {
  const label = btn ? btn.textContent : '';
  const setBtn = (text, busy) => {
    if (!btn) return;
    btn.disabled = !!busy;
    btn.textContent = text;
  };
  const cached = teacherDlCacheEntry(path, name);
  if (cached) {
    anchorDownloadClick(cached.url, name || 'file');
    if (btn) {
      setBtn('Downloaded', false);
      setTimeout(() => { if (btn.textContent === 'Downloaded') setBtn(label || 'Download', false); }, 2000);
    }
    return true;
  }
  setBtn('Preparing...', true);
  const url = await prepareTeacherContentDownload(path, name);
  if (url) {
    anchorDownloadClick(url, name || 'file');
    setBtn('Downloaded', false);
    setTimeout(() => { if (btn && btn.textContent === 'Downloaded') setBtn(label || 'Download', false); }, 2000);
    return true;
  }
  setBtn('Download failed - tap to retry', false);
  showPortalToast('The download link could not be prepared. Please try again.', 'error');
  return false;
}

// Warm the download-URL cache for a file (call on render / hover so the
// click itself never has to wait for a signature).
function prefetchTeacherContentDownload(path, name) {
  prepareTeacherContentDownload(path, name).catch(() => {});
}

function teacherContentFileViewer(path, name) {
  const optsFor = download => async () => {
    if (download) {
      const url = await prepareTeacherContentDownload(path, name);
      if (!url) throw new Error('unavailable');
      return url;
    }
    const r = await getTeacherContentFileUrl(path, 3600);
    if (!r.success) throw new Error(r.message || 'unavailable');
    return r.url;
  };
  return { title: name, name, getUrl: optsFor(false), getDownloadUrl: optsFor(true) };
}

// Assignment "seen" markers (migration_47.assignment_views). The NEW badge
// on the student Assignments page is driven by these; localStorage is only
// an instant cache handled by the page.
async function getAssignmentSeenIds(studentId) {
  try {
    const { data, error } = await sb.from('assignment_views')
      .select('assignment_id')
      .eq('student_id', studentId);
    if (error || !data) return [];
    return data.map(r => String(r.assignment_id));
  } catch (_) {
    return [];
  }
}

async function markAssignmentSeenRemote(studentId, assignmentId) {
  try {
    await sb.from('assignment_views').upsert(
      { assignment_id: assignmentId, student_id: studentId },
      { onConflict: 'assignment_id,student_id', ignoreDuplicates: true }
    );
  } catch (_) { /* table may not exist yet - localStorage cache still applies */ }
}

async function removeTeacherContentFile(path) {
  const { error } = await sb.storage.from(TEACHER_CONTENT_BUCKET).remove([path]);
  if (error) return { success: false, message: error.message };
  return { success: true };
}

// Delete an assignment and everything attached to it. Prefers the
// delete_assignment() RPC (migration_36) which also removes submissions and
// the stored file in one transaction; falls back to a plain row delete for
// assignments with no submissions when the migration has not run yet.
async function deleteAssignmentCascade(assignment) {
  const id = assignment && (assignment.id || assignment.assignmentId);
  if (!id) return { success: false, message: 'Assignment not found.' };
  const { data, error } = await sb.rpc('delete_assignment', { p_id: id });
  if (!error && data && data.success) {
    // The database function cannot delete stored files (Supabase blocks direct
    // storage deletes), so remove the attachment here through the Storage API.
    let fileDeleted = false;
    const path = data.attachment_path || assignment.attachmentPath;
    if (path) {
      const removed = await removeTeacherContentFile(path);
      fileDeleted = !!(removed && removed.success);
    }
    return { success: true, submissionsDeleted: Number(data.submissions_deleted) || 0, fileDeleted };
  }
  const missingRpc = error && /could not find the function|pgrst202|42883/i.test(String(error.message || error.code || ''));
  if (missingRpc) {
    // Pre-migration fallback: only safe when nothing references the assignment.
    const { count } = await sb.from('submissions').select('id', { count: 'exact', head: true })
      .eq('assignment', assignment.title).eq('course', assignment.course);
    if (count) {
      return { success: false, message: 'Run migration_36_assignments_cleanup.sql to enable deleting assignments that have submissions.' };
    }
    const del = await sb.from('assignments').delete().eq('id', id);
    if (del.error) return { success: false, message: del.error.message };
    if (assignment.attachmentPath) await removeTeacherContentFile(assignment.attachmentPath);
    return { success: true, submissionsDeleted: 0, fileDeleted: !!assignment.attachmentPath };
  }
  return { success: false, message: (data && data.message) || (error && error.message) || 'Could not delete the assignment.' };
}

// Archive hides an assignment from students but keeps it (and its
// submissions) for the teacher. status='archived' is filtered by the
// assignments_read RLS policy in migration_36.
async function setAssignmentArchived(assignmentId, archived) {
  const { error } = await sb.from('assignments')
    .update({ status: archived ? 'archived' : 'upcoming' })
    .eq('id', assignmentId);
  return { success: !error, message: error ? error.message : '' };
}

// ---------------------------------------------------------------------
// Admissions: programmes on offer + admission applications
// ---------------------------------------------------------------------
async function getProgrammes() {
  return await getDB('programmes');
}
async function getOpenProgrammes() {
  return (await getProgrammes()).filter(p => p.status !== 'closed');
}
async function getAdmissionApplications() {
  return await getDB('admissions');
}

async function approveAdmissionApplication(applicationId) {
  const { data: application, error: fetchErr } = await sb.from('admissions').select('*').eq('id', applicationId).single();
  if (fetchErr || !application) return { success: false, message: 'Application not found' };
  if (application.status === 'approved') return { success: false, message: 'This application has already been approved' };

  // Fill in the student's grade/curriculum now that they're accepted
  // (their account already exists - they self-registered when applying).
  if (application.student_id) {
    await sb.from('profiles').update({ grade: application.level, curriculum: application.curriculum }).eq('id', application.student_id);
  }

  let feeProgrammeId = application.programme_id || null;
  if (!feeProgrammeId) {
    const matched = matchProgrammeForApplication(rowToCamel(application), await getProgrammes());
    if (matched) feeProgrammeId = matched.id;
  }

  const { data: updated, error } = await sb.from('admissions')
    .update({
      status: 'approved',
      reviewed_at: new Date().toISOString(),
      // Remember which programme's fee applies (the simple form doesn't set one)
      ...(feeProgrammeId && !application.programme_id ? { programme_id: feeProgrammeId } : {})
    })
    .eq('id', applicationId).select().single();
  if (error) return { success: false, message: error.message };

  return { success: true, application: rowToCamel(updated) };
}

async function rejectAdmissionApplication(applicationId, reason) {
  const { data, error } = await sb.from('admissions')
    .update({ status: 'rejected', admin_note: reason || '', reviewed_at: new Date().toISOString() })
    .eq('id', applicationId).select().single();
  if (error) return { success: false, message: error.message };
  return { success: true, application: rowToCamel(data) };
}

async function requestMoreDocsForApplication(applicationId, note) {
  const { data, error } = await sb.from('admissions')
    .update({ status: 'more_info', admin_note: note || '', reviewed_at: new Date().toISOString() })
    .eq('id', applicationId).select().single();
  if (error) return { success: false, message: error.message };
  return { success: true, application: rowToCamel(data) };
}

// Look up whatever admission application(s) belong to the given email -
// used on the student side to show "your application is still pending".
async function getMyAdmissionApplications(email) {
  const { data, error } = await sb.from('admissions').select('*').eq('email', email);
  if (error) { console.error(error); return []; }
  return data.map(rowToCamel);
}

// ---------------------------------------------------------------------
// Teacher job applications: certificate courses + applications from
// prospective teachers wanting to teach one of those courses.
// ---------------------------------------------------------------------
async function getCertCourses() {
  return await getDB('cert_courses');
}
async function getOpenCertCourses() {
  return (await getCertCourses()).filter(c => c.status !== 'closed');
}

async function submitTeacherApplication({ name, email, phone, certCourseId, certCourseIds, teachingLevels, qualifications, notes }) {
  const certCourses = await getCertCourses();
  const certCourse = certCourses.find(c => c.id === certCourseId) || certCourses.find(c => c.id === (certCourseIds || [])[0]);
  const application = {
    id: generateJobApplicationRef(),
    name,
    email,
    phone,
    certCourseId: certCourseId || (certCourseIds || [])[0] || null,
    certCourseIds: certCourseIds || (certCourseId ? [certCourseId] : []),
    teachingLevels: teachingLevels || null,
    certCourseName: certCourse ? certCourse.name : 'Not specified',
    curriculum: certCourse ? certCourse.curriculum : '',
    qualifications: qualifications || '',
    notes: notes || '',
    status: 'pending'
  };
  const { data, error } = await sb.from('teacher_applications').insert(rowToSnake(application)).select().single();
  if (error) { console.error(error); return application; }
  return rowToCamel(data);
}

// Public tracking lookup for teacher applicants. Needs the reference AND the email used to apply.
async function trackTeacherApplication(ref, email) {
  const { data, error } = await sb.rpc('track_teacher_application', { p_ref: ref, p_email: email });
  if (error) return { success: false, message: error.message };
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) return { success: false, notFound: true };
  return { success: true, application: rowToCamel(row) };
}

async function getTeacherApplications() {
  return await getDB('teacher_applications');
}

// ---------------------------------------------------------------------
// Teacher interview form (migration_56). Candidates reach everything
// through security-definer RPCs that check ref + email; admins read the
// table directly (RLS: people/ceo/full scopes) and use the admin RPCs.
// ---------------------------------------------------------------------

async function getInterviewAssessments() {
  try {
    const { data, error } = await sb.from('interview_assessments').select('*');
    if (error) return [];
    return (data || []).map(rowToCamel);
  } catch (_) {
    return [];
  }
}

async function interviewLookup(ref, email) {
  const { data, error } = await sb.rpc('interview_lookup', { p_ref: ref, p_email: email });
  if (error) return { success: false, message: error.message };
  return data || { success: false };
}

async function interviewStart(ref, email) {
  const { data, error } = await sb.rpc('interview_start', { p_ref: ref, p_email: email });
  if (error) return { success: false, message: error.message };
  return data || { success: false };
}

async function interviewSaveAnswers(ref, email, answers) {
  const { data, error } = await sb.rpc('interview_save', { p_ref: ref, p_email: email, p_answers: answers });
  if (error) return { success: false, message: error.message };
  return data || { success: false };
}

// keepalive fetch straight to PostgREST so the leave is recorded even when
// the page is being frozen/closed (visibilitychange hidden / pagehide).
async function interviewRecordLeaveKeepalive(ref, email) {
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/rpc/interview_record_leave`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${SUPABASE_ANON_KEY}`
      },
      body: JSON.stringify({ p_ref: ref, p_email: email }),
      keepalive: true
    });
  } catch (_) { /* best effort - the next lookup/save reconciles state */ }
}

async function interviewRecordLeave(ref, email) {
  const { data, error } = await sb.rpc('interview_record_leave', { p_ref: ref, p_email: email });
  if (error) return { success: false, message: error.message };
  return data || { success: false };
}

async function interviewRecordPaste(ref, email) {
  const { data, error } = await sb.rpc('interview_record_paste', { p_ref: ref, p_email: email });
  if (error) return { success: false, message: error.message };
  return data || { success: false };
}

async function interviewSubmit(ref, email, reason, answers) {
  const { data, error } = await sb.rpc('interview_submit', {
    p_ref: ref, p_email: email, p_reason: reason || 'manual', p_answers: answers || null
  });
  if (error) return { success: false, message: error.message };
  return data || { success: false };
}

async function interviewMarkEmailSent(ref, email) {
  const { data, error } = await sb.rpc('interview_mark_email_sent', { p_ref: ref, p_email: email });
  if (error) return { success: false, message: error.message };
  return data || { success: false };
}

async function adminOpenInterviewForm(applicationId) {
  const { data, error } = await sb.rpc('admin_open_interview_form', { p_application_id: applicationId });
  if (error) return { success: false, message: error.message };
  return data || { success: false };
}

async function adminSaveInterviewMarks(assessmentId, scores, notes, safeguarding, safeguardingNote) {
  const { data, error } = await sb.rpc('admin_save_interview_marks', {
    p_assessment_id: assessmentId,
    p_scores: scores || {},
    p_notes: notes || null,
    p_safeguarding: !!safeguarding,
    p_safeguarding_note: safeguardingNote || null
  });
  if (error) return { success: false, message: error.message };
  return data || { success: false };
}

async function adminMarkInterviewEmailsSent(assessmentId) {
  const { data, error } = await sb.rpc('admin_mark_interview_emails_sent', { p_assessment_id: assessmentId });
  if (error) return { success: false, message: error.message };
  return data || { success: false };
}

async function adminFinalizeExpiredInterviews() {
  const { data, error } = await sb.rpc('admin_finalize_expired_interviews');
  if (error) return { success: false, finalized: 0 };
  return data || { success: false, finalized: 0 };
}

// Two-stage interview flow (migration_57): send/resend the written form with
// a submit-by cutoff, stamp the Email 1 send, and schedule the stage-2
// one-on-one once the written attempt is submitted.
async function adminSendInterviewForm(applicationId, submitByIso, note, ceoNote, demoLesson) {
  const dl = demoLesson || null;
  const { data, error } = await sb.rpc('admin_send_interview_form', {
    p_application_id: applicationId,
    p_submit_by: submitByIso,
    p_note: note || null,
    p_ceo_note: ceoNote || null,
    p_demo_subject: dl ? dl.subject : null,
    p_demo_topic: dl ? dl.topic : null
  });
  if (error) return { success: false, message: error.message };
  return data || { success: false };
}

// Demo-lesson topics for the written-interview invite (migration_62).
// RLS limits SELECT to the scopes that can send interview forms
// (full / people / ceo); returns [] when the table does not exist yet.
async function getDemoLessonTopics() {
  try {
    const { data, error } = await sb.from('demo_lesson_topics')
      .select('subject, topic, aliases, sort_order')
      .order('sort_order', { ascending: true })
      .order('subject', { ascending: true });
    if (error) return [];
    return (data || []).map(row => ({
      subject: row.subject, topic: row.topic,
      aliases: Array.isArray(row.aliases) ? row.aliases : [],
      sortOrder: row.sort_order
    }));
  } catch (_) {
    return [];
  }
}

// Correct a stored applicant email (migration_65). Owner/people admins
// only; the RPC validates format + typo rules and logs a masked
// old/new pair to security_events.
async function adminUpdateApplicantEmail(applicationId, newEmail) {
  const { data, error } = await sb.rpc('admin_update_applicant_email', {
    p_application_id: applicationId,
    p_new_email: newEmail
  });
  if (error) return { success: false, message: error.message };
  return data || { success: false };
}

// Latest email-provider delivery event for an address (delivered /
// bounced / complained), written by the resend-webhook Edge Function.
// Returns null when there is no event or the table is not migrated yet.
async function getLatestEmailDelivery(email) {
  const addr = String(email || '').trim().toLowerCase();
  if (!addr) return null;
  try {
    const { data, error } = await sb.from('email_delivery_events')
      .select('email, email_id, event, detail, created_at')
      .ilike('email', addr)
      .order('created_at', { ascending: false })
      .limit(1);
    if (error || !data || !data.length) return null;
    return {
      email: data[0].email,
      emailId: data[0].email_id,
      event: data[0].event,
      detail: data[0].detail || null,
      createdAt: data[0].created_at
    };
  } catch (_) {
    return null;
  }
}

async function adminMarkInviteEmailSent(applicationId) {
  const { data, error } = await sb.rpc('admin_mark_invite_email_sent', { p_application_id: applicationId });
  if (error) return { success: false, message: error.message };
  return data || { success: false };
}

async function adminScheduleOneOnOne(applicationId, interviewAtIso, meetingLink, details) {
  const { data, error } = await sb.rpc('admin_schedule_one_on_one', {
    p_application_id: applicationId,
    p_interview_at: interviewAtIso,
    p_meeting_link: meetingLink || null,
    p_details: details || null
  });
  if (error) return { success: false, message: error.message };
  return data || { success: false };
}

// CEO portal (migration_53): schedule the interview + demo directly for a
// recommended applicant - sets status 'interview', interview_at and the
// recommendation row's ceo_status 'interview' in one step. Used when the
// written-interview stage is switched off (js/feature-flags.js).
async function ceoScheduleInterview(applicationId, interviewAtIso, details, meetingLink, note) {
  const { data, error } = await sb.rpc('ceo_schedule_interview', {
    p_application_id: applicationId,
    p_interview_at: interviewAtIso,
    p_details: details || '',
    p_meeting_link: meetingLink || null,
    p_note: note || null
  });
  if (error) return { success: false, message: error.message };
  return data || { success: false };
}

// "Replied with documents": the applicant answered a "more info" request
// (status is back to 'pending') and the admin has not opened the application
// since. Shared by the bell, the admin dashboard and teachers.html so the
// counts always agree. Works before migration_35_replied_flag.sql runs by
// falling back to the admin_note/reviewed_at heuristic (the seen flag then
// simply cannot be cleared).
function isTeacherApplicationReplied(app) {
  if (!app || app.status !== 'pending') return false;
  let respondedAt = app.lastInfoResponseAt ? new Date(app.lastInfoResponseAt).getTime() : 0;
  if (!respondedAt && Number(app.infoResponseCount) > 0 && /documents received/i.test(String(app.adminNote || ''))) {
    respondedAt = app.reviewedAt ? new Date(app.reviewedAt).getTime() : Date.now();
  }
  if (!respondedAt) return false;
  const seenAt = app.repliedSeenAt ? new Date(app.repliedSeenAt).getTime() : 0;
  if (seenAt && seenAt >= respondedAt) return false;
  const requestedAt = app.lastInfoRequestAt ? new Date(app.lastInfoRequestAt).getTime() : 0;
  if (requestedAt && respondedAt <= requestedAt) return false;
  return true;
}

// Documents uploaded in the latest reply: tagged 'at' by
// respond_to_more_info/adminAttachApplicationDocument. Falls back to the
// last infoResponseCount documents for replies recorded before tagging.
function teacherApplicationNewDocuments(app) {
  const docs = Array.isArray(app && app.documents) ? app.documents : [];
  const requestedAt = app && app.lastInfoRequestAt ? new Date(app.lastInfoRequestAt).getTime() : 0;
  const tagged = docs.filter(d => d && d.at && (!requestedAt || new Date(d.at).getTime() >= requestedAt));
  if (tagged.length) return tagged;
  const n = Math.max(1, Number(app && app.infoResponseCount) || 1);
  return docs.slice(-n);
}

// Admin opened a replied application: stamp replied_seen_at so it stops
// counting as "replied". Silently does nothing if migration_35 has not run.
async function adminMarkTeacherApplicationRepliedSeen(applicationId) {
  const { error } = await sb.from('teacher_applications')
    .update({ replied_seen_at: new Date().toISOString() })
    .eq('id', applicationId);
  return { success: !error };
}

// Wait list (migration_49). .select() so an update blocked by RLS (0 rows)
// is reported as a failure instead of silently succeeding.
async function setTeacherApplicationWaitlist(applicationId, on) {
  const { data, error } = await sb.from('teacher_applications')
    .update({ waitlisted_at: on ? new Date().toISOString() : null })
    .eq('id', applicationId)
    .select('id');
  if (error) return { success: false, message: error.message };
  if (!data || !data.length) return { success: false, message: 'You do not have permission to change this application.' };
  return { success: true };
}

// Admin "Recommend" action: stamps recommended_at / recommended_by on the
// application (migration_40). Does NOT change the application status, and the
// admin's note is deliberately NOT stored - it goes in the email only,
// because applicants can read their own row. RLS already restricts updates on
// teacher_applications to admins (teacher_apps_admin_all), so this cannot be
// run by applicants.
async function markTeacherApplicationRecommended(applicationId, admin) {
  const { error } = await sb.from('teacher_applications')
    .update({
      recommended_at: new Date().toISOString(),
      recommended_by: admin && admin.id ? admin.id : null
    })
    .eq('id', applicationId);
  if (error) return { success: false, message: error.message };
  return { success: true };
}

// ---------------------------------------------------------------------
// CEO applicant recommendations (migration_48). The admissions team
// recommends a teacher application to the CEO; the CEO reviews it on
// admin/recommended.html and records shortlisted/interview/declined.
// ---------------------------------------------------------------------
async function getTeacherApplicationRecommendations() {
  try {
    const { data, error } = await sb.from('teacher_application_recommendations').select('*');
    if (error) return [];
    return (data || []).map(rowToCamel);
  } catch (_) {
    return [];
  }
}

// Admissions side: create or update the recommendation (note is editable;
// the CEO decision columns are trigger-protected in the database).
async function upsertTeacherApplicationRecommendation(applicationId, user, note) {
  const { data: existing } = await sb.from('teacher_application_recommendations')
    .select('id').eq('application_id', applicationId).maybeSingle();
  if (existing) {
    const { error } = await sb.from('teacher_application_recommendations')
      .update({ note: note || null })
      .eq('id', existing.id);
    if (error) return { success: false, message: error.message };
    return { success: true };
  }
  const { error } = await sb.from('teacher_application_recommendations')
    .insert({ application_id: applicationId, recommended_by: user && user.id, note: note || null });
  if (error) return { success: false, message: error.message };
  return { success: true };
}

// CEO side: record the verdict. decided_by/at are stamped here; the DB
// trigger rejects this for anyone who is not 'ceo' or 'full'.
async function setTeacherApplicationCeoDecision(applicationId, status, note, user) {
  const { error } = await sb.from('teacher_application_recommendations')
    .update({
      ceo_status: status,
      ceo_note: note || null,
      decided_by: user && user.id,
      decided_at: new Date().toISOString()
    })
    .eq('application_id', applicationId);
  if (error) return { success: false, message: error.message };
  return { success: true };
}

// Shared timestamp formatting for application lists: viewer's local time,
// 24-hour clock, year only when it is not the current year.
// e.g. "6 Dec 2026, 17:00" or "6 Dec, 17:00".
function ckhFormatDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const opts = { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return d.toLocaleString('en-GB', opts);
}

// Short relative hint for title/tooltip attributes: "just now", "5 minutes
// ago", "3 hours ago", "2 days ago", else the formatted date.
function ckhRelativeTime(iso) {
  if (!iso) return '';
  const then = new Date(iso).getTime();
  if (isNaN(then)) return '';
  const diff = Date.now() - then;
  const abs = Math.abs(diff);
  const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  if (abs < 60e3) return 'just now';
  if (abs < 3600e3) return rtf.format(-Math.round(diff / 60e3), 'minute');
  if (abs < 86400e3) return rtf.format(-Math.round(diff / 3600e3), 'hour');
  if (abs < 7 * 86400e3) return rtf.format(-Math.round(diff / 86400e3), 'day');
  return ckhFormatDateTime(iso);
}

// Small grey "Received …" line markup shared by the admin table/cards, the
// teacher's My Applications, the tracking page and interview cards.
// `cls` lets a page tweak the style; title carries the relative hint.
function appReceivedHtml(iso, cls) {
  const when = ckhFormatDateTime(iso);
  if (!when) return '';
  const rel = ckhRelativeTime(iso);
  return `<div class="${cls || 'app-when'}" title="${escapeHtml(rel)}">Received ${escapeHtml(when)}</div>`;
}

// Same for the reply timestamp, labelled "Replied …".
function appRepliedHtml(iso, cls) {
  const when = ckhFormatDateTime(iso);
  if (!when) return '';
  const rel = ckhRelativeTime(iso);
  return `<div class="${cls || 'app-when'}" title="${escapeHtml(rel)}">Replied ${escapeHtml(when)}</div>`;
}

// Admin approval creates/reuses the teacher account and schedules the
// applied-for vacancy before marking the application approved.
async function approveTeacherApplication(applicationId) {
  const { data: application, error: fetchErr } = await sb.from('teacher_applications').select('*').eq('id', applicationId).single();
  if (fetchErr || !application) return { success: false, message: 'Application not found' };
  if (application.status === 'approved') return { success: false, message: 'This application has already been approved' };

  const vacancyIds = [...new Set((application.cert_course_ids || []).filter(Boolean))];
  if (!vacancyIds.length && application.cert_course_id) vacancyIds.push(application.cert_course_id);
  if (!vacancyIds.length) return { success: false, message: 'This application is not linked to any Open Vacancies.' };

  const { data: vacancies, error: vacancyError } = await sb.from('cert_courses').select('id,name,curriculum').in('id', vacancyIds);
  if (vacancyError || !vacancies || vacancies.length !== vacancyIds.length) {
    return { success: false, message: 'One or more selected vacancies could not be found. Review the application before approving.' };
  }
  const subjectNames = [...new Set(vacancies.map(v => v.name))];
  const { data: existingTeacher, error: teacherLookupError } = await sb.from('profiles')
    .select('*').eq('email', String(application.email || '').trim().toLowerCase()).eq('role', 'teacher').maybeSingle();
  if (teacherLookupError) return { success: false, message: teacherLookupError.message };

  let teacher = existingTeacher ? rowToCamel(existingTeacher) : null;
  let accountResult = null;
  const accountCreated = !teacher;
  if (accountCreated) {
    accountResult = await createTeacherAccount({ name: application.name, email: application.email, phone: application.phone, subjects: subjectNames });
    if (!accountResult.success) return accountResult;
    teacher = accountResult.user;
  }
  if (!teacher || !teacher.id) return { success: false, message: 'The teacher account could not be loaded.' };

  const mergedSubjects = [...new Set([...(teacher.subjects || []), ...subjectNames])];
  const { error: subjectUpdateError } = await sb.from('profiles').update({ subjects: mergedSubjects }).eq('id', teacher.id);
  if (subjectUpdateError) return { success: false, message: `Teacher account is ready, but subjects could not be saved: ${subjectUpdateError.message}`, user: teacher, accountCreated };

  // Carry the position type the applicant chose onto the teacher profile so
  // the admin portal can show full-time vs part-time. Best-effort: ignored
  // when migration_35 has not been run yet.
  if (['full-time', 'part-time'].includes(application.employment_type)) {
    await sb.from('profiles').update({ employment_type: application.employment_type }).eq('id', teacher.id);
  }

  const allocations = [];
  for (const vacancyId of vacancyIds) {
    const { data: allocation, error: allocationError } = await sb.rpc('allocate_teacher_vacancy', { p_teacher_id: teacher.id, p_vacancy_id: vacancyId });
    if (allocationError) return {
      success: false,
      message: `Teacher account is ready, but scheduling ${vacancies.find(v => v.id === vacancyId)?.name || 'a selected subject'} failed: ${allocationError.message}`,
      user: teacher, accountCreated, tempPassword: accountResult && accountResult.tempPassword, allocations
    };
    allocations.push(allocation);
  }

  // Fill each created course's grade from the levels the teacher picked -
  // but only when there is exactly one level, because courses.grade is
  // matched against a single student grade and a joined list would break
  // automatic enrolment. Multi-level picks stay on the application only.
  try {
    const levelsMap = application.teaching_levels && typeof application.teaching_levels === 'object' ? application.teaching_levels : {};
    const { data: levelCourses } = await sb.from('courses').select('id,vacancy_id').eq('teacher_id', teacher.id).in('vacancy_id', vacancyIds);
    for (const course of levelCourses || []) {
      const picked = levelsMap[String(course.vacancy_id)];
      if (Array.isArray(picked) && picked.length === 1 && picked[0]) {
        await sb.from('courses').update({ grade: String(picked[0]) }).eq('id', course.id);
      }
    }
  } catch (_) { /* grade fill is best-effort; levels remain on the application */ }

  const { data: updatedApplication, error: updateError } = await sb.from('teacher_applications')
    .update({ status: 'approved', reviewed_at: new Date().toISOString() }).eq('id', applicationId).select().single();
  if (updateError) return {
    success: false, message: `The teacher was scheduled, but the application status could not be updated: ${updateError.message}`,
    user: teacher, accountCreated, tempPassword: accountResult && accountResult.tempPassword, allocations
  };

  return { success: true, user: teacher, accountCreated, tempPassword: accountResult && accountResult.tempPassword,
    whatsappLink: accountResult && accountResult.whatsappLink, allocations, application: rowToCamel(updatedApplication) };
}

async function rejectTeacherApplication(applicationId, reason) {
  const { data, error } = await sb.from('teacher_applications')
    .update({ status: 'rejected', admin_note: reason || '', reviewed_at: new Date().toISOString() })
    .eq('id', applicationId).select().single();
  if (error) return { success: false, message: error.message };
  return { success: true, application: rowToCamel(data) };
}

// The interview meeting link stored on an application: the interview_link
// column once migration_31 is run, otherwise the "Meeting link: <url>"
// fallback line kept inside interview_details.
function getApplicationInterviewLink(application) {
  if (!application) return '';
  if (application.interviewLink) return String(application.interviewLink);
  const match = String(application.interviewDetails || '').match(/Meeting link:\s*(https?:\/\/\S+)/i);
  return match ? match[1] : '';
}

// Moves a teacher application to the "Interview & Demo" stage and records when it is.
// meetingLink is optional; until migration_31 adds teacher_applications.interview_link
// it is kept inside interview_details so nothing breaks before the migration runs.
async function inviteTeacherApplicationToInterview(applicationId, interviewAt, details, meetingLink) {
  const when = new Date(interviewAt);
  if (isNaN(when.getTime())) return { success: false, message: 'Choose a valid interview date and time.' };
  const link = String(meetingLink || '').trim() || null;
  const base = {
    status: 'interview',
    interview_at: when.toISOString(),
    interview_details: details || '',
    reviewed_at: new Date().toISOString()
  };
  let { data, error } = await sb.from('teacher_applications')
    .update({ ...base, interview_link: link }).eq('id', applicationId).select().single();
  if (error && /interview_link/i.test(error.message || '')) {
    // The interview_link column does not exist yet (migration_31 not run):
    // retry without it, folding the link into interview_details instead.
    const fallbackDetails = link
      ? (details ? `${details}\nMeeting link: ${link}` : `Meeting link: ${link}`)
      : (details || '');
    ({ data, error } = await sb.from('teacher_applications')
      .update({ ...base, interview_details: fallbackDetails }).eq('id', applicationId).select().single());
  }
  if (error) return { success: false, message: error.message };
  return { success: true, application: rowToCamel(data) };
}

// Mark a scheduled interview as done (or undo it). The interviews page treats
// it as done only while interview_done_at >= interview_at, so rescheduling to a
// later time reopens it without clearing this column. (migration_71)
async function setInterviewDone(applicationId, done) {
  const { data, error } = await sb.from('teacher_applications')
    .update({ interview_done_at: done ? new Date().toISOString() : null })
    .eq('id', applicationId).select('id');
  if (error) return { success: false, message: error.message };
  if (!data || !data.length) return { success: false, message: 'You do not have permission to update this application.' };
  return { success: true };
}

async function requestMoreInfoForTeacherApplication(applicationId, note) {
  // Fetch first so the note can be appended to admin_note_history and the
  // request counter bumped (the admin bell counts responses vs requests).
  const { data: existing, error: fetchErr } = await sb.from('teacher_applications')
    .select('id,admin_note_history,info_request_count').eq('id', applicationId).single();
  if (fetchErr) return { success: false, message: fetchErr.message };
  const history = Array.isArray(existing && existing.admin_note_history) ? existing.admin_note_history.slice() : [];
  history.push({ at: new Date().toISOString(), by: 'admin', note: note || '' });
  const baseUpdate = {
    status: 'more_info',
    admin_note: note || '',
    admin_note_history: history.slice(-20),
    info_request_count: (Number(existing && existing.info_request_count) || 0) + 1,
    reviewed_at: new Date().toISOString()
  };
  // migration_35_replied_flag columns: stamp the request time and clear any
  // seen flag; if the migration has not run yet, retry without them.
  let { data, error } = await sb.from('teacher_applications')
    .update({ ...baseUpdate, last_info_request_at: new Date().toISOString(), replied_seen_at: null })
    .eq('id', applicationId).select().single();
  if (error && /last_info_request_at|replied_seen_at/i.test(error.message || '')) {
    ({ data, error } = await sb.from('teacher_applications')
      .update(baseUpdate).eq('id', applicationId).select().single());
  }
  if (error) return { success: false, message: error.message };
  return { success: true, application: rowToCamel(data) };
}

// Applicant-facing reply to a "more info" request (track-application.html and
// the teacher vacancies page). The RPC verifies ref + email, appends the
// uploaded documents and moves the application back to 'pending'.
async function respondToMoreInfoRequest(ref, email, documents) {
  const { data, error } = await sb.rpc('respond_to_more_info', {
    p_ref: ref,
    p_email: email,
    p_documents: documents || []
  });
  if (error) return { success: false, message: error.message };
  const row = Array.isArray(data) ? data[0] : data;
  return { success: true, application: row ? rowToCamel(row) : null };
}

// ---------------------------------------------------------------------
// Admission deposit: payment details + per-programme fee structure
// ---------------------------------------------------------------------

// Used only if the payment_settings table is missing/unreachable, so
// students still see how to pay. Admins edit the real values on the
// Finance page (stored in payment_settings).
const DEFAULT_PAYMENT_DETAILS = {
  bankName: 'KCB Bank',
  paybill: '522522',
  accountNumber: '1223531368',
  accountName: '',
  notes: 'Keep your M-Pesa confirmation message as proof of payment. This notice clears once the school confirms your deposit.'
};

// PayPal address for students who prefer to pay the deposit via PayPal.
const DEFAULT_PAYPAL_EMAIL = 'ikwaracaleb089@gmail.com';

async function getPaymentSettings() {
  const { data, error } = await sb.from('payment_settings').select('*').eq('id', 1).maybeSingle();
  if (error || !data) return { ...DEFAULT_PAYMENT_DETAILS };
  return rowToCamel(data);
}

async function savePaymentSettings(details) {
  const row = {
    id: 1,
    bank_name: details.bankName || null,
    paybill: details.paybill || null,
    account_number: details.accountNumber || null,
    account_name: details.accountName || null,
    notes: details.notes || null,
    updated_at: new Date().toISOString()
  };
  const { error } = await sb.from('payment_settings').upsert(row, { onConflict: 'id' });
  if (error) return { success: false, message: error.message };
  return { success: true };
}

// All programme fee rows (programmeId, annualFee, depositPercent).
async function getProgrammeFees() {
  const { data, error } = await sb.from('programme_fees').select('*');
  if (error) { console.error('getProgrammeFees error:', error.message); return []; }
  return (data || []).map(rowToCamel);
}

async function saveProgrammeFee(programmeId, annualFeeUsd, depositPercent) {
  const usd = Number(annualFeeUsd) || 0;
  const { error } = await sb.from('programme_fees').upsert({
    programme_id: programmeId,
    annual_fee_usd: usd,
    annual_fee: Math.round(usd * 129), // legacy KES mirror (migration_70)
    deposit_percent: Number(depositPercent),
    updated_at: new Date().toISOString()
  }, { onConflict: 'programme_id' });
  if (error) return { success: false, message: error.message };
  return { success: true };
}

async function getCurriculumTermFees() {
  const { data, error } = await sb.from('curriculum_term_fees').select('*');
  if (error) { console.error('getCurriculumTermFees error:', error.message); return []; }
  return (data || []).map(rowToCamel);
}

// annual_fee_usd holds the ANNUAL fee in USD (migration_70); term_fee_kes is
// the legacy KES mirror. Each semester is half of the annual fee.
async function saveCurriculumTermFee(curriculumKey, keyStage, annualFeeUsd, depositPercent, lessonsPerTerm) {
  const usd = Number(annualFeeUsd) || 0;
  const { error } = await sb.from('curriculum_term_fees').upsert({
    curriculum_key: curriculumKey, key_stage: keyStage, annual_fee_usd: usd,
    term_fee_kes: Math.round(usd * 129),
    deposit_percent: Number(depositPercent), lessons_per_term: lessonsPerTerm == null || lessonsPerTerm === '' ? 60 : Number(lessonsPerTerm),
    updated_at: new Date().toISOString()
  }, { onConflict: 'curriculum_key,key_stage' });
  return error ? { success: false, message: error.message } : { success: true };
}

function curriculumFeeKey(application) {
  const label = `${application && application.curriculum || ''} ${application && application.programmeName || ''}`.toLowerCase();
  if (/\bcbc\b|\bcbe\b|competency/.test(label)) return 'cbc';
  if (/international baccalaureate|\bib\b/.test(label)) return 'ib';
  if (/american|\bus curriculum\b|\busd\b/.test(label)) return 'american';
  if (/pearson|edexcel/.test(label)) return 'pearson';
  if (/cambridge|igcse/.test(label)) return 'cambridge';
  if (/coding|programming|computer science/.test(label)) return 'coding';
  return null;
}

function keyStageForApplication(application) {
  const label = `${application && application.level || ''} ${application && application.programmeName || ''}`;
  const explicit = label.match(/\bKS\s*([1-5])\b/i);
  if (explicit) return `KS${explicit[1]}`;
  const yearMatch = label.match(/\b(?:year|grade|class)\s*(\d{1,2})\b/i) || label.match(/\b(1[0-3]|[1-9])\b/);
  const year = yearMatch ? Number(yearMatch[1]) : null;
  if (!year || year < 1 || year > 13) return null;
  return year <= 2 ? 'KS1' : year <= 6 ? 'KS2' : year <= 9 ? 'KS3' : year <= 11 ? 'KS4' : 'KS5';
}

// Coding applicants pick Beginner / Intermediate / Advanced instead of a
// year/grade; those are the "key stages" used for Coding fee lookups.
function codingStageForLevel(level) {
  const v = String(level || '').toLowerCase();
  if (/beginner|starter|intro/.test(v)) return 'Beginner';
  if (/advanced|expert/.test(v)) return 'Advanced';
  if (/intermediate/.test(v)) return 'Intermediate';
  return null;
}

// Coding has five priced programmes. Robotics & Coding and Python Programming
// are separate fee plans the admin can assign (stored as programme_id on the
// student's approved admission); Beginner/Intermediate/Advanced come from the
// level picked on the application form. An assigned programme wins over the
// level because the admin chose it deliberately.
const CODING_STAGE_MATCHERS = [
  { re: /robotics/, stage: 'Robotics & Coding' },
  { re: /python/, stage: 'Python Programming' },
  { re: /beginner|starter|intro/, stage: 'Beginner' },
  { re: /intermediate/, stage: 'Intermediate' },
  { re: /advanced|expert/, stage: 'Advanced' }
];

async function codingStageForApplication(application) {
  if (!application) return null;
  let programmeName = '';
  if (application.programmeId) {
    const programmes = await getProgrammes();
    const programme = programmes.find(p => p.id === application.programmeId);
    if (programme) programmeName = programme.name || '';
  }
  const text = `${programmeName} ${application.programmeName || ''} ${application.level || ''}`.toLowerCase();
  for (const { re, stage } of CODING_STAGE_MATCHERS) {
    if (re.test(text)) return stage;
  }
  return codingStageForLevel(application.level);
}

async function getCurriculumTermFeeForApplication(application) {
  const curriculumKey = curriculumFeeKey(application);
  const keyStage = curriculumKey === 'coding'
    ? await codingStageForApplication(application)
    : keyStageForApplication(application);
  if (!curriculumKey || !keyStage) return null;
  const fees = await getCurriculumTermFees();
  return fees.find(fee => fee.curriculumKey === curriculumKey && fee.keyStage === keyStage) || null;
}

function isSchoolSemesterEnded(academicYearStart, semester) {
  const endDate = semester === 'fall' ? `${Number(academicYearStart) + 1}-01-31` : `${Number(academicYearStart) + 1}-06-30`;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}` > endDate;
}

// ---------------------------------------------------------------------
// Tuition is paid per session, in packs of five lessons (CKH_Fee_Structure.pdf).
// A pack costs 5 x the session rate for the student's Key Stage, and the rate depends
// on the type of session: small group or one-on-one. Rates are in USD; KES is worked
// out in the database (KES 129 = USD 1). Each lesson is used up when the teacher marks
// the student present.
// ---------------------------------------------------------------------
const TUITION_PACK_LESSONS = 5;
const TUITION_SESSION_TYPES = { group: 'Small group', one_on_one: 'One-on-one' };

async function getTuitionSessionRates() {
  const { data, error } = await sb.from('tuition_session_rates').select('*');
  if (error) { console.error('getTuitionSessionRates error:', error.message); return []; }
  return (data || []).map(rowToCamel);
}

async function saveTuitionSessionRate(keyStage, sessionType, rateUsd) {
  const { error } = await sb.from('tuition_session_rates').upsert({
    key_stage: keyStage, session_type: sessionType, rate_usd: Number(rateUsd) || 0, updated_at: new Date().toISOString()
  }, { onConflict: 'key_stage,session_type' });
  return error ? { success: false, message: error.message } : { success: true };
}

function formatUsd(n) { return '$' + Number(n || 0).toLocaleString('en-US'); }

// What a tuition student pays for the next five lessons. `semesterPackages` is the list of
// packs already paid this semester (used for the counts shown to the student and the admin).
async function getTuitionPrepaymentQuote(application, semesterPackages = [], academicYearStart = null, semester = null) {
  const keyStage = curriculumFeeKey(application) === 'coding'
    ? await codingStageForApplication(application)
    : keyStageForApplication(application);
  if (!keyStage) return { hasFee: false, message: 'We could not work out the Key Stage from the year or grade on this application.' };
  const rates = (await getTuitionSessionRates()).filter(rate => rate.keyStage === keyStage);
  const types = {};
  rates.forEach(rate => {
    const usd = Number(rate.rateUsd) || 0;
    const kes = Number(rate.rateKes) || 0;
    if (usd > 0) types[rate.sessionType] = { sessionUsd: usd, sessionKes: kes, packUsd: usd * TUITION_PACK_LESSONS, packKes: kes * TUITION_PACK_LESSONS };
  });
  if (!Object.keys(types).length) return { hasFee: false, keyStage, message: 'The school has not set the tuition session rates for this Key Stage yet.' };
  const paidPackages = (semesterPackages || []).filter(item => item && item.status !== 'void');
  return {
    hasFee: true, keyStage, types, packLessons: TUITION_PACK_LESSONS,
    packagesPurchased: paidPackages.length,
    amountPaid: paidPackages.reduce((sum, item) => sum + (Number(item.amount) || 0), 0),
    semesterEnded: academicYearStart != null && !!semester ? isSchoolSemesterEnded(academicYearStart, semester) : false
  };
}

// Deposit due = annual fee x deposit %, rounded to a whole shilling.
function calcDeposit(annualFee, depositPercent) {
  return Math.round((Number(annualFee) || 0) * (Number(depositPercent) || 0) / 100);
}

// ---------------------------------------------------------------------
// Which programme (and so which fee) does an application belong to?
// The simple application form records a curriculum (Cambridge IGCSE, Pearson
// Edexcel, IB, CBC, Other) and a year/grade, but no programme_id, so the fee
// would never be found. This picks the matching programme from those two
// answers. Returns null when it can't tell (e.g. curriculum "Other").
// ---------------------------------------------------------------------
function matchProgrammeForApplication(application, programmes) {
  if (!application || !programmes || !programmes.length) return null;
  if (application.programmeId) {
    const direct = programmes.find(p => p.id === application.programmeId);
    if (direct) return direct;
  }
  const cur = String(application.curriculum || '').toLowerCase();
  const m = String(application.level || '').match(/(\d{1,2})/);
  const year = m ? parseInt(m[1], 10) : null;
  const isIB = cur === 'ib' || cur.includes('baccalaureate');
  const curriculumOf = p => String(p.curriculum || '').toLowerCase();

  let candidates = [];
  if (cur === 'cbc' || cur.includes('competency')) candidates = programmes.filter(p => curriculumOf(p).includes('competency'));
  else if (isIB) candidates = programmes.filter(p => curriculumOf(p).includes('baccalaureate'));
  else if (cur.includes('edexcel') || cur.includes('pearson')) candidates = programmes.filter(p => curriculumOf(p).includes('edexcel'));
  else if (cur.includes('cambridge')) candidates = programmes.filter(p => curriculumOf(p).includes('cambridge'));
  else if (cur === 'coding' || cur.includes('coding')) candidates = programmes.filter(p => curriculumOf(p).includes('coding'));

  if (!candidates.length) return null;

  // Coding has one programme per level/fee plan - pick it from the level the
  // applicant chose (or an admin-assigned programme) instead of a year/grade.
  if (candidates.length > 1 && (cur === 'coding' || cur.includes('coding'))) {
    const assigned = application.programmeId ? programmes.find(p => p.id === application.programmeId) : null;
    const hay = `${assigned ? assigned.name : ''} ${application.programmeName || ''} ${application.level || ''}`.toLowerCase();
    const pick = re => candidates.find(p => re.test(String(p.name || '').toLowerCase())) || null;
    if (/robotics/.test(hay)) return pick(/robotics/);
    if (/python/.test(hay)) return pick(/python/);
    if (/beginner|starter|intro/.test(hay)) return pick(/beginner|starter|intro/);
    if (/intermediate/.test(hay)) return pick(/intermediate/);
    if (/advanced|expert/.test(hay)) return pick(/advanced|expert/);
    return null;
  }
  if (candidates.length === 1) return candidates[0];
  if (year == null) return null;

  let keys;
  if (isIB) keys = year <= 6 ? ['pyp'] : year <= 11 ? ['myp'] : ['diploma'];
  else keys = year <= 6 ? ['primary'] : year <= 9 ? ['lower secondary'] : year <= 11 ? ['igcse'] : ['a-level', 'a level', 'advanced'];
  return candidates.find(p => keys.some(k => String(p.name || '').toLowerCase().includes(k))) || null;
}

// What deposit does this application owe? Uses the fee structure the admin
// saved on the Finance page (annual fee x deposit %).
async function getDepositQuote(application) {
  const [programmes, fees, rate] = await Promise.all([getProgrammes(), getProgrammeFees(), getCurriculumTermFeeForApplication(application)]);
  const programme = matchProgrammeForApplication(application, programmes);
  if (rate) {
    // The saved amount is the annual fee; one semester is half of it.
    // Fees are stored in USD (migration_70); fall back to the legacy KES
    // column at KES 129 = USD 1 when annual_fee_usd has not been backfilled.
    const annualFee = rate.annualFeeUsd != null && rate.annualFeeUsd !== ''
      ? Number(rate.annualFeeUsd) || 0
      : Math.round((Number(rate.termFeeKes) || 0) / 129);
    const termFee = Math.round(annualFee / 2);
    const depositPercent = Number(rate.depositPercent);
    return { programme, rate, termFee, hasFee: annualFee > 0, annualFee, depositPercent,
      depositAmount: calcDeposit(annualFee, depositPercent) };
  }
  const fee = programme ? fees.find(f => f.programmeId === programme.id) : null;
  const annualFee = fee
    ? (fee.annualFeeUsd != null && fee.annualFeeUsd !== ''
        ? Number(fee.annualFeeUsd) || 0
        : Math.round((Number(fee.annualFee) || 0) / 129))
    : 0;
  const depositPercent = fee ? Number(fee.depositPercent) : 50;
  return { programme, hasFee: annualFee > 0, annualFee, depositPercent,
    depositAmount: annualFee > 0 ? calcDeposit(annualFee, depositPercent) : 0 };
}

function getCurrentSchoolSemester(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric'
  }).formatToParts(date || new Date());
  const values = {};
  parts.forEach(part => { if (part.type !== 'literal') values[part.type] = Number(part.value); });
  const year = values.year;
  const month = values.month;
  const academicYearStart = month >= 9 ? year : year - 1;
  const semester = month === 1 || month >= 9
    ? 'fall'
    : month === 7 || month === 8 ? 'summer' : 'spring';
  return {
    academicYearStart,
    semester,
    feeSemester: semester === 'summer' ? 'spring' : semester,
    label: `${semester === 'fall' ? 'Fall' : semester === 'summer' ? 'Summer' : 'Spring'} ${academicYearStart}-${academicYearStart + 1}`,
    isSummerBreak: month === 7 || month === 8
  };
}

function getSemesterLabel(academicYearStart, semester) {
  const name = semester === 'fall' ? 'Fall' : semester === 'summer' ? 'Summer' : 'Spring';
  return `${name} ${academicYearStart}-${academicYearStart + 1}`;
}

async function getSemesterFeePayment(studentId, academicYearStart, semester) {
  const { data, error } = await sb.from('semester_fee_payments')
    .select('*')
    .eq('student_id', studentId)
    .eq('academic_year_start', academicYearStart)
    .eq('semester', semester)
    .maybeSingle();
  if (error) {
    console.error('getSemesterFeePayment error:', error.message);
    return null;
  }
  return data ? rowToCamel(data) : null;
}

async function setSemesterFeePayment(studentId, academicYearStart, semester, amount, paid, includesRegistrationFee = false) {
  const { data, error } = await sb.from('semester_fee_payments').upsert({
    student_id: studentId,
    academic_year_start: Number(academicYearStart),
    semester,
    amount: Number(amount) || 0,
    status: paid ? 'paid' : 'pending',
    includes_registration_fee: paid && !!includesRegistrationFee,
    paid_at: paid ? new Date().toISOString() : null,
    updated_at: new Date().toISOString()
  }, { onConflict: 'student_id,academic_year_start,semester' }).select().single();
  if (error) return { success: false, message: error.message };
  return { success: true, payment: rowToCamel(data) };
}

async function saveMasterTimetableSlot(slot, slotId) {
  const payload = rowToSnake(slot);
  delete payload.id;
  const request = slotId
    ? sb.from('timetable').update(payload).eq('id', slotId)
    : sb.from('timetable').insert(payload);
  const { data, error } = await request.select().single();
  if (error) return { success: false, message: error.message };
  return { success: true, slot: rowToCamel(data) };
}

async function setTeacherAvailability(slot, available) {
  const payload = rowToSnake(slot);
  if (available) {
    const { error } = await sb.from('teacher_availability').upsert(payload, {
      onConflict: 'teacher_id,academic_year_start,semester,day_of_week,start_time'
    });
    if (error) return { success: false, message: error.message };
    return { success: true };
  }
  const { error } = await sb.from('teacher_availability')
    .delete()
    .eq('teacher_id', slot.teacherId)
    .eq('academic_year_start', slot.academicYearStart)
    .eq('semester', slot.semester)
    .eq('day_of_week', slot.dayOfWeek)
    .eq('start_time', slot.startTime);
  if (error) return { success: false, message: error.message };
  return { success: true };
}

// Saves many availability slots in one request (used by "Mark everything available").
// The caller must leave out slots that clash with a class or booking: the database
// rejects the whole batch if any one of them is reserved.
async function setTeacherAvailabilityBulk(slots) {
  if (!Array.isArray(slots) || !slots.length) return { success: true, count: 0 };
  const payload = slots.map(rowToSnake);
  const { error } = await sb.from('teacher_availability').upsert(payload, {
    onConflict: 'teacher_id,academic_year_start,semester,day_of_week,start_time'
  });
  if (error) return { success: false, message: error.message };
  return { success: true, count: payload.length };
}

async function createTuitionBooking(booking) {
  const { data, error } = await sb.from('tuition_bookings')
    .insert(rowToSnake(booking))
    .select()
    .single();
  if (error) return { success: false, message: error.message };
  return { success: true, booking: rowToCamel(data) };
}

async function getStudentBookedTuitionSlots(academicYearStart, semester) {
  const { data, error } = await sb.rpc('get_student_booked_tuition_slots', {
    p_academic_year_start: Number(academicYearStart),
    p_semester: semester
  });
  if (error) return { success: false, message: error.message, slots: [] };
  return { success: true, slots: (data || []).map(rowToCamel) };
}

async function cancelTuitionBooking(bookingId) {
  const { error } = await sb.from('tuition_bookings')
    .update({ status: 'cancelled', updated_at: new Date().toISOString() })
    .eq('id', bookingId);
  if (error) return { success: false, message: error.message };
  return { success: true };
}

async function getTuitionLessonPackages(studentId, academicYearStart, semester) {
  let query = sb.from('tuition_lesson_packages').select('*').eq('status', 'paid');
  if (studentId) query = query.eq('student_id', studentId);
  if (academicYearStart != null) query = query.eq('academic_year_start', Number(academicYearStart));
  if (semester) query = query.eq('semester', semester);
  const { data, error } = await query.order('created_at');
  if (error) { console.error('getTuitionLessonPackages error:', error.message); return []; }
  return (data || []).map(rowToCamel);
}

// sessionType is 'group' (small group) or 'one_on_one'; the database prices the pack from it.
async function addTuitionLessonPackage(studentId, academicYearStart, semester, sessionType) {
  const { data, error } = await sb.rpc('record_tuition_lesson_package', {
    p_student_id: studentId,
    p_academic_year_start: Number(academicYearStart),
    p_semester: semester,
    p_session_type: sessionType
  });
  if (error) return { success: false, message: error.message };
  const row = Array.isArray(data) ? data[0] : data;
  return { success: true, package: row ? rowToCamel(row) : null };
}

async function getTuitionSemesterBalancePayment(studentId, academicYearStart, semester) {
  const { data, error } = await sb.from('tuition_semester_balance_payments').select('*')
    .eq('student_id', studentId).eq('academic_year_start', Number(academicYearStart)).eq('semester', semester).maybeSingle();
  if (error) { console.error('getTuitionSemesterBalancePayment error:', error.message); return null; }
  return data ? rowToCamel(data) : null;
}

async function setTuitionSemesterBalancePayment(studentId, academicYearStart, semester, amount) {
  const { data, error } = await sb.from('tuition_semester_balance_payments').upsert({
    student_id: studentId, academic_year_start: Number(academicYearStart), semester,
    amount: Number(amount), paid_at: new Date().toISOString(), confirmed_by: (await getCurrentUser())?.id || null
  }, { onConflict: 'student_id,academic_year_start,semester' }).select().single();
  if (error) return { success: false, message: error.message };
  return { success: true, payment: rowToCamel(data) };
}

async function getMyAdmissionAccess(user) {
  const apps = await getMyAdmissionApplications(user.email);
  const latest = apps.sort((a, b) => (b.submittedAt || '').localeCompare(a.submittedAt || ''))[0] || null;
  const semester = getCurrentSchoolSemester();
  const approved = !!latest && latest.status === 'approved';
  const tuition = String(latest && latest.learningType || user.learningType || '').toLowerCase() === 'tuition';
  const payment = approved && !tuition
    ? await getSemesterFeePayment(user.id, semester.academicYearStart, semester.feeSemester)
    : null;
  const tuitionPackages = approved && tuition
    ? await getTuitionLessonPackages(user.id, semester.academicYearStart, semester.feeSemester)
    : [];
  const tuitionQuote = approved && tuition
    ? await getTuitionPrepaymentQuote(latest, tuitionPackages, semester.academicYearStart, semester.feeSemester)
    : null;
  const lessonCreditsRemaining = tuitionPackages.reduce((sum, item) => sum + Number(item.lessonsRemaining || 0), 0);
  // Every tuition student gets one free 30-minute demo lesson before they pay (migration_28).
  // If that table is not installed yet, the demo is treated as unavailable.
  let demoAvailable = false;
  if (approved && tuition) {
    const { data: demoRows, error: demoError } = await sb.from('tuition_demo_lessons').select('student_id').eq('student_id', user.id).limit(1);
    demoAvailable = !demoError && !(demoRows && demoRows.length);
  }
  // Tuition students are unlocked while they have prepaid lessons left this semester,
  // or until they have had their free demo lesson.
  const semesterPaymentPaid = approved && (tuition
    ? lessonCreditsRemaining > 0 || demoAvailable
    : !!payment && payment.status === 'paid');
  return {
    latest, approved, semester, payment, tuition, tuitionPackages, tuitionQuote,
    lessonCreditsRemaining, demoAvailable, semesterPaymentPaid, unlocked: approved && semesterPaymentPaid
  };
}

// =====================================================================
// Parent accounts - PRIVILEGED. Created by an admin when a student's
// application is approved (or on demand from the application screen).
// Goes through the `manage-parent-account` Edge Function, which checks the
// caller is an admin. See supabase/functions/manage-parent-account/index.ts.
// =====================================================================

function buildParentWhatsAppLink(parent, studentName) {
  const message = parent.status === 'created'
    ? `Hello ${parent.name}, welcome to CKH International School.\n\n` +
      `Your Parent Portal account for ${studentName} has been created. Through it you can follow attendance, grades, fees and lesson recordings.\n` +
      `Login email: ${parent.email}\n` +
      `Temporary password: ${parent.tempPassword}\n\n` +
      `Please sign in at the school portal (choose "Parent") and change your password after your first login.`
    : `Hello ${parent.name}, ${studentName} has been added to your CKH Parent Portal account. Sign in with your usual email and password (choose "Parent") to follow their progress.`;
  return parent.phone ? buildWhatsAppLink(parent.phone, message) : null;
}

// Returns { success, studentName, parents: [{ id, name, email, phone, status, tempPassword, message, whatsappLink }] }
// status is 'created' (new account, tempPassword set), 'existing' (already a parent, now linked),
// 'skipped' or 'failed' (see message).
async function provisionParentAccounts(applicationId) {
  const { data, error } = await sb.functions.invoke('manage-parent-account', {
    body: { action: 'provision', applicationId }
  });
  if (error) {
    let message = error.message || 'Could not set up the parent accounts.';
    try {
      if (error.context && typeof error.context.json === 'function') {
        const body = await error.context.json();
        if (body && body.message) message = body.message;
      }
    } catch (_) { /* keep the generic message */ }
    return { success: false, message };
  }
  if (!data || !data.success) return { success: false, message: (data && data.message) || 'Could not set up the parent accounts.' };
  const parents = (data.parents || []).map(parent => ({
    ...parent,
    whatsappLink: parent.status === 'created' || parent.status === 'existing'
      ? buildParentWhatsAppLink(parent, data.studentName) : null
  }));
  return { success: true, studentName: data.studentName, parents };
}


// ---------------------------------------------------------------------
// School gallery (migration_59). Public reads work without a login - RLS
// only exposes published + consent-confirmed rows to anon. Writes are
// full-scope admin only. Media lives in the public "gallery" bucket.
// ---------------------------------------------------------------------
const GALLERY_BUCKET = 'gallery';
const GALLERY_IMAGE_MAX_BYTES = 5 * 1024 * 1024;    // photos: 5 MB
const GALLERY_VIDEO_MAX_BYTES = 50 * 1024 * 1024;   // videos: Supabase free-plan limit
const GALLERY_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm'];

function galleryPublicUrl(path) {
  if (!path) return '';
  const { data } = sb.storage.from(GALLERY_BUCKET).getPublicUrl(path);
  return (data && data.publicUrl) || '';
}

// Public listing: RLS already hides unpublished/unconsented rows; the
// explicit filter is belt-and-braces. Newest / highest sort_order first.
async function getGalleryItems() {
  try {
    const { data, error } = await sb.from('gallery_items').select('*')
      .eq('is_published', true)
      .order('sort_order', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(500);
    if (error) { console.error('getGalleryItems error:', error.message); return []; }
    return (data || []).map(rowToCamel);
  } catch (_) {
    return [];
  }
}

// Admin listing: every row (RLS limits this to full-scope admins anyway).
async function getAllGalleryItems() {
  try {
    const { data, error } = await sb.from('gallery_items').select('*')
      .order('sort_order', { ascending: false })
      .order('created_at', { ascending: false });
    if (error) return { success: false, message: error.message };
    return { success: true, items: (data || []).map(rowToCamel) };
  } catch (err) {
    return { success: false, message: (err && err.message) || 'Could not load the gallery.' };
  }
}

async function addGalleryItem({ kind, title, caption = '', storagePath = null, posterPath = null, externalUrl = null, isPublished = true, consentConfirmed = false }) {
  if (!['photo', 'video', 'link'].includes(kind)) return { success: false, message: 'Choose a photo, video or link.' };
  if (!String(title || '').trim()) return { success: false, message: 'Give the item a title.' };
  if (kind === 'link' && !String(externalUrl || '').trim()) return { success: false, message: 'Paste the video link.' };
  if ((kind === 'photo' || kind === 'video') && !storagePath) return { success: false, message: 'The file has not been uploaded yet.' };
  if (isPublished && !consentConfirmed) return { success: false, message: 'Confirm guardian permission before publishing.' };

  // New items go to the top: sort_order above everything currently stored.
  let sortOrder = 1;
  try {
    const { data: top } = await sb.from('gallery_items').select('sort_order')
      .order('sort_order', { ascending: false }).limit(1);
    if (top && top.length && Number(top[0].sort_order) > 0) sortOrder = Number(top[0].sort_order) + 1;
  } catch (_) { /* keep 1 */ }

  const { data: userData } = await sb.auth.getUser();
  const { data, error } = await sb.from('gallery_items').insert({
    kind,
    title: String(title).trim().slice(0, 200),
    caption: String(caption || '').trim().slice(0, 2000) || null,
    storage_path: storagePath,
    poster_path: posterPath,
    external_url: kind === 'link' ? String(externalUrl).trim().slice(0, 1000) : null,
    sort_order: sortOrder,
    is_published: !!isPublished,
    consent_confirmed: !!consentConfirmed,
    created_by: userData && userData.user ? userData.user.id : null
  }).select().single();
  if (error) return { success: false, message: error.message };
  return { success: true, item: rowToCamel(data) };
}

// Only whitelisted fields may be updated.
async function updateGalleryItem(id, fields) {
  const allowed = {};
  if (fields.title !== undefined) allowed.title = String(fields.title || '').trim().slice(0, 200);
  if (fields.caption !== undefined) allowed.caption = String(fields.caption || '').trim().slice(0, 2000) || null;
  if (fields.isPublished !== undefined) allowed.is_published = !!fields.isPublished;
  if (fields.consentConfirmed !== undefined) allowed.consent_confirmed = !!fields.consentConfirmed;
  if (fields.sortOrder !== undefined) allowed.sort_order = Number(fields.sortOrder) || 0;
  if (Object.keys(allowed).length === 0) return { success: false, message: 'Nothing to update.' };
  const { data, error } = await sb.from('gallery_items').update(allowed).eq('id', id).select().single();
  if (error) return { success: false, message: error.message };
  return { success: true, item: rowToCamel(data) };
}

// Removes the storage files first, then the row. `item` may carry
// storagePath/posterPath (camelCase, as returned by the getters).
async function deleteGalleryItem(item) {
  const paths = [item.storagePath, item.posterPath].filter(Boolean);
  if (item.kind === 'photo' && item.storagePath) paths.push(galleryIgPath(item.storagePath)); // Instagram JPEG twin, if any
  if (paths.length) {
    const { error: rmErr } = await sb.storage.from(GALLERY_BUCKET).remove(paths);
    if (rmErr) console.warn('gallery storage remove failed:', rmErr.message);
  }
  const { error } = await sb.from('gallery_items').delete().eq('id', item.id);
  if (error) return { success: false, message: error.message };
  return { success: true };
}

// Uploads one gallery file to the public bucket. kind 'photo' caps at 5 MB,
// 'video' at the 50 MB bucket limit; mime types match the bucket policy.
// The file is read into memory first - on Android, gallery-picked files are
// lazy references and a direct upload can fail with "Failed to fetch".
async function uploadGalleryFile(file, kind) {
  if (!file) return { success: false, message: 'Choose a file to upload.' };
  const isVideo = kind === 'video' || String(file.type || '').startsWith('video/');
  const maxBytes = isVideo ? GALLERY_VIDEO_MAX_BYTES : GALLERY_IMAGE_MAX_BYTES;
  if (file.size > maxBytes) {
    return { success: false, message: isVideo
      ? 'Video is over 50 MB. Too big to upload - post it on YouTube/TikTok and paste the link instead.'
      : 'Photos must be 5 MB or smaller.' };
  }
  const contentType = file.type || (isVideo ? 'video/mp4' : 'image/jpeg');
  if (!GALLERY_MIME_TYPES.includes(contentType)) {
    return { success: false, message: 'That file type is not supported. Use a JPEG, PNG or WebP photo, or an MP4/WebM video.' };
  }

  const { data: sessionData, error: authError } = await sb.auth.getSession();
  if (authError) return { success: false, message: authError.message };
  if (!sessionData || !sessionData.session) return { success: false, message: 'Sign in again before uploading.' };

  const ext = (contentType.split('/')[1] || 'bin').replace('jpeg', 'jpg');
  const path = `items/${Date.now()}_${Math.random().toString(36).slice(2, 10)}.${ext}`;

  let body;
  try {
    body = new Blob([await file.arrayBuffer()], { type: contentType });
  } catch (readErr) {
    return { success: false, message: 'Could not read that file. Save it to your phone first, then choose it again.' };
  }

  try {
    const { data, error } = await sb.storage.from(GALLERY_BUCKET).upload(path, body, {
      cacheControl: '31536000',
      contentType,
      upsert: false
    });
    if (error) return { success: false, message: friendlyUploadError(error) };
    return { success: true, path: data.path };
  } catch (err) {
    return { success: false, message: friendlyUploadError(err) };
  }
}


// Instagram only accepts JPEG at a public URL, but the gallery stores WebP.
// For every photo an admin saves (with consent confirmed) we keep a JPEG twin
// at ig/<same name>.jpg in the same public bucket, so a post can be made later
// without converting anything by hand. Best-effort: a failure here never
// blocks the normal gallery upload.
function galleryIgPath(storagePath) {
  const base = String(storagePath || '').split('/').pop().replace(/\.[^.]+$/, '');
  return base ? `ig/${base}.jpg` : '';
}

async function uploadGalleryInstagramCopy(file, storagePath) {
  try {
    const igPath = galleryIgPath(storagePath);
    if (!file || !igPath) return { success: false };
    let blob = null;
    if (file.type === 'image/jpeg') {
      blob = file;
    } else {
      const url = URL.createObjectURL(file);
      try {
        const img = await new Promise((resolve, reject) => {
          const i = new Image();
          i.onload = () => resolve(i);
          i.onerror = reject;
          i.src = url;
        });
        const scale = Math.min(1, 1440 / img.width);
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        blob = await new Promise(res => canvas.toBlob(b => res(b || null), 'image/jpeg', 0.9));
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    if (!blob) return { success: false };
    const body = new Blob([await blob.arrayBuffer()], { type: 'image/jpeg' });
    const { error } = await sb.storage.from(GALLERY_BUCKET).upload(igPath, body, {
      cacheControl: '31536000',
      contentType: 'image/jpeg',
      upsert: true
    });
    if (error) { console.warn('instagram copy upload failed:', error.message); return { success: false }; }
    return { success: true, path: igPath };
  } catch (err) {
    console.warn('instagram copy failed:', err && err.message);
    return { success: false };
  }
}

// ---------------------------------------------------------------------------
// Notification deep links, every portal.
// A bell notification opens page.html#some-id. Once the element with that id
// is actually visible (many sections only appear after their data loads), the
// page scrolls to it and highlights it. It re-checks the position a couple of
// times afterwards because content above it can still be growing.
// ---------------------------------------------------------------------------
(function initDeepLinkScroll() {
  function injectStyle() {
    if (document.getElementById('deeplinkFocusStyle')) return;
    const st = document.createElement('style');
    st.id = 'deeplinkFocusStyle';
    st.textContent = '.deeplink-focus{outline:2px solid #c9a13a;outline-offset:3px;border-radius:10px;animation:dlPulse 1.4s ease-out 4}' +
      '@keyframes dlPulse{0%{box-shadow:0 0 0 6px rgba(201,161,58,.45)}100%{box-shadow:0 0 0 0 rgba(201,161,58,0)}}';
    document.head.appendChild(st);
  }

  function run() {
    let id = '';
    try { id = decodeURIComponent((location.hash || '').slice(1)); } catch (_) { return; }
    if (!id || !/^[A-Za-z][\w:.-]*$/.test(id)) return;
    let tries = 0;
    const timer = setInterval(() => {
      tries += 1;
      const el = document.getElementById(id);
      const visible = el && (el.offsetParent !== null || el.getClientRects().length > 0);
      if (visible) {
        clearInterval(timer);
        injectStyle();
        let hl = el;
        if (el.getBoundingClientRect().height < 4) hl = el.closest('.card, tr, section') || null;
        if (el.matches('.section-head, h1, h2, h3')) hl = null;
        const go = () => el.scrollIntoView({ behavior: 'smooth', block: hl ? 'center' : 'start' });
        go();
        setTimeout(go, 700);
        setTimeout(go, 1600);
        if (hl) {
          hl.classList.add('deeplink-focus');
          setTimeout(() => hl.classList.remove('deeplink-focus'), 7000);
        }
      } else if (tries >= 40) {
        clearInterval(timer);   // gave up after about 10 seconds
      }
    }, 250);
  }

  if (document.readyState === 'complete') run();
  else window.addEventListener('load', run);
  window.addEventListener('hashchange', run);
})();
