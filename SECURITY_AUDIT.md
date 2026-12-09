# CKH Portal — Security Audit & Hardening Report

Date: 2025 ("fortress" pass). Scope: the whole portal — database/RLS, storage,
Edge Functions, frontend XSS, browser headers, secrets, auth/session, privacy
(Kenya Data Protection Act) and abuse/availability.

Companion artifacts:

- `migration_61_security_hardening.sql` — all DB/storage/RPC fixes (idempotent)
- `supabase/functions/upload-application-document/index.ts` — new upload gate
- `vercel.json` — CSP + security headers
- `pw-test-security.js` — 53 automated checks (all passing)
- `js/turnstile.js` + `window.CKH_TURNSTILE` — CAPTCHA ready behind a flag

Status legend: **Fixed** (in code/SQL, verified by test or review),
**Needs my manual step** (dashboard/ops action required), **Accepted risk**
(documented, deliberate).

---

## 1. Findings

| # | Finding | Severity | Status | How to verify |
|---|---------|----------|--------|----------------|
| F1 | `applications` bucket allowed **anonymous INSERT of any file type ≤10 MB at any path** — this is how a `.doc` file became a "National ID" | **Critical** | Fixed | migration_61 drops `applications_applicant_upload`; bucket gets `allowed_mime_types` + `file_size_limit`; uploads only via `upload-application-document` Edge Function (magic-byte check, generated paths, rate limits). Verify: commented SQL (c) in migration_61 — anon `insert into storage.objects` must fail. |
| F2 | Application-document downloads had **no extension and no access trail** ("National ID %2F Passport") | High | Fixed | `applicationDocumentFileName()` derives name+ext from the generated storage path; `getSignedDocumentUrl(path, 300, name, action)` issues 5-minute signed URLs and calls `admin_log_document_access`; `document_access_log` table + `document_access_log_view` (full admin only). Verify: `pw-test-security.js` section F; SQL (e). |
| F3 | `admissions` / `teacher_applications` had `with check (true)` — anon could set **any column**, including admin-only fields (`status`, `admin_note`, `deposit_paid`, `student_id`, `teacher_id`, interview fields) | **Critical** | Fixed | `_sec_guard_application_insert` trigger enforces status=`pending`, blocks every admin-only column, requires sane name/email, self-only `student_id`, per-email rate limit (5/hour), and logs violations to `security_events`. Admins/service-role bypass. `apply_for_vacancies` unaffected (sets only applicant columns). Verify: commented SQL (b); try inserting `status='approved'` as anon → exception. |
| F4 | Anonymous ref+email RPCs (`interview_*`, `track_teacher_application`, `respond_to_more_info`, `find_recent_*`) had **no throttling** — ref+email guessing was unlimited | High | Fixed | Every RPC recreated verbatim from its latest migration + `_sec_rate_ok()` fixed-window limiter (`rate_limit_events` table). Throttled responses are identical to "not found" so the limit is not an oracle. `respond_to_more_info` also tightened: document paths must live under `<app id>/` (was `teachers/%`). Verify: hammer `interview_lookup` 40× → same `not_eligible`/not-found; SQL (d). |
| F5 | `profiles` users could potentially alter identity columns; role/scope was guarded (migration_43) but **email/id changes were not** — could re-point a profile at another auth user | High | Fixed | `prevent_role_self_escalation` now also blocks `id`/`email` changes for non-full-admins and logs `identity_change_blocked` / `role_change_blocked` / `admin_create_blocked` to `security_events`. Verify: as a teacher, `update profiles set email=…` → exception; check `security_events_view`. |
| F6 | `teacher-uploads` and `avatars` storage admin clauses used `is_admin()` — **every scope** (incl. marketing) could read course files and all profile photos | Medium | Fixed | Policies recreated: teacher-uploads admin access → `is_admin_scope(['people'])` only; `can_see_avatar()` narrowed to `['people','operations','ceo']` + messaging/parent links. Verify: marketing JWT `select` on those buckets → empty. |
| F7 | XSS via DB-stored URLs in `href` (`javascript:`/`data:`/external) — course `room` links, Drive URLs, notification hrefs | High | Fixed | Shared `safeUrl()` (http/https/relative only) applied to `student/courses.html`, `teacher/lessons-tracker.html`, `admin/recordings.html`; `safePortalHref()` sanitises every notification href (javascript:/data:/protocol-relative/external → `#`); timetables already used `safeMeetingLink`. All `target=_blank` links audited — the one missing `rel` fixed. Verify: `pw-test-security.js` sections C–D. |
| F8 | No browser security headers at all | Medium | Fixed | `vercel.json`: CSP (self + Supabase/wss + jsdelivr + cloudflare cdnjs + Google Fonts + YouTube-nocookie/Vimeo/Drive embeds + EmailJS + Turnstile), HSTS preload, `nosniff`, `X-Frame-Options: DENY`, `frame-ancestors 'none'`, Referrer-Policy, Permissions-Policy (camera/mic/display-capture self only), `Cache-Control: no-store` + `noindex` on `/admin/*` and portal pages. Verify: `curl -I https://<domain>/admin/dashboard.html` after deploy; CSP report if anything breaks (see §5 notes). |
| F9 | Service worker cached **admin pages** and any `no-store` response | Medium | Fixed | `sw.js` v38: `isAdminPage()` → network-only with offline notice; `cacheable()` refuses `no-store`/`private`; gallery media/API bypass kept; cross-origin Supabase calls were never cached. Verify: DevTools → Application → Cache Storage after visiting `/admin/*`. |
| F10 | `send-email` Edge Function had no **per-recipient** cap (only per-IP/global) | Medium | Fixed | Per-recipient hourly cap added. Verify: review `supabase/functions/send-email/index.ts`. |
| F11 | `manage-teacher-account` / `manage-parent-account` scope checks tightened per action (e.g. `reset_password_for_user`) — marketing cannot reach them | High | Fixed | Scope whitelists enforced inside the functions, not just the UI. Verify: call with a marketing JWT → 403. |
| F12 | No security-event logging existed | Medium | Fixed | `security_events` table (full-admin read via `security_events_view`), `_sec_log()` internal logger, events emitted for blocked role/identity changes, rate-limited lookups, rejected uploads (via Edge Function). No secrets or document contents logged. |
| F13 | No retention tooling for rejected applicants' documents (KDPA) | Low | Fixed (flag only) | `rejected_applicant_docs_review` view lists rejected applications >90 days with document paths — review manually, nothing auto-deletes. Adjust interval in migration_61 §8 if policy changes. |
| F14 | Public forms had no CAPTCHA | Medium | Needs my manual step | `js/turnstile.js` + `CKH_TURNSTILE` flag implemented and wired into both apply pages; CSP already allows `challenges.cloudflare.com`. **Still required:** create Turnstile keys, set `enabled/siteKey`, and add server-side token verification (see checklist #4). |
| F15 | No MFA / leaked-password protection / stricter auth rate limits | Medium | Needs my manual step | Supabase dashboard steps in checklist #1–3. |
| F16 | CSP uses `'unsafe-inline'` for scripts (site is built on inline scripts) — XSS defence-in-depth is therefore **escaping + URL sanitisation**, not CSP | Low | Accepted risk | Removing inline scripts is a large refactor; documented. All user-controlled sinks audited; shared `escapeHtml`/`safeUrl`/`safePortalHref` used. |
| F17 | Avatar signed URLs cached in `sessionStorage` up to 50 min | Low | Accepted risk | Signed URLs expire server-side regardless; sessionStorage clears on tab close; only the caller's own avatar path is cached. |
| F18 | `EmailJS` public key + Supabase **anon** key in frontend | Info | Accepted risk | Both are public-by-design credentials; RLS + Edge-Function checks are the real boundary. Verified no `service_role`, Resend private key, Google secret, or password exists in repo or git history (scanned all 123 commits for `service_role`/JWTs — clean). |
| F19 | Existing `applications` bucket files pre-date validation | Low | Needs my manual step | One-time review query at the bottom of migration_61 §9(g) lists every stored doc whose extension isn't pdf/jpg/jpeg/png/docx — review and remove manually if needed. Nothing was moved or deleted. |
| F20 | No admin session idle-timeout | Low | Needs my manual step | Supabase session JWT expiry governs; optional: add an idle-logout in `js/nav.js` (checklist #8). |

---

## 2. Threat-model coverage

1. **Database/RLS** — every `public` table has RLS (verified against schema + migrations; check query (a)). Anon inserts hardened by trigger (F3). Self role/scope/email changes blocked + logged (F5). SECURITY DEFINER functions all have `set search_path = public`; anon-callable RPCs enumerated and throttled (F4); `_sec_log`/`_sec_rate_ok`/`_sec_guard_*` revoked from API roles.
2. **Storage** — `applications`: private, admin-scoped reads, uploads only via Edge Function with mime/size caps (F1). `teacher-uploads`: narrowed to people-scope admins + owning teacher/course students (F6). `avatars`: `can_see_avatar` narrowed (F6). `gallery`: public-read only `is_published AND consent_confirmed` (migration_59/60, unchanged). `recordings`/lesson uploads: unchanged — teacher-scoped policies already in place.
3. **Edge Functions** — JWT + scope verified inside each function; CORS origin allow-list; per-IP and per-recipient caps; safe error messages; `upload-application-document` validates magic bytes and generates paths (F1, F10, F11).
4. **XSS/injection** — shared escapers; URL sinks sanitised; notification hrefs whitelisted to same-site (F7). `innerHTML` sinks that render user text were audited; the messaging/announcement/assignment/gallery-caption paths already escape.
5. **Browser protections** — `vercel.json` headers (F8); SW privacy rules (F9).
6. **Secrets** — scan clean (F18); `.gitignore` extended (`*.pem`, `*.key`, `*service*role*`, `*secret*`, `.env*`).
7. **Auth/sessions** — temp passwords are shown once in the admin UI and delivered via WhatsApp/email; never written to localStorage/logs/notifications (verified). Sign-out clears the Supabase session; SW no longer caches admin/private responses (F9). MFA = manual step.
8. **Privacy (KDPA)** — personal data lives in `admissions`, `teacher_applications` (IDs, phones, addresses, documents), `profiles`, storage `applications`/`avatars`; all reachable only by the scoped admins per RLS. Retention review view added (F13). Gallery requires `consent_confirmed` before publish and never auto-fills student names.
9. **Abuse/availability** — per-IP (Edge Function), per-application (8 files), per-email (5 applications/hour), per-ref+email RPC windows; `getGalleryItems` capped at 500; request size capped by function rules (5–10 MB).
10. **Logging/detection** — `security_events` + `document_access_log`, owner-only reads, no secrets/documents logged (F12).

## 3. Manual checklist (dashboard steps — nothing here is done by code)

1. **Supabase Auth → Rate Limits**: lower "Rate limit for sign-ins/sign-ups" if defaults are generous; enable **Leaked password protection** (Auth → Password security).
2. **Supabase Auth → MFA**: encourage TOTP for admin accounts (each admin enrolls under Account → MFA); consider requiring it for `full` scope via a Postgres check if wanted.
3. **Cloudflare Turnstile** (F14): create a widget for the site domain → set `window.CKH_TURNSTILE = { enabled: true, siteKey: '…' }` in `js/supabaseClient.js` → **then** add server-side verification: pass the token to an Edge Function (e.g. extend `upload-application-document` or a new `verify-turnstile` called before insert) using the **secret key stored only in Supabase Edge Function secrets**. Client-side alone is not real protection.
4. **Email**: add a **DMARC** DNS record (start `v=DMARC1; p=none; rua=mailto:postmaster@ckhinternationalschool.com`, tighten to `quarantine`/`reject` after monitoring); confirm SPF/DKIM for the sending domain.
5. **Backups**: enable Supabase Pro backups or schedule `pg_dump` — the security tables make restore auditing possible.
6. **Run the review queries** at the bottom of `migration_61_security_hardening.sql` (§9 a–g) once, especially (g) legacy document types and (f) `security_events_view`.
7. **Vercel**: after deploy, verify headers with `curl -sI https://<domain>/admin/dashboard.html` (expect the CSP/HSTS/nosniff block + `no-store`). If a feature breaks under CSP, check the browser console for the violated directive before relaxing anything.
8. **Optional**: idle-logout for admin pages (F20); rotate the Supabase anon key if the repo was ever public (anon key is low-risk but rotation is cheap via Supabase → API settings → anon key is NOT rotatable without new project — instead rely on RLS; note: do **not** rotate service_role casually, it breaks Edge Functions until secrets are updated).
9. **Deploy order**: run `migration_61` → deploy `upload-application-document`, `manage-teacher-account`, `manage-parent-account`, `send-email` → deploy the static site (Vercel picks up `vercel.json` automatically).

## 4. What was deliberately NOT changed

- Anti-cheat, autosave, submit-by deadlines, interview emails, scorecards — untouched (regression: `pw-test-interview.js` 73/73).
- Gallery consent/publish rules, marketing scope map — untouched (regressions: `pw-test-gallery.js` 33/33, `pw-test-marketing.js` 48/48).
- `respond_to_more_info` still accepts the legacy `teachers/<ref>/` path prefix for in-flight uploads made before this migration.
- `.doc`/`.docm`/`.xlsm` remain rejected everywhere; only PDF/DOCX(JPEG/PNG for IDs) pass.
