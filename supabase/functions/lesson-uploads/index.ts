// Supabase Edge Function: lesson-uploads
//
// Backend for the "Lessons Tracker". The teacher records the class with
// Jitsi, then uploads the finished file from the portal. The file goes
// straight from the teacher's browser to the SCHOOL's Google Drive; this
// function only:
//   * holds the school's Google credentials (never sent to the browser),
//   * opens a one-time resumable upload session in the school's Drive folder,
//   * registers the finished file in the `lesson_recordings` table,
//   * deletes recordings (Drive file + row).
//
// Actions
//   status        any signed-in user  -> { configured }
//   start_upload  teacher             -> { session_url, drive_name }
//   finish_upload teacher             -> { recording }
//   delete        owner teacher/admin -> { success }
//
// Deploy:
//   supabase functions deploy lesson-uploads
//
// Secrets (set once, NEVER commit them, see LESSON_RECORDINGS_SETUP.md):
//   supabase secrets set GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... GOOGLE_REFRESH_TOKEN=...
// Optional:
//   supabase secrets set DRIVE_FOLDER_NAME="CKH Lesson Recordings"
//   supabase secrets set MAX_UPLOAD_GB=4
// ALLOWED_ORIGINS must already include your live site (same secret the other
// functions use).

import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const G_CLIENT_ID = Deno.env.get('GOOGLE_CLIENT_ID') ?? '';
const G_CLIENT_SECRET = Deno.env.get('GOOGLE_CLIENT_SECRET') ?? '';
const G_REFRESH_TOKEN = Deno.env.get('GOOGLE_REFRESH_TOKEN') ?? '';
const FOLDER_NAME = Deno.env.get('DRIVE_FOLDER_NAME') ?? 'CKH Lesson Recordings';
const MAX_UPLOAD_BYTES = Math.max(1, Number(Deno.env.get('MAX_UPLOAD_GB') ?? '4') || 4) * 1024 ** 3;

const CONFIGURED = Boolean(G_CLIENT_ID && G_CLIENT_SECRET && G_REFRESH_TOKEN);

const db = createClient(SUPABASE_URL, SERVICE_ROLE, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// ---------------------------------------------------------------------------
// CORS - same allow-list approach as the other functions.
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

// ---------------------------------------------------------------------------
// Google Drive helpers
// ---------------------------------------------------------------------------
let cachedToken: { token: string; expiresAt: number } | null = null;

async function accessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.token;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: G_CLIENT_ID,
      client_secret: G_CLIENT_SECRET,
      refresh_token: G_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) {
    throw new Error('Could not sign in to Google Drive: ' + (j.error_description || j.error || res.status));
  }
  cachedToken = { token: j.access_token, expiresAt: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return cachedToken.token;
}

async function driveFetch(url: string, init: RequestInit = {}, extraHeaders: Record<string, string> = {}) {
  const token = await accessToken();
  return fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers as Record<string, string> ?? {}), ...extraHeaders } });
}

// The folder all recordings go into. Created once and remembered in
// lesson_drive_settings. (The app only has the narrow "drive.file" scope, so
// it works inside a folder that IT created - which is why we create it.)
async function recordingsFolderId(): Promise<string> {
  const read = async () => (await db.from('lesson_drive_settings').select('value').eq('key', 'folder_id').maybeSingle()).data?.value as string | undefined;
  const existing = await read();
  if (existing) return existing;

  const res = await driveFetch('https://www.googleapis.com/drive/v3/files?fields=id&supportsAllDrives=true', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.id) throw new Error('Could not create the Drive folder: ' + (j?.error?.message ?? res.status));

  await db.from('lesson_drive_settings').upsert({ key: 'folder_id', value: j.id }, { onConflict: 'key', ignoreDuplicates: true });
  return (await read()) ?? j.id;   // if two requests raced, both use the one that was saved
}

// ---------------------------------------------------------------------------
// Misc helpers
// ---------------------------------------------------------------------------
function cleanName(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150);
}

function extensionFor(fileName: string, mime: string): string {
  const m = /\.([a-z0-9]{2,5})$/i.exec(fileName ?? '');
  if (m && ['webm', 'mp4', 'mkv', 'mov', 'm4a', 'mp3', 'ogg', 'wav'].includes(m[1].toLowerCase())) return m[1].toLowerCase();
  if (mime.includes('mp4')) return 'mp4';
  if (mime.includes('matroska')) return 'mkv';
  if (mime.includes('quicktime')) return 'mov';
  return 'webm';
}

const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);

