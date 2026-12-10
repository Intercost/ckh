// Supabase Edge Function: class-reminders
//
// Called every minute by pg_cron (migration_69). Finds virtual_classes whose
// scheduled_at falls inside the next ~15-20 minutes and emails each eligible
// student a reminder with the class name, teacher, EAT time and join link.
//
// Recipients:
//   - one-to-one class (student_id set, migration_67): ONLY that student
//   - course class: students enrolled (course_enrollments) in a course
//     taught by the class's teacher or matching the class subject
//
// Sent-once: a class_reminders_sent row is claimed (unique class_id+student)
// BEFORE sending; the row is removed again if the send fails so the next
// tick retries. Delivery outcomes are tracked by resend-webhook (migration_65).
//
// Auth: requires header x-cron-secret matching the CRON_SECRET secret.
// Deploy: supabase functions deploy class-reminders
// Secrets: CRON_SECRET (shared with the pg_cron job), RESEND_API_KEY,
//          FROM_EMAIL (optional, same default as send-email)

import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const CRON_SECRET = Deno.env.get('CRON_SECRET') ?? '';
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') ?? '';
const FROM_EMAIL = Deno.env.get('FROM_EMAIL') ?? 'CKH Admission Team <admissions@ckhinternationalschool.com>';

const db = createClient(SUPABASE_URL, SERVICE_ROLE, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const REMIND_MIN = 14;   // start reminding 14 minutes before
const REMIND_MAX = 20;   // stop once the class is 20 minutes out (or started)

function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

function eatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString('en-GB', {
      timeZone: 'Africa/Nairobi', weekday: 'long', day: 'numeric', month: 'long',
      hour: 'numeric', minute: '2-digit', hour12: true,
    });
  } catch { return iso; }
}

async function sendReminder(to: string, toName: string, cls: any, joinUrl: string) {
  const subject = `Reminder: ${cls.title || 'your CKH live class'} starts soon`;
  const text =
    `Hello ${toName},\n\n` +
    `This is a reminder that your live class "${cls.title || 'Live class'}" with ${cls.teacher_name || 'your teacher'} ` +
    `starts at ${eatTime(cls.scheduled_at)} (East Africa Time).\n\n` +
    `Join here: ${joinUrl}\n\n` +
    `See you in class!\nCKH International School`;
  const html =
    `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#1f2937;">` +
    `<h2 style="color:#071b3a;">Your class starts soon</h2>` +
    `<p>Hello ${esc(toName)},</p>` +
    `<p>This is a reminder that your live class <strong>${esc(cls.title || 'Live class')}</strong> with ` +
    `<strong>${esc(cls.teacher_name || 'your teacher')}</strong> starts at ` +
    `<strong>${esc(eatTime(cls.scheduled_at))}</strong> (East Africa Time).</p>` +
    `<p><a href="${esc(joinUrl)}" style="display:inline-block;background:#c9a13a;color:#071b3a;` +
    `padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:bold;">Join the class</a></p>` +
    `<p style="color:#6b7280;font-size:13px;">Or copy this link: ${esc(joinUrl)}</p>` +
    `<p>See you in class!<br>CKH International School</p></div>`;

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: FROM_EMAIL, to: [to], subject, text, html }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`resend ${res.status}: ${body.slice(0, 200)}`);
  }
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ ok: false, error: 'method_not_allowed' }), { status: 405 });
  }
  if (!CRON_SECRET || req.headers.get('x-cron-secret') !== CRON_SECRET) {
    return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), { status: 401 });
  }
  if (!RESEND_API_KEY) {
    return new Response(JSON.stringify({ ok: false, error: 'resend_not_configured' }), { status: 500 });
  }

  const now = Date.now();
  const from = new Date(now + REMIND_MIN * 60000).toISOString();
  const to = new Date(now + REMIND_MAX * 60000).toISOString();

  const { data: classes, error: clsErr } = await db
    .from('virtual_classes')
    .select('id, title, subject, teacher_id, teacher_name, scheduled_at, duration_minutes, room_name, student_id, started_at')
    .gte('scheduled_at', from)
    .lte('scheduled_at', to)
    .is('started_at', null);
  if (clsErr) {
    console.error('class-reminders query failed:', clsErr.message);
    return new Response(JSON.stringify({ ok: false, error: 'query_failed' }), { status: 500 });
  }
  if (!classes || !classes.length) {
    return new Response(JSON.stringify({ ok: true, sent: 0 }), { status: 200 });
  }

  // Already-sent pairs for these classes.
  const classIds = classes.map(c => String(c.id));
  const { data: already } = await db
    .from('class_reminders_sent')
    .select('class_id, student_id')
    .in('class_id', classIds);
  const sentSet = new Set((already || []).map(r => `${r.class_id}:${r.student_id}`));

  let sent = 0, failed = 0;
  for (const cls of classes) {
    const joinUrl = `https://meet.jit.si/ckh-${cls.room_name}`;

    // Resolve recipients.
    let studentIds: string[] = [];
    if (cls.student_id) {
      studentIds = [cls.student_id];                       // one-to-one
    } else {
      // Course class: students enrolled in this teacher's courses (or a
      // course matching the class subject).
      let q = db.from('course_enrollments').select('student_id');
      const { data: teacherCourses } = await db
        .from('courses').select('id').eq('teacher_id', cls.teacher_id);
      const courseIds = (teacherCourses || []).map(c => c.id);
      if (courseIds.length) q = q.in('course_id', courseIds);
      const { data: enr } = await q;
      studentIds = [...new Set((enr || []).map(e => e.student_id))];
    }
    if (!studentIds.length) continue;

    const { data: students } = await db
      .from('profiles').select('id, name, email')
      .in('id', studentIds).eq('role', 'student');

    for (const st of (students || [])) {
      const email = String(st.email || '').trim().toLowerCase();
      if (!email || !email.includes('@')) continue;
      const key = `${cls.id}:${st.id}`;
      if (sentSet.has(key)) continue;

      // Claim the slot first so a concurrent tick cannot double-send.
      const { error: insErr } = await db.from('class_reminders_sent')
        .insert({ class_id: String(cls.id), student_id: st.id, email });
      if (insErr) continue; // unique violation = already claimed

      try {
        await sendReminder(email, st.name || 'student', cls, joinUrl);
        sent++;
      } catch (e) {
        failed++;
        console.error('reminder send failed:', cls.id, st.id, (e as Error).message);
        // Release the claim so the next tick retries.
        await db.from('class_reminders_sent')
          .delete().eq('class_id', String(cls.id)).eq('student_id', st.id);
      }
    }
  }

  return new Response(JSON.stringify({ ok: true, sent, failed, classes: classes.length }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
});
