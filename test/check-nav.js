/* Guard: every portal page must get its sidebar menu from js/nav.js.
 *
 * Fails (exit 1) if:
 *  - a student/teacher/admin page still contains hard-coded nav links
 *    inside .dash-nav-container (they would drift from the shared menu),
 *  - a portal page forgets to load js/nav.js,
 *  - a menu entry points at a file that does not exist,
 *  - parent-portal.js stops rendering the shared parent menu.
 *
 * Run: node test/check-nav.js
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const CKHNav = require(path.join(ROOT, 'js', 'nav.js'));

let failures = 0;
const fail = msg => { failures++; console.error('FAIL: ' + msg); };

const PORTALS = ['student', 'teacher', 'admin'];
const htmlFiles = dir => fs.readdirSync(path.join(ROOT, dir)).filter(f => f.endsWith('.html'));

// 1. Menu targets must exist.
for (const role of PORTALS) {
  const dir = path.join(ROOT, role);
  for (const it of CKHNav.items(role)) {
    const base = it.href.split('/').pop().split('#')[0];
    if (base.startsWith('http')) continue;
    if (!fs.existsSync(path.join(dir, base))) fail(`${role} menu links to missing file: ${it.href}`);
  }
  const labels = CKHNav.items(role).map(i => i.label);
  if (new Set(labels).size !== labels.length) fail(`${role} menu has duplicate labels`);
  if (new Set(CKHNav.items(role).map(i => i.href)).size !== CKHNav.items(role).length) {
    fail(`${role} menu has duplicate hrefs`);
  }
}

// 2. Pages must not hard-code nav items and must load nav.js.
for (const role of PORTALS) {
  for (const file of htmlFiles(role)) {
    const p = path.join(role, file);
    const s = fs.readFileSync(path.join(ROOT, p), 'utf8');
    const hasContainer = s.includes('dash-nav-container');
    if (hasContainer) {
      const m = s.match(/<div class="dash-nav-container">([\s\S]*?)<\/div>/);
      const inner = m ? m[1] : '';
      if (/<a\b[^>]*dash-nav-item/.test(inner)) {
        fail(`${p}: .dash-nav-container still contains hard-coded nav links - remove them, js/nav.js renders the menu`);
      }
      if (!s.includes('js/nav.js')) fail(`${p}: missing <script src="../js/nav.js">`);
    }
    // Pages without a sidebar container (e.g. teacher/agreement.html) are exempt.
  }
}

// 3. Parent portal must render the shared menu.
const pp = fs.readFileSync(path.join(ROOT, 'js', 'parent-portal.js'), 'utf8');
if (!pp.includes('CKHNav.parentNavHtml')) fail('js/parent-portal.js does not use CKHNav.parentNavHtml');
for (const file of htmlFiles('parent')) {
  const s = fs.readFileSync(path.join(ROOT, 'parent', file), 'utf8');
  if (!s.includes('js/nav.js')) fail(`parent/${file}: missing <script src="../js/nav.js">`);
}
for (const [, href] of CKHNav.PARENT_NAV) {
  if (!fs.existsSync(path.join(ROOT, 'parent', href))) fail(`parent menu links to missing file: ${href}`);
}

if (failures) { console.error(`\n${failures} nav check(s) failed.`); process.exit(1); }
console.log('nav check OK - all portal sidebars render from js/nav.js');
