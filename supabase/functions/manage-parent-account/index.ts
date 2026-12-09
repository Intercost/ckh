// Supabase Edge Function: manage-parent-account
//
// Creates (or finds) the parent / guardian accounts for an admission
// application and links them to the student. Only an authenticated admin
// may call it - the caller's own JWT is re-checked on every request.
//
// Actions
//   provision  { applicationId }  -> creates a parent account for each parent
//                                    on the application (or reuses an existing
//                                    parent account with the same email),
//                                    links it to the student and returns the
//                                    temporary passwords of NEW accounts only.
//
// Deploy with:
//   supabase functions deploy manage-parent-account
//
// Uses the same secrets as manage-teacher-account (SUPABASE_URL, SUPABASE_ANON_KEY,
// SUPABASE_SERVICE_ROLE_KEY are injected by Supabase; ALLOWED_ORIGINS is optional).
// Requires migration_22_parent_role.sql and migration_23_parent_portal.sql.

import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const CONFIGURED_ORIGINS = (Deno.env.get('ALLOWED_ORIGINS') ?? '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const DEV_ORIGINS = ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:5500', 'http://127.0.0.1:5500'];

function corsHeadersFor(req: Request): Record<string, string> {
  const requestOrigin = req.headers.get('Origin') ?? '';
  const allowList = [...CONFIGURED_ORIGINS, ...DEV_ORIGINS];
  const allowOrigin = allowList.includes(requestOrigin) ? requestOrigin : (CONFIGURED_ORIGINS[0] ?? '');
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey, x-client-info',
    'Vary': 'Origin',
  };
}

