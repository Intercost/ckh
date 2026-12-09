// Supabase Edge Function: resend-webhook
//
// Receives delivery events from Resend (Svix-signed webhooks) and records
// them in public.email_delivery_events so the admin UI can show real
// delivery state ("Email delivered" / "Bounced - check address") instead
// of implying delivery from "the provider accepted the request".
//
// Resend dashboard setup (manual step):
//   1. Resend > Webhooks > Add endpoint:
//        https://<project-ref>.supabase.co/functions/v1/resend-webhook
//   2. Subscribe to: email.delivered, email.bounced, email.complained,
//      email.delivery_delayed (optionally email.sent too)
//   3. Copy the signing secret (whsec_...) and set it:
//        supabase secrets set RESEND_WEBHOOK_SECRET=whsec_...
//
// Request: POST, raw JSON body + svix-id / svix-timestamp / svix-signature
//   headers (Resend signs `${svix-id}.${svix-timestamp}.${body}`).
// Response: 200 { ok: true } | 401 bad signature | 400 bad payload
//
// Deploy:
//   supabase functions deploy resend-webhook

import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const WEBHOOK_SECRET = Deno.env.get('RESEND_WEBHOOK_SECRET') ?? '';

const db = createClient(SUPABASE_URL, SERVICE_ROLE, {
  auth: { persistSession: false, autoRefreshToken: false },
});

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Verifies the Svix signature Resend attaches to every webhook call.
async function verifySignature(rawBody: string, req: Request): Promise<boolean> {
  if (!WEBHOOK_SECRET) return false; // not configured -> reject everything
  const id = req.headers.get('svix-id');
  const ts = req.headers.get('svix-timestamp');
  const sigHeader = req.headers.get('svix-signature');
  if (!id || !ts || !sigHeader) return false;

  // Reject stale deliveries (5 minute tolerance, same as Svix).
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() / 1000 - tsNum) > 300) return false;

  const secret = WEBHOOK_SECRET.startsWith('whsec_')
    ? WEBHOOK_SECRET.slice('whsec_'.length)
    : WEBHOOK_SECRET;
  let keyBytes: Uint8Array;
  try {
    keyBytes = b64ToBytes(secret);
  } catch (_) {
    return false;
  }

  const key = await crypto.subtle.importKey(
    'raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign(
    'HMAC', key, new TextEncoder().encode(`${id}.${ts}.${rawBody}`));
  const expected = bytesToB64(new Uint8Array(sig));

  // Header can carry several "v1,<sig>" space-separated signatures.
  return sigHeader.split(/\s+/).some((part) => {
    const comma = part.indexOf(',');
    if (comma < 0) return false;
    return part.slice(0, comma) === 'v1' && timingSafeEqual(part.slice(comma + 1), expected);
  });
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ ok: false, error: 'method_not_allowed' }), {
      status: 405, headers: { 'Content-Type': 'application/json' },
    });
  }

  const rawBody = await req.text();
  if (!(await verifySignature(rawBody, req))) {
    return new Response(JSON.stringify({ ok: false, error: 'bad_signature' }), {
      status: 401, headers: { 'Content-Type': 'application/json' },
    });
  }

  let event: any;
  try {
    event = JSON.parse(rawBody);
  } catch (_) {
    return new Response(JSON.stringify({ ok: false, error: 'bad_json' }), {
      status: 400, headers: { 'Content-Type': 'application/json' },
    });
  }

  const type = String(event?.type || '');
  const data = event?.data || {};
  // Store the short event name ('delivered', 'bounced', ...) - the UI and
  // review queries match on these.
  const shortEvent = type.startsWith('email.') ? type.slice('email.'.length) : type;
  if (!shortEvent) {
    return new Response(JSON.stringify({ ok: false, error: 'no_event_type' }), {
      status: 400, headers: { 'Content-Type': 'application/json' },
    });
  }

  const recipients: string[] = Array.isArray(data.to)
    ? data.to
    : (data.to ? [data.to] : []);
  const emails = recipients
    .map((e) => String(e || '').trim().toLowerCase())
    .filter((e) => e.includes('@'));
  if (!emails.length) {
    // Nothing to record (e.g. an event type we don't track) - still 200 so
    // Resend doesn't retry forever.
    return new Response(JSON.stringify({ ok: true, recorded: 0 }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }

  const detail = {
    subject: data.subject ?? null,
    from: data.from ?? null,
    bounce: data.bounce ?? null,
    failed: data.failed ?? null,
  };

  const rows = emails.map((email) => ({
    email,
    email_id: data.email_id ? String(data.email_id) : null,
    event: shortEvent.slice(0, 40),
    detail,
  }));

  const { error } = await db.from('email_delivery_events').insert(rows);
  if (error) {
    console.error('resend-webhook insert failed:', error.message);
    // 500 so Resend retries the delivery.
    return new Response(JSON.stringify({ ok: false, error: 'insert_failed' }), {
      status: 500, headers: { 'Content-Type': 'application/json' },
    });
  }

  return new Response(JSON.stringify({ ok: true, recorded: rows.length }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
});