// ---------------------------------------------------------------------------
Deno.serve(async (req) => {
  const CORS = corsHeadersFor(req);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...CORS } });

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (req.method !== 'POST') return json({ success: false, message: 'Method not allowed' }, 405);

  // ---- who is calling? ----------------------------------------------------
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  const { data: { user }, error: authErr } = await db.auth.getUser(token);
  if (authErr || !user) return json({ success: false, message: 'Not signed in' }, 401);
  // admin_scope only exists after migration_43 - fall back if the column is missing.
  let { data: profile } = await db.from('profiles').select('role, name, admin_scope').eq('id', user.id).single();
  if (!profile) {
    const fallback = await db.from('profiles').select('role, name').eq('id', user.id).single();
    profile = fallback.data;
  }
  if (!profile) return json({ success: false, message: 'Profile not found' }, 403);
  const userId = user.id as string;
  const role = profile.role as string;
  const userName = (profile.name as string) ?? '';
  // Recording management belongs to the Admissions & Staff scope; a missing
  // admin_scope column/value means 'full' (pre-migration_43 behaviour).
  const adminScope = (profile.admin_scope as string | undefined) || 'full';
  const isScopedAdmin = role === 'admin' && ['full', 'people'].includes(adminScope);

  let body: Record<string, any>;
  try {
    body = await req.json();
  } catch {
    return json({ success: false, message: 'Invalid request body' }, 400);
  }
  const action = String(body.action ?? '');

  try {
    if (action === 'status') {
      return json({ success: true, configured: CONFIGURED });
    }

    const notReady = () => json({
      success: false,
      not_configured: true,
      message: 'Lesson storage is not connected yet. Please ask the school admin to finish the Google Drive setup.',
    }, 503);

    // =====================================================================
    // TEACHER: open a one-time resumable upload session in the school Drive
    // =====================================================================
    if (action === 'start_upload') {
      if (role !== 'teacher') return json({ success: false, message: 'Teacher access required' }, 403);
      if (!CONFIGURED) return notReady();

      const sizeBytes = Number(body.size_bytes);
      const mime = String(body.mime_type || 'video/webm').toLowerCase();
      if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return json({ success: false, message: 'The file is empty.' }, 400);
      if (sizeBytes > MAX_UPLOAD_BYTES) {
        return json({ success: false, message: `This file is larger than ${Math.round(MAX_UPLOAD_BYTES / 1024 ** 3)} GB, which is the upload limit.` }, 400);
      }
      if (!mime.startsWith('video/') && !mime.startsWith('audio/')) {
        return json({ success: false, message: 'Please choose a video file (.webm or .mp4).' }, 400);
      }

      const classId = body.class_id ? String(body.class_id) : '';
      if (classId) {
        const { data: cls } = await db.from('virtual_classes').select('id, teacher_id').eq('id', classId).maybeSingle();
        if (!cls) return json({ success: false, message: 'Class not found' }, 404);
        if (String(cls.teacher_id) !== userId) return json({ success: false, message: 'This is not your class' }, 403);
      }

      const base = cleanName(body.name) || cleanName(`Lesson - ${userName}`);
      const driveName = `${base}.${extensionFor(String(body.original_file_name ?? ''), mime)}`;
      const folder = await recordingsFolderId();

      // Passing the browser's Origin here makes the returned session URL
      // accept direct uploads from that site (CORS).
      const requestOrigin = req.headers.get('Origin') ?? '';
      const originHeader: Record<string, string> = isAllowedOrigin(requestOrigin) ? { Origin: requestOrigin } : {};

      const init = await driveFetch(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=UTF-8' },
          body: JSON.stringify({ name: driveName, parents: [folder], mimeType: mime }),
        },
        {
          'X-Upload-Content-Type': mime,
          'X-Upload-Content-Length': String(sizeBytes),
          ...originHeader,
        },
      );
      if (!init.ok) {
        const j = await init.json().catch(() => ({}));
        return json({ success: false, message: 'Drive refused the upload: ' + (j?.error?.message ?? init.status) }, 502);
      }
      const sessionUrl = init.headers.get('Location');
      if (!sessionUrl) return json({ success: false, message: 'Drive did not return an upload link.' }, 502);

      return json({ success: true, session_url: sessionUrl, drive_name: driveName });
    }

    // =====================================================================
    // TEACHER: the browser finished uploading - register the file
    // =====================================================================
    if (action === 'finish_upload') {
      if (role !== 'teacher') return json({ success: false, message: 'Teacher access required' }, 403);
      if (!CONFIGURED) return notReady();

      const lessonDate = String(body.lesson_date ?? '');
      if (!isDate(lessonDate)) return json({ success: false, message: 'Lesson date is missing.' }, 400);
      const title = cleanName(body.title);
      if (!title) return json({ success: false, message: 'Lesson title is missing.' }, 400);

      const classId = body.class_id ? String(body.class_id) : '';
      let cls: any = null;
      if (classId) {
        const { data } = await db.from('virtual_classes').select('*').eq('id', classId).maybeSingle();
        if (!data || String(data.teacher_id) !== userId) return json({ success: false, message: 'This is not your class' }, 403);
        cls = data;
      }

      const folder = await recordingsFolderId();
      let fileId = String(body.drive_file_id ?? '').trim();

      // Fallback: the browser could not read the final response, so look the
      // file up by the name we gave it (only files this app made are visible).
      if (!fileId && body.file_name) {
        const q = `name = '${String(body.file_name).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' and '${folder}' in parents and trashed = false`;
        const r = await driveFetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&orderBy=createdTime desc&pageSize=1&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true`);
        const j = await r.json().catch(() => ({}));
        fileId = j?.files?.[0]?.id ?? '';
      }
      if (!fileId || !/^[\w-]{10,}$/.test(fileId)) {
        return json({ success: false, message: 'Could not find the uploaded file in Drive. Please try the upload again.' }, 400);
      }

      const metaRes = await driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?fields=id,name,size,parents,trashed&supportsAllDrives=true`);
      const meta = await metaRes.json().catch(() => ({}));
      if (!metaRes.ok || !meta.id || meta.trashed || !(meta.parents ?? []).includes(folder)) {
        return json({ success: false, message: 'That file is not in the school recordings folder.' }, 400);
      }

      const { data: already } = await db.from('lesson_recordings').select('id').eq('drive_file_id', fileId).maybeSingle();
      if (already) return json({ success: false, message: 'This file has already been registered.' }, 409);

      // Anyone with the link can watch. The link is only shown to signed-in
      // staff and approved students (database row security).
      const perm = await driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}/permissions?supportsAllDrives=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({ role: 'reader', type: 'anyone', allowFileDiscovery: false }),
      });
      if (!perm.ok) {
        const j = await perm.json().catch(() => ({}));
        return json({ success: false, message: 'Uploaded, but sharing the video failed: ' + (j?.error?.message ?? perm.status) }, 502);
      }

      const { data: row, error: insErr } = await db.from('lesson_recordings').insert({
        class_id: classId || null,
        teacher_id: userId,
        teacher_name: cls?.teacher_name ?? userName,
        title,
        file_name: meta.name ?? null,
        subject: cleanName(body.subject ?? cls?.subject ?? '') || null,
        grade: cleanName(body.grade ?? cls?.grade ?? '') || null,
        lesson_date: lessonDate,
        scheduled_at: cls?.scheduled_at ?? (body.scheduled_at ? String(body.scheduled_at) : null),
        duration_minutes: cls?.duration_minutes ?? (Number(body.duration_minutes) || null),
        notes: body.notes ? String(body.notes).slice(0, 1000) : null,
        drive_file_id: fileId,
        drive_url: `https://drive.google.com/file/d/${fileId}/view`,
        size_bytes: Number(meta.size) || Number(body.size_bytes) || null,
      }).select('*').single();
      if (insErr || !row) {
        // Do not leave a publicly link-shared Drive file behind if metadata could
        // not be committed to the portal database.
        await driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?supportsAllDrives=true`, { method: 'DELETE' }).catch(() => null);
        return json({ success: false, message: insErr?.message ?? 'Could not save the recording.' }, 500);
      }

      return json({ success: true, recording: row });
    }

    // =====================================================================
    // ADMIN ONLY: delete a recording (Drive file + row). Teachers can upload
    // and view their own recordings but can no longer delete them.
    // =====================================================================
    if (action === 'delete') {
      if (!CONFIGURED) return notReady();
      const id = String(body.id ?? '');
      const { data: row } = await db.from('lesson_recordings').select('id, teacher_id, drive_file_id').eq('id', id).maybeSingle();
      if (!row) return json({ success: false, message: 'Recording not found' }, 404);
      if (!isScopedAdmin) return json({ success: false, message: 'Only an administrator can delete a recording.' }, 403);

      if (CONFIGURED) {
        const r = await driveFetch(`https://www.googleapis.com/drive/v3/files/${row.drive_file_id}?supportsAllDrives=true`, { method: 'DELETE' });
        if (!r.ok && r.status !== 404) {
          const j = await r.json().catch(() => ({}));
          return json({ success: false, message: 'Could not delete the file in Drive: ' + (j?.error?.message ?? r.status) }, 502);
        }
      }
      const { error } = await db.from('lesson_recordings').delete().eq('id', id);
      if (error) return json({ success: false, message: error.message }, 500);
      return json({ success: true });
    }

    return json({ success: false, message: `Unknown action: ${action}` }, 400);
  } catch (err) {
    return json({ success: false, message: (err as Error).message || 'Unexpected error' }, 500);
  }
});
