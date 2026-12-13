// Supabase Edge Function: upload-application-document
//
// The ONLY way files may enter the private 'applications' storage bucket.
// The bucket's anonymous INSERT policy was removed (migration_61); every
// upload now goes through here so the real file type is checked server-side
// by magic bytes - the browser's accept= attribute and the declared mime
// type are both untrusted hints.
//
// Request: POST multipart/form-data
//   applicationId  - e.g. "JOB-4821" (required; the ref the application
//                    will be / was saved under - sanitized, never trusted
//                    as a path)
//   docKey         - one of: tsc, cv, certificate, idPassport, response,
//                    registration, attachment  (chooses the allowed types)
//   file           - the file itself (required)
//
// Response: 200 { success:true, path, name, type, ext }
//           4xx/5xx { success:false, error }   (never a stack trace)
//
// Rules (mirrors the task spec):
//   idPassport            -> PDF, JPG, PNG            max 5 MB
//   tsc, certificate,
//   response, registration,
//   attachment            -> PDF, JPG, PNG            max 10 MB
//   cv                    -> PDF, DOCX (macro-free)   max 10 MB
//
// Abuse protection:
//   - Origin allow-list (same ALLOWED_ORIGINS secret as send-email)
//   - per-IP rate limit (best effort, per instance): 20 uploads / hour
//   - max 8 stored files per application id
//   - the storage path is generated HERE:
//       <applicationId>/<docKey>/<random>.<real extension>
//     any client-supplied path or filename is ignored
//   - blocked attempts are written to public.security_events (service role)
//
// Deploy:
//   supabase functions deploy upload-application-document
//
// Secrets: SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY are
// injected by Supabase; ALLOWED_ORIGINS is the same secret the other
// functions use. No other secrets.

import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const BUCKET = 'applications';

// ---------------------------------------------------------------------------
// CORS - identical allow-list approach to send-email / manage-*-account.
// ---------------------------------------------------------------------------
const CONFIGURED_ORIGINS = (Deno.env.get('ALLOWED_ORIGINS') ?? '')
  .split(',').map((o) => o.trim()).filter(Boolean);
const DEV_ORIGINS = ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:5500', 'http://127.0.0.1:5500'];

function isAllowedOrigin(origin: string): boolean {
  return [...CONFIGURED_ORIGINS, ...DEV_ORIGINS].includes(origin);
}

function corsHeadersFor(req: Request): Record<string, string> {
  const requestOrigin = req.headers.get('Origin') ?? '';
  const allowOrigin = isAllowedOrigin(requestOrigin) ? requestOrigin : (CONFIGURED_ORIGINS[0] ?? '');
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey, x-client-info',
    'Vary': 'Origin',
  };
}

function json(req: Request, status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeadersFor(req), 'Content-Type': 'application/json' },
  });
}

// ---------------------------------------------------------------------------
// Rate limit: per caller IP, best effort (each function instance keeps its
// own map - same pattern as send-email).
// ---------------------------------------------------------------------------
const RATE_WINDOW_MS = 60 * 60 * 1000;
const RATE_MAX_PER_IP = 20;
const hits = new Map<string, number[]>();

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX_PER_IP) {
    hits.set(ip, recent);
    return true;
  }
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (v.every((t) => now - t >= RATE_WINDOW_MS)) hits.delete(k);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Security event log (best effort - never blocks the upload path).
// ---------------------------------------------------------------------------
async function logSecurityEvent(db: ReturnType<typeof createClient>, event: string, detail: Record<string, unknown>) {
  try {
    await db.from('security_events').insert({
      actor_id: null,
      actor_role: 'anon',
      event,
      detail,
    });
  } catch (_) { /* table may not exist yet - never fail the request over it */ }
}