// Cryptographically random temporary password (same rules as the teacher function).
function generateTempPassword(): string {
  const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const LOWER = 'abcdefghijkmnpqrstuvwxyz';
  const DIGITS = '23456789';
  const SYMBOLS = '!@#$%^&*-_+=';
  const ALL = UPPER + LOWER + DIGITS + SYMBOLS;
  const pick = (charset: string) => charset[crypto.getRandomValues(new Uint32Array(1))[0] % charset.length];
  const required = [pick(UPPER), pick(LOWER), pick(DIGITS), pick(SYMBOLS)];
  const rest = Array.from({ length: 10 }, () => pick(ALL));
  const chars = [...required, ...rest];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

type ParentInput = { name: string; email: string; phone: string };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Older applications only stored the parent in the free-text notes:
//   "... Parent name: X; Parent phone: Y; Parent email: Z; Additional guardian 2: Name, phone, email"
//   or just "... Parent email: Z"
function parentsFromNotes(notes: string): ParentInput[] {
  const out: ParentInput[] = [];
  const email = notes.match(/Parent email:\s*([^\s,;]+@[^\s,;]+)/i);
  if (email) {
    const name = notes.match(/Parent name:\s*([^;]+)/i);
    const phone = notes.match(/Parent phone:\s*([^;]+)/i);
    out.push({
      name: (name ? name[1] : '').trim(),
      email: email[1].trim(),
      phone: (phone ? phone[1] : '').trim(),
    });
  }
  for (const m of notes.matchAll(/Additional guardian \d+:\s*([^;]+)/gi)) {
    const parts = m[1].split(',').map((s) => s.trim());
    if (parts.length >= 3) out.push({ name: parts[0], phone: parts[1], email: parts[2] });
  }
  return out;
}

Deno.serve(async (req) => {
  const CORS_HEADERS = corsHeadersFor(req);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
    });

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (req.method !== 'POST') return json({ success: false, message: 'Method not allowed' }, 405);

  const authHeader = req.headers.get('Authorization') ?? '';
  const callerClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: authHeader } },
  });

  const { data: { user: caller }, error: callerErr } = await callerClient.auth.getUser();
  if (callerErr || !caller) return json({ success: false, message: 'Not signed in' }, 401);

  // select('*') so this keeps working before migration_43 adds admin_scope.
  const { data: callerProfile, error: profileErr } = await callerClient
    .from('profiles')
    .select('*')
    .eq('id', caller.id)
    .single();
  // Parent accounts are provisioned from the Admissions page (people
  // scope) and parent password resets sit on the Password Retrieval page
  // (operations/ceo). 'marketing' and non-admins stay excluded.
  const callerScope = (callerProfile?.admin_scope as string | undefined) || 'full';
  if (profileErr || !callerProfile || callerProfile.role !== 'admin'
      || !['full', 'people', 'operations', 'ceo'].includes(callerScope)) {
    return json({ success: false, message: 'Admin access required' }, 403);
  }

  const adminClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ success: false, message: 'Invalid request body' }, 400);
  }

  const action = body.action as string;

  try {
    if (action === 'provision') {
      const applicationId = body.applicationId as string;
      if (!applicationId) return json({ success: false, message: 'applicationId is required' }, 400);

      const { data: application, error: appErr } = await adminClient
        .from('admissions')
        .select('*')
        .eq('id', applicationId)
        .single();
      if (appErr || !application) return json({ success: false, message: 'Application not found' }, 404);

      // Which student account is this application for?
      let studentId: string | null = application.student_id ?? null;
      if (!studentId && application.email) {
        const { data: studentProfile } = await adminClient
          .from('profiles')
          .select('id')
          .eq('email', String(application.email).trim().toLowerCase())
          .maybeSingle();
        studentId = studentProfile?.id ?? null;
      }
      if (!studentId) {
        return json({ success: false, message: 'This application is not linked to a student account yet.' }, 400);
      }

      // Parents: structured column first, then fall back to the notes text.
      let parents: ParentInput[] = Array.isArray(application.parents)
        ? application.parents
            .filter((p: Record<string, unknown>) => p && p.email)
            .map((p: Record<string, unknown>) => ({
              name: String(p.name ?? '').trim(),
              email: String(p.email ?? '').trim(),
              phone: String(p.phone ?? '').trim(),
            }))
        : [];
      if (!parents.length) parents = parentsFromNotes(String(application.notes ?? ''));
      if (!parents.length) {
        return json({ success: false, message: 'No parent or guardian details were found on this application.' }, 400);
      }

      const studentEmail = String(application.email ?? '').trim().toLowerCase();
      const results: Record<string, unknown>[] = [];
      const seen = new Set<string>();

      for (let index = 0; index < parents.length; index++) {
        const parent = parents[index];
        const email = parent.email.trim().toLowerCase();
        const name = parent.name || email.split('@')[0];

        if (!EMAIL_RE.test(email)) {
          results.push({ name, email: parent.email, phone: parent.phone, status: 'skipped', message: 'Not a valid email address.' });
          continue;
        }
        if (seen.has(email)) continue;
        seen.add(email);
        if (email === studentEmail) {
          results.push({ name, email, phone: parent.phone, status: 'skipped', message: 'Same email as the student - give the parent their own email.' });
          continue;
        }

        const { data: existing } = await adminClient
          .from('profiles')
          .select('id, role, name, email')
          .eq('email', email)
          .maybeSingle();

        let parentId: string;
        let tempPassword: string | null = null;
        let status: 'created' | 'existing';

        if (existing) {
          if (existing.role !== 'parent') {
            results.push({
              name, email, phone: parent.phone, status: 'skipped',
              message: `This email already belongs to a ${existing.role} account, so it cannot be used for a parent.`,
            });
            continue;
          }
          parentId = existing.id;
          status = 'existing';
        } else {
          tempPassword = generateTempPassword();
          const { data: created, error: createErr } = await adminClient.auth.admin.createUser({
            email,
            password: tempPassword,
            email_confirm: true,
            user_metadata: { role: 'parent', name, phone: parent.phone || null },
          });
          if (createErr || !created?.user) {
            results.push({ name, email, phone: parent.phone, status: 'failed', message: createErr?.message || 'Could not create the account.' });
            continue;
          }
          parentId = created.user.id;
          status = 'created';
        }

        const { error: linkErr } = await adminClient
          .from('parent_students')
          .upsert(
            { parent_id: parentId, student_id: studentId, is_primary: index === 0 },
            { onConflict: 'parent_id,student_id' },
          );
        if (linkErr) {
          results.push({ name, email, phone: parent.phone, status: 'failed', message: `Account ready, but linking to the student failed: ${linkErr.message}` });
          continue;
        }

        results.push({ id: parentId, name, email, phone: parent.phone, status, tempPassword });
      }

      return json({ success: true, studentName: application.name, parents: results });
    }

    return json({ success: false, message: `Unknown action: ${action}` }, 400);
  } catch (err) {
    return json({ success: false, message: (err as Error).message || 'Unexpected error' }, 500);
  }
});
