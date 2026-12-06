// Supabase Edge Function: recordings
// NOTE: files are stored in the private Supabase Storage bucket 'ckh-recordings' (no R2 / no extra secrets).
//
// Backend for browser-based class recording. The teacher's browser records
// the class and uploads 5-minute parts straight to a PRIVATE Cloudflare R2
// bucket using short-lived signed links this function hands out. Metadata
// (which class, which parts, gaps, expiry) lives in Supabase tables created by
// migration_17_class_recordings.sql.
//
// Teacher actions : begin, sign_part, confirm_part, event
// Admin actions   : list, sign_playback, set_keep, delete_recording, purge
// System          : purge (called with the service-role key, e.g. by pg_cron)
//
// Deploy:
//   supabase functions deploy recordings
//
// Secrets (set once, never commit them):
//   supabase secrets set R2_ACCOUNT_ID=...  R2_ACCESS_KEY_ID=...  \
//     R2_SECRET_ACCESS_KEY=...  R2_BUCKET=ckh-recordings  RETENTION_DAYS=7
// Optional:
//   supabase secrets set RECORDING_START_DATE=2026-12-07
//     (classes started before this date are not listed as "not recorded")
// ALLOWED_ORIGINS must already include your live site (same secret the
// manage-teacher-account function uses).

import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const BUCKET = 'ckh-recordings';   // private Supabase Storage bucket
const RETENTION_DAYS = Math.max(1, Number(Deno.env.get('RETENTION_DAYS') ?? '7') || 7);
const RECORDING_START_DATE = Deno.env.get('RECORDING_START_DATE') ?? '';

const UPLOAD_LINK_SECONDS = 15 * 60;   // teacher upload links
const PLAYBACK_LINK_SECONDS = 2 * 60 * 60; // admin playback links
const MAX_PARTS_PER_RECORDING = 400;   // ~33 hours of 5-minute parts

const db = createClient(SUPABASE_URL, SERVICE_ROLE, {
  auth: { persistSession: false, autoRefreshToken: false },
});


// ---------------------------------------------------------------------------
// CORS - same allow-list approach as manage-teacher-account.
// ---------------------------------------------------------------------------
const CONFIGURED_ORIGINS = (Deno.env.get('ALLOWED_ORIGINS') ?? '')
  .split(',').map((o) => o.trim()).filter(Boolean);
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

// ---------------------------------------------------------------------------
// Storage helpers (Supabase Storage)
// ---------------------------------------------------------------------------
// Signed upload link for one object (the browser PUTs the part to it).
async function signedUploadUrl(key: string): Promise<string> {
  const { data, error } = await db.storage.from(BUCKET).createSignedUploadUrl(key, { upsert: true });
  if (error || !data) throw new Error(error?.message ?? 'Could not create upload link');
  return data.signedUrl;
}

// Short-lived link the admin's player uses to read one part.
async function signedPlaybackUrl(key: string, expiresSeconds: number): Promise<string> {
  const { data, error } = await db.storage.from(BUCKET).createSignedUrl(key, expiresSeconds);
  if (error || !data) throw new Error(error?.message ?? 'Could not create playback link');
  return data.signedUrl;
}

async function deleteObject(key: string): Promise<boolean> {
  const { error } = await db.storage.from(BUCKET).remove([key]);
  return !error;
}
// Delete every stored object of one recording, then its rows. If any object
// fails to delete the rows are kept so the next purge retries.
async function destroyRecording(recordingId: string): Promise<boolean> {
  const { data: parts } = await db
    .from('class_recording_parts').select('object_key').eq('recording_id', recordingId);
  let allGone = true;
  for (const p of parts ?? []) {
    try {
      if (!(await deleteObject(p.object_key))) allGone = false;
    } catch {
      allGone = false;
    }
  }
  if (!allGone) return false;
  const { error } = await db.from('class_recordings').delete().eq('id', recordingId);
  return !error;
}