// ---------------------------------------------------------------------------
// Type rules
// ---------------------------------------------------------------------------
const DOC_RULES: Record<string, { label: string; kinds: string[]; maxBytes: number; keepFileName?: boolean; adminOnly?: boolean }> = {
  idPassport:   { label: 'National ID / Passport',        kinds: ['pdf', 'jpg', 'png'], maxBytes: 5 * 1024 * 1024 },
  tsc:          { label: 'Teacher registration certificate (TSC)', kinds: ['pdf', 'jpg', 'png'], maxBytes: 10 * 1024 * 1024 },
  certificate:  { label: 'Academic Certificate',         kinds: ['pdf', 'jpg', 'png'], maxBytes: 10 * 1024 * 1024 },
  response:     { label: 'Document',                     kinds: ['pdf', 'jpg', 'png'], maxBytes: 10 * 1024 * 1024, keepFileName: true },
  registration: { label: 'Teacher registration certificate (TSC)', kinds: ['pdf', 'jpg', 'png'], maxBytes: 10 * 1024 * 1024 },
  attachment:   { label: 'Attachment',                   kinds: ['pdf', 'jpg', 'png', 'docx'], maxBytes: 10 * 1024 * 1024, keepFileName: true, adminOnly: true },
  cv:           { label: 'CV / Resume',                  kinds: ['pdf', 'docx'],       maxBytes: 10 * 1024 * 1024 },
};

const KIND_INFO: Record<string, { ext: string; mime: string; name: string }> = {
  pdf:  { ext: 'pdf',  mime: 'application/pdf',                                                        name: 'PDF document' },
  jpg:  { ext: 'jpg',  mime: 'image/jpeg',                                                             name: 'JPEG image' },
  png:  { ext: 'png',  mime: 'image/png',                                                              name: 'PNG image' },
  docx: { ext: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', name: 'Word document' },
};

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,60}$/;
const MAX_FILES_PER_APPLICATION = 8;

function startsWithBytes(buf: Uint8Array, bytes: number[]): boolean {
  if (buf.length < bytes.length) return false;
  return bytes.every((b, i) => buf[i] === b);
}

function containsAscii(haystack: Uint8Array, needle: string): boolean {
  const n = new TextEncoder().encode(needle);
  outer: for (let i = 0; i + n.length <= haystack.length; i++) {
    for (let j = 0; j < n.length; j++) if (haystack[i + j] !== n[j]) continue outer;
    return true;
  }
  return false;
}