async function purgeExpired(): Promise<number> {
  let removed = 0;

  const { data: expired } = await db
    .from('class_recordings').select('id')
    .eq('keep', false)
    .not('expires_at', 'is', null)
    .lt('expires_at', new Date().toISOString())
    .limit(25);
  for (const rec of expired ?? []) {
    if (await destroyRecording(rec.id)) removed++;
  }

  // Parts that were signed but never confirmed (upload failed / tab closed).
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { data: orphans } = await db
    .from('class_recording_parts').select('id, object_key')
    .eq('uploaded', false).lt('created_at', cutoff).limit(50);
  for (const o of orphans ?? []) {
    try {
      if (await deleteObject(o.object_key)) {
        await db.from('class_recording_parts').delete().eq('id', o.id);
      }
    } catch { /* retried next time */ }
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Misc helpers
// ---------------------------------------------------------------------------
const TEACHER_EVENTS = new Set([
  'share_stopped', 'share_resumed', 'mic_lost', 'page_closed', 'ended', 'upload_failed',
]);

function addDays(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

async function logEvent(recordingId: string, event: string, detail: string | null = null) {
  await db.from('class_recording_events').insert({ recording_id: recordingId, event, detail });
}

// ---------------------------------------------------------------------------
Deno.serve(async (req) => {
  const CORS = corsHeadersFor(req);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...CORS } });

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (req.method !== 'POST') return json({ success: false, message: 'Method not allowed' }, 405);

  // ---- who is calling? ----------------------------------------------------
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  const isSystem = token !== '' && token === SERVICE_ROLE;

  let userId = '';
  let role = '';
  let userName = '';
  let adminScope = 'full';
  if (!isSystem) {
    const { data: { user }, error: authErr } = await db.auth.getUser(token);
    if (authErr || !user) return json({ success: false, message: 'Not signed in' }, 401);
    // admin_scope only exists after migration_43 - fall back if missing.
    let { data: profile } = await db.from('profiles').select('role, name, admin_scope').eq('id', user.id).single();
    if (!profile) {
      const fallback = await db.from('profiles').select('role, name').eq('id', user.id).single();
      profile = fallback.data;
    }
    if (!profile) return json({ success: false, message: 'Profile not found' }, 403);
    userId = user.id;
    role = profile.role;
    userName = profile.name;
    adminScope = (profile.admin_scope as string | undefined) || 'full';
  }

  let body: Record<string, any>;
  try {
    body = await req.json();
  } catch {
    return json({ success: false, message: 'Invalid request body' }, 400);
  }
  const action = String(body.action ?? '');

  // Class-recording management belongs to the Admissions & Staff scope
  // (admin/recordings.html); isSystem (service role / pg_cron) always passes.
  const isAdmin = isSystem || (role === 'admin' && ['full', 'people'].includes(adminScope));
  const requireTeacher = () => role === 'teacher';

  try {
    // =====================================================================
    // TEACHER: begin (or resume) the recording for a class
    // =====================================================================
    if (action === 'begin') {
      if (!requireTeacher()) return json({ success: false, message: 'Teacher access required' }, 403);
      const classId = String(body.class_id ?? '');
      if (!classId) return json({ success: false, message: 'class_id is required' }, 400);

      const { data: cls } = await db.from('virtual_classes').select('*').eq('id', classId).maybeSingle();
      if (!cls) return json({ success: false, message: 'Class not found' }, 404);
      if (String(cls.teacher_id) !== userId) {
        return json({ success: false, message: 'This is not your class' }, 403);
      }

      let { data: rec } = await db.from('class_recordings').select('*').eq('class_id', classId).maybeSingle();
      let resumed = false;
      if (!rec) {
        const { data: created, error } = await db.from('class_recordings').insert({
          class_id: classId,
          teacher_id: userId,
          teacher_name: cls.teacher_name ?? userName,
          class_title: cls.title ?? null,
          subject: cls.subject ?? null,
          grade: cls.grade ?? null,
          scheduled_at: cls.scheduled_at ?? null,
          duration_minutes: cls.duration_minutes ?? null,
          status: 'recording',
          expires_at: addDays(RETENTION_DAYS),
        }).select('*').single();
        if (error || !created) return json({ success: false, message: error?.message ?? 'Could not start recording' }, 500);
        rec = created;
      } else {
        resumed = true;
        await db.from('class_recordings')
          .update({ status: 'recording', updated_at: new Date().toISOString() }).eq('id', rec.id);
      }

      const { data: last } = await db
        .from('class_recording_parts').select('part_index')
        .eq('recording_id', rec.id).order('part_index', { ascending: false }).limit(1);
      const nextIndex = last && last.length ? last[0].part_index + 1 : 0;

      await logEvent(rec.id, resumed ? 'resumed' : 'started');
      return json({ success: true, recording_id: rec.id, next_part_index: nextIndex, resumed });
    }

    // =====================================================================
    // TEACHER: get a signed upload link for one part
    // =====================================================================
    if (action === 'sign_part') {
      if (!requireTeacher()) return json({ success: false, message: 'Teacher access required' }, 403);
      const recordingId = String(body.recording_id ?? '');
      const partIndex = Number(body.part_index);
      if (!recordingId || !Number.isInteger(partIndex) || partIndex < 0 || partIndex >= MAX_PARTS_PER_RECORDING) {
        return json({ success: false, message: 'Invalid part' }, 400);
      }

      const { data: rec } = await db.from('class_recordings')
        .select('id, teacher_id').eq('id', recordingId).maybeSingle();
      if (!rec || String(rec.teacher_id) !== userId) {
        return json({ success: false, message: 'Recording not found' }, 404);
      }

      const { data: existing } = await db.from('class_recording_parts')
        .select('id, object_key, uploaded').eq('recording_id', recordingId).eq('part_index', partIndex).maybeSingle();

      let partId: string;
      let key: string;
      if (existing) {
        if (existing.uploaded) return json({ success: false, message: 'This part is already uploaded' }, 409);
        partId = existing.id;
        key = existing.object_key;
      } else {
        key = `${recordingId}/${String(partIndex).padStart(4, '0')}-${crypto.randomUUID().slice(0, 8)}.webm`;
        const { data: created, error } = await db.from('class_recording_parts')
          .insert({ recording_id: recordingId, part_index: partIndex, object_key: key })
          .select('id').single();
        if (error || !created) return json({ success: false, message: error?.message ?? 'Could not register part' }, 500);
        partId = created.id;
      }

      const uploadUrl = await signedUploadUrl(key);
      return json({ success: true, part_id: partId, upload_url: uploadUrl });
    }

    // =====================================================================
    // TEACHER: tell us the part finished uploading
    // =====================================================================
    if (action === 'confirm_part') {
      if (!requireTeacher()) return json({ success: false, message: 'Teacher access required' }, 403);
      const partId = String(body.part_id ?? '');
      const { data: part } = await db.from('class_recording_parts')
        .select('id, recording_id').eq('id', partId).maybeSingle();
      if (!part) return json({ success: false, message: 'Part not found' }, 404);
      const { data: rec } = await db.from('class_recordings')
        .select('id, teacher_id').eq('id', part.recording_id).maybeSingle();
      if (!rec || String(rec.teacher_id) !== userId) {
        return json({ success: false, message: 'Part not found' }, 404);
      }
      await db.from('class_recording_parts').update({
        uploaded: true,
        size_bytes: Number(body.size_bytes) || null,
        duration_seconds: Number(body.duration_seconds) || null,
      }).eq('id', partId);
      await db.from('class_recordings').update({ updated_at: new Date().toISOString() }).eq('id', rec.id);
      return json({ success: true });
    }

    // =====================================================================
    // TEACHER: log an event (share stopped, share resumed, class ended ...)
    // =====================================================================
    if (action === 'event') {
      if (!requireTeacher()) return json({ success: false, message: 'Teacher access required' }, 403);
      const recordingId = String(body.recording_id ?? '');
      const event = String(body.event ?? '');
      if (!TEACHER_EVENTS.has(event)) return json({ success: false, message: 'Unknown event' }, 400);

      const { data: rec } = await db.from('class_recordings')
        .select('id, teacher_id, gap_count').eq('id', recordingId).maybeSingle();
      if (!rec || String(rec.teacher_id) !== userId) {
        return json({ success: false, message: 'Recording not found' }, 404);
      }

      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (event === 'share_stopped' || event === 'page_closed') {
        patch.status = 'stopped';
        patch.gap_count = (rec.gap_count ?? 0) + 1;
      } else if (event === 'share_resumed') {
        patch.status = 'recording';
      } else if (event === 'ended') {
        patch.status = 'ended';
      }
      await db.from('class_recordings').update(patch).eq('id', recordingId);
      await logEvent(recordingId, event, body.detail ? String(body.detail).slice(0, 300) : null);
      return json({ success: true });
    }

    // =====================================================================
    // ADMIN actions
    // =====================================================================
    if (['list', 'sign_playback', 'set_keep', 'delete_recording', 'purge'].includes(action)) {
      if (!isAdmin) return json({ success: false, message: 'Admin access required' }, 403);

      if (action === 'purge') {
        const removed = await purgeExpired();
        return json({ success: true, removed });
      }

      if (action === 'list') {
        try { await purgeExpired(); } catch { /* best effort */ }

        const { data: recs } = await db.from('class_recordings')
          .select('*').order('created_at', { ascending: false }).limit(200);
        const recordings = recs ?? [];
        const ids = recordings.map((r) => r.id);

        let parts: any[] = [];
        let events: any[] = [];
        if (ids.length) {
          parts = (await db.from('class_recording_parts')
            .select('recording_id, part_index, size_bytes, duration_seconds')
            .in('recording_id', ids).eq('uploaded', true)).data ?? [];
          events = (await db.from('class_recording_events')
            .select('recording_id, event, detail, created_at')
            .in('recording_id', ids).order('created_at', { ascending: true })).data ?? [];
        }

        const out = recordings.map((r) => {
          const myParts = parts.filter((p) => p.recording_id === r.id);
          return {
            ...r,
            part_count: myParts.length,
            recorded_seconds: myParts.reduce((s, p) => s + (p.duration_seconds ?? 0), 0),
            size_bytes: myParts.reduce((s, p) => s + Number(p.size_bytes ?? 0), 0),
            events: events.filter((e) => e.recording_id === r.id),
          };
        });

        // Classes that were started but have no recording at all.
        let since = RECORDING_START_DATE ? new Date(RECORDING_START_DATE).toISOString() : '';
        if (!since && recordings.length) {
          since = recordings.reduce((min, r) => (r.created_at < min ? r.created_at : min), recordings[0].created_at);
        }
        let unrecorded: any[] = [];
        if (since) {
          const { data: started } = await db.from('virtual_classes')
            .select('id, title, teacher_name, scheduled_at, duration_minutes, started_at')
            .not('started_at', 'is', null).gte('started_at', since)
            .order('started_at', { ascending: false }).limit(200);
          const recorded = new Set(recordings.map((r) => String(r.class_id)));
          unrecorded = (started ?? []).filter((c) => !recorded.has(String(c.id)));
        }

        return json({ success: true, retention_days: RETENTION_DAYS, recordings: out, unrecorded });
      }

      if (action === 'sign_playback') {
        const recordingId = String(body.recording_id ?? '');
        const { data: parts } = await db.from('class_recording_parts')
          .select('part_index, object_key, duration_seconds')
          .eq('recording_id', recordingId).eq('uploaded', true).order('part_index', { ascending: true });
        const signed = [];
        for (const p of parts ?? []) {
          signed.push({
            part_index: p.part_index,
            duration_seconds: p.duration_seconds,
            url: await signedPlaybackUrl(p.object_key, PLAYBACK_LINK_SECONDS),
          });
        }
        return json({ success: true, parts: signed });
      }

      if (action === 'set_keep') {
        const recordingId = String(body.recording_id ?? '');
        const keep = body.keep === true;
        await db.from('class_recordings').update({
          keep,
          expires_at: keep ? null : addDays(RETENTION_DAYS),
          updated_at: new Date().toISOString(),
        }).eq('id', recordingId);
        await logEvent(recordingId, keep ? 'admin_keep' : 'admin_unkeep', userName || null);
        return json({ success: true });
      }

      if (action === 'delete_recording') {
        const recordingId = String(body.recording_id ?? '');
        const ok = await destroyRecording(recordingId);
        if (!ok) return json({ success: false, message: 'Some files could not be deleted. Try again in a moment.' }, 500);
        return json({ success: true });
      }
    }

    return json({ success: false, message: `Unknown action: ${action}` }, 400);
  } catch (err) {
    return json({ success: false, message: (err as Error).message || 'Unexpected error' }, 500);
  }
});