// Inspect the raw bytes and return the real kind, or null when the file is
// not an allowed type at all.
function detectKind(buf: Uint8Array): string | null {
  // PDF: "%PDF-"
  if (startsWithBytes(buf, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'pdf';
  // JPEG: FF D8 FF
  if (startsWithBytes(buf, [0xff, 0xd8, 0xff])) return 'jpg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (startsWithBytes(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  // DOCX: a ZIP package. Must look like a Word document and must NOT carry
  // macros, embedded binaries or external relationships.
  if (startsWithBytes(buf, [0x50, 0x4b, 0x03, 0x04]) || startsWithBytes(buf, [0x50, 0x4b, 0x05, 0x06]) || startsWithBytes(buf, [0x50, 0x4b, 0x07, 0x08])) {
    const risky = [
      'vbaProject.bin', 'word/vbaProject', 'macrosheet', 'externallink',
      'word/embeddings/', '.exe', 'oleobject', 'activeX',
      // NB: word/webSettings.xml is deliberately not listed - Word writes it into
      // ordinary documents, and blocking it rejected genuine CVs.
    ];
    // Scan the whole file: zip entry names are stored uncompressed in the
    // central directory even when the contents are deflated.
    for (const marker of risky) {
      if (containsAscii(buf, marker)) return null;
    }
    if (containsAscii(buf, 'word/document.xml') && containsAscii(buf, '[Content_Types].xml')) return 'docx';
    return null; // some other zip (xlsx, plain zip, renamed exe, ...) - reject
  }
  return null;
}

// ---------------------------------------------------------------------------
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeadersFor(req) });
  }
  if (req.method !== 'POST') return json(req, 405, { success: false, error: 'Method not allowed' });

  const origin = req.headers.get('Origin') ?? '';
  if (!isAllowedOrigin(origin)) return json(req, 403, { success: false, error: 'Origin not allowed' });

  const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

  const ip = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown';
  if (rateLimited(ip)) {
    await logSecurityEvent(db, 'upload_rate_limited', { ip });
    return json(req, 429, { success: false, error: 'Too many uploads. Please wait a while and try again.' });
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json(req, 400, { success: false, error: 'Invalid upload request.' });
  }

  const applicationId = String(form.get('applicationId') ?? '').trim();
  // Match the key case-insensitively but keep the canonical spelling: DOC_RULES
  // has camelCase keys ('idPassport'), and plain lower-casing made every
  // National ID / Passport upload fail with "Unsupported document type".
  const rawKey = String(form.get('docKey') ?? '').trim().toLowerCase();
  const docKey = Object.keys(DOC_RULES).find((k) => k.toLowerCase() === rawKey) ?? rawKey;
  const file = form.get('file');

  const rule = DOC_RULES[docKey];
  if (!SAFE_ID_RE.test(applicationId)) {
    return json(req, 400, { success: false, error: 'A valid application reference is required.' });
  }
  if (!rule) {
    return json(req, 400, { success: false, error: 'Unsupported document type.' });
  }

  // 'attachment' uploads are for admins attaching documents on an
  // applicant's behalf (admin/teachers.html). Verify the caller's JWT and
  // require a people/full admin scope - same rule as the bucket policies.
  if (rule.adminOnly) {
    const authHeader = req.headers.get('Authorization') ?? '';
    const callerClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user: caller } } = await callerClient.auth.getUser();
    let allowed = false;
    if (caller) {
      const { data: profile } = await callerClient
        .from('profiles').select('role, admin_scope').eq('id', caller.id).maybeSingle();
      const scope = (profile?.admin_scope as string | undefined) || 'full';
      allowed = !!profile && profile.role === 'admin' && (scope === 'full' || scope === 'people');
    }
    if (!allowed) {
      await logSecurityEvent(db, 'upload_adminonly_denied', { applicationId, docKey, ip });
      return json(req, 403, { success: false, error: 'Admin access required for this document type.' });
    }
  }
  if (!(file instanceof File)) {
    return json(req, 400, { success: false, error: 'No file was received.' });
  }
  if (file.size === 0) {
    return json(req, 400, { success: false, error: 'The file is empty.' });
  }
  if (file.size > rule.maxBytes) {
    const mb = Math.round(rule.maxBytes / (1024 * 1024));
    return json(req, 413, { success: false, error: `${rule.label} must be ${mb} MB or smaller.` });
  }

  // Per-application file cap (counts what is already stored under the id).
  try {
    const prefix = `${applicationId}/`;
    const { data: listed } = await db.storage.from(BUCKET).list(prefix, { limit: 100 });
    const folders = (listed ?? []).filter((o) => o.id === null); // "folders" have null id
    let count = 0;
    for (const folder of folders.slice(0, MAX_FILES_PER_APPLICATION)) {
      const { data: inner } = await db.storage.from(BUCKET).list(`${prefix}${folder.name}/`, { limit: 50 });
      count += (inner ?? []).filter((o) => o.id !== null).length;
      if (count >= MAX_FILES_PER_APPLICATION) break;
    }
    if (count >= MAX_FILES_PER_APPLICATION) {
      await logSecurityEvent(db, 'upload_app_limit', { applicationId, docKey });
      return json(req, 429, { success: false, error: 'This application already has the maximum number of documents.' });
    }
  } catch (_) { /* listing failed - the per-IP limit still applies */ }

  // Read the bytes and verify the REAL type.
  const buf = new Uint8Array(await file.arrayBuffer());
  const kind = detectKind(buf);
  if (!kind || !rule.kinds.includes(kind)) {
    await logSecurityEvent(db, 'upload_rejected_type', { applicationId, docKey, declaredMime: file.type, size: file.size, ip });
    const allowed = rule.kinds.map((k) => KIND_INFO[k].name).join(' or ');
    return json(req, 415, {
      success: false,
      error: `That file is not an allowed ${rule.label.toLowerCase()} format. Please upload ${allowed}.`,
    });
  }

  const info = KIND_INFO[kind];
  const storagePath = `${applicationId}/${docKey}/${crypto.randomUUID()}.${info.ext}`;

  const { error: upErr } = await db.storage.from(BUCKET).upload(storagePath, buf, {
    contentType: info.mime,
    upsert: false,
  });
  if (upErr) {
    console.error('[upload-application-document] storage error', upErr.message);
    return json(req, 502, { success: false, error: 'The file could not be stored. Please try again.' });
  }

  return json(req, 200, {
    success: true,
    path: storagePath,
    // `name` is what admins see; the real extension always comes from the
    // generated storage path (never trusted from the client's filename).
    name: rule.keepFileName
      ? (String(file.name || 'document').replace(/[^\w.\- ]+/g, '_').slice(0, 80) || 'document')
      : rule.label,
    type: info.mime,
    ext: info.ext,
    size: file.size,
  });
});
