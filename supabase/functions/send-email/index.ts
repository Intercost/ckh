// Supabase Edge Function: send-email
//
// Sends every email the CKH portal needs (application confirmations, admission
// decisions, teacher/parent credentials, interview invitations, ...) through
// Resend. It replaces the old browser-side EmailJS calls: the Resend API key
// lives ONLY here, as the secret RESEND_API_KEY, and never reaches the browser.
//
// The two HTML layouts are the same designs the school used on EmailJS:
//   layout "received"  - "Application Received" card with the big reference box
//                        and an Application Details table (applicant confirmation
//                        and the admissions-team notice)
//   layout "decision"  - the general notice layout (decisions, credentials,
//                        interview invitations, more-info requests, ...)
//
// Request (POST, JSON):
//   {
//     "to":        "person@example.com",          // required, one address
//     "subject":   "Your CKH admission ...",       // required
//     "text":      "Plain text body ...",          // required, newlines are kept
//     "toName":    "Jane Doe",                     // optional, used for "Dear ..."
//     "heading":   "Admission Decision: Approved", // optional, title in the header
//     "refNumber": "ADM-1234",                     // optional reference
//     "extra":     "Reference: ADM-1234 | ...",    // optional details line
//     "replyTo":   "admissions@ckhinternationalschool.com", // optional
//     "layout":    "received" | "decision"         // optional, default "decision"
//   }
//
// Response: 200 { ok: true, id } | 4xx/5xx { ok: false, error }
//
// Deploy:
//   supabase functions deploy send-email
//
// Secrets (set once, never commit them):
//   RESEND_API_KEY   - Resend key with "Sending access"
//   ALLOWED_ORIGINS  - already set (same secret the other functions use)
// Optional:
//   FROM_EMAIL       - defaults to "CKH Admission Team <admissions@ckhinternationalschool.com>"

const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') ?? '';
const FROM_EMAIL = Deno.env.get('FROM_EMAIL') ?? 'CKH Admission Team <admissions@ckhinternationalschool.com>';
const DEFAULT_REPLY_TO = 'admissions@ckhinternationalschool.com';
const SCHOOL_LOGO = 'https://www.ckhinternationalschool.com/ckh-nobg.png';
const HELP_WHATSAPP = '+254 791 197 950';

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

function json(req: Request, status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeadersFor(req), 'Content-Type': 'application/json' },
  });
}

// ---------------------------------------------------------------------------
// Light abuse protection. This endpoint is reachable from the public
// application pages, so it must not become an open mail relay.
//   - the request must come from an allowed site origin
//   - one recipient per call, size caps on every field
//   - best-effort rate limit per caller IP (per function instance)
// ---------------------------------------------------------------------------
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_PER_IP = 30;
const hits = new Map<string, number[]>();
// Per-recipient cap (longer window): one address can never be mail-bombed
// through this endpoint even from many IPs.
const RECIPIENT_WINDOW_MS = 60 * 60 * 1000;
const RATE_MAX_PER_RECIPIENT = 10;
const recipientHits = new Map<string, number[]>();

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

function recipientLimited(to: string): boolean {
  const now = Date.now();
  const recent = (recipientHits.get(to) ?? []).filter((t) => now - t < RECIPIENT_WINDOW_MS);
  if (recent.length >= RATE_MAX_PER_RECIPIENT) {
    recipientHits.set(to, recent);
    return true;
  }
  recent.push(now);
  recipientHits.set(to, recent);
  if (recipientHits.size > 5000) {
    for (const [k, v] of recipientHits) if (v.every((t) => now - t >= RECIPIENT_WINDOW_MS)) recipientHits.delete(k);
  }
  return false;
}

const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;

function clean(value: unknown, max: number): string {
  return String(value ?? '')
    // deno-lint-ignore no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .trim()
    .slice(0, max);
}

// Single-line values (subject, names) must never contain line breaks, which
// would allow header injection.
function oneLine(value: unknown, max: number): string {
  return clean(value, max).replace(/[\r\n]+/g, ' ');
}

// ---------------------------------------------------------------------------
// HTML layouts (the school's own EmailJS designs)
// ---------------------------------------------------------------------------
function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Escapes the text, then turns web addresses into clickable links.
function richText(text: string): string {
  return esc(text.replace(/\r\n/g, '\n'))
    // "**bold**" markers (used by the interview invite's demo-lesson topic
    // line) become <strong>; everything else stays plain escaped text.
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)\]])/g, (url) => {
      return `<a href="${url}" style="color:#a97c22;text-decoration:underline;">${url}</a>`;
    });
}

// Plain-text version: "**bold**" markers are formatting only - drop them.
function plainText(text: string): string {
  return text.replace(/\*\*([^*\n]+)\*\*/g, '$1');
}

interface MailParts {
  heading: string;   // title shown in the header (decision layout)
  toName: string;
  greet: boolean;    // show "Dear {name},"
  text: string;      // body
  refNumber: string;
  extra: string;
}

// Layout 1: "Application Received" - reference box + application details table.
function buildReceivedHtml(p: MailParts): string {
  const dear = p.greet
    ? `<p style="margin: 0 0 20px; color: #14213d; font-size: 16px;">Dear <strong>${esc(p.toName)}</strong>,</p>`
    : '';
  const refCard = p.refNumber
    ? `<div style="background: #071b3a; border-radius: 12px; padding: 20px 24px; margin-bottom: 24px; text-align: center;">
      <div style="font-size: 11px; color: rgba(255,255,255,0.45); letter-spacing: 0.14em; text-transform: uppercase; margin-bottom: 8px;">Your Application Reference</div>
      <div style="font-family: 'Courier New', monospace; font-size: 26px; font-weight: 800; color: #e3c47c; letter-spacing: 0.12em;">${esc(p.refNumber)}</div>
      <div style="font-size: 11px; color: rgba(255,255,255,0.35); margin-top: 6px;">Keep this safe &mdash; you may need it when following up</div>
    </div>`
    : '';
  const detailsRows = `
        <tr>
          <td style="color:#888; padding: 5px 0; width:140px; vertical-align:top;">Type</td>
          <td style="color:#14213d; font-weight:600;">${esc(p.heading)}</td>
        </tr>${p.extra ? `
        <tr>
          <td style="color:#888; padding: 5px 0; vertical-align:top;">Details</td>
          <td style="color:#14213d; font-weight:600;">${esc(p.extra)}</td>
        </tr>` : ''}`;
  return `<div style="font-family: 'Segoe UI', system-ui, Arial, sans-serif; font-size: 15px; max-width: 560px; margin: 0 auto; background: #f5f2ea;">

  <div style="background: #0f3060; background: linear-gradient(135deg, #071b3a 0%, #0f3060 100%); padding: 32px 32px 24px; border-radius: 14px 14px 0 0; text-align: center;">
    <img src="${SCHOOL_LOGO}" alt="CKH International School" width="84" height="84" style="display:block;margin:0 auto 14px auto;border:0;width:84px;height:84px;">
    <div style="font-size: 11px; color: #c9a13a; letter-spacing: 0.18em; text-transform: uppercase; margin-bottom: 10px;">CKH International School</div>
    <div style="display: inline-block; background: rgba(201,161,58,0.15); border: 1px solid rgba(201,161,58,0.35); border-radius: 50px; padding: 6px 18px; margin-bottom: 18px;">
      <span style="font-size: 12px; color: #e3c47c; letter-spacing: 0.1em;">&#10022; Admissions Office &#10022;</span>
    </div>
    <h1 style="margin: 0; color: #ffffff; font-size: 24px; font-weight: 700; letter-spacing: 0.01em;">Application Received</h1>
    <p style="margin: 10px 0 0; color: rgba(255,255,255,0.55); font-size: 13px;">We're glad you reached out to us</p>
  </div>

  <div style="height: 4px; background: #c9a13a; background: linear-gradient(90deg, #c9a13a, #e3c47c, #c9a13a);"></div>

  <div style="background: #ffffff; padding: 36px 32px;">

    ${dear}

    <div style="white-space: pre-line; margin: 0 0 24px; color: #3d4f6b; line-height: 1.75;">${richText(p.text)}</div>

    ${refCard}

    <div style="background: #faf8f2; border: 1px solid #e8e0cc; border-left: 4px solid #c9a13a; border-radius: 8px; padding: 18px 20px; margin-bottom: 28px;">
      <div style="font-size: 11px; color: #a97c22; letter-spacing: 0.1em; text-transform: uppercase; margin-bottom: 12px; font-weight: 700;">Application Details</div>
      <table style="width:100%; border-collapse:collapse; font-size:14px;">${detailsRows}
      </table>
    </div>

    <p style="margin: 0 0 8px; color: #4a5674; font-size: 13.5px; line-height: 1.7;">
      If you have any questions, you can reply to this email or contact our admissions team directly.
    </p>
    <p style="margin: 0; color: #4a5674; font-size: 13.5px;">
      We look forward to welcoming you to CKH International School.
    </p>

    <div style="margin-top: 32px; padding-top: 24px; border-top: 1px solid #eee;">
      <p style="margin:0; color:#14213d; font-weight:700;">The Admissions Team</p>
      <p style="margin:4px 0 0; color:#888; font-size:13px;">CKH International School</p>
      <p style="margin:4px 0 0; font-size:13px;">
        <a href="mailto:${DEFAULT_REPLY_TO}" style="color:#a97c22; text-decoration:none;">${DEFAULT_REPLY_TO}</a>
      </p>
    </div>

  </div>

  <div style="background: #071b3a; padding: 20px 32px; border-radius: 0 0 14px 14px; text-align: center;">
    <img src="${SCHOOL_LOGO}" alt="CKH International School" width="56" height="56" style="display:block;margin:0 auto 10px auto;border:0;width:56px;height:56px;">
    <p style="margin: 0 0 6px; font-size: 11px; color: #8d97ab; letter-spacing: 0.08em; text-transform: uppercase;">
      This is an automated message from CKH International School
    </p>
    <p style="margin: 0; font-size: 11px; color: #6b7690;">
      &copy; ${new Date().getFullYear()} CKH International School. All rights reserved.
    </p>
  </div>

</div>`;
}

// Layout 2: general notice (decisions, credentials, interview, more-info...).
function buildDecisionHtml(p: MailParts): string {
  const dear = p.greet ? `<p style="margin:0 0 16px 0;">Dear ${esc(p.toName)},</p>` : '';
  const details = p.extra
    ? `<div style="background:#f8f4ea;border:1px solid #e3d9bd;border-radius:10px;padding:14px 16px;font-size:13.5px;color:#4a5674;">
        <strong style="color:#0a274f;">Application details</strong><br>
        ${esc(p.extra)}
      </div>`
    : '';
  const refLine = p.refNumber ? `<br>\n      Reference: ${esc(p.refNumber)}` : '';
  return `<div style="margin:0;padding:24px 12px;background:#f3efe4;font-family:Arial,Helvetica,sans-serif;">
  <div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;">
    <div style="background:#0a274f;padding:34px 28px;text-align:center;border-bottom:4px solid #c9a13a;">
      <img src="${SCHOOL_LOGO}" alt="CKH International School" width="84" height="84" style="display:block;margin:0 auto 14px auto;border:0;width:84px;height:84px;">
      <div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#e3c47c;">CKH International School</div>
      <div style="font-size:24px;font-weight:bold;color:#ffffff;margin-top:14px;">${esc(p.heading || 'Message from CKH')}</div>
      <div style="font-size:14px;color:#b9c3d6;margin-top:6px;">Admissions Office</div>
    </div>
    <div style="padding:30px 28px;color:#14213d;font-size:15px;line-height:1.6;">
      ${dear}
      <div style="white-space:pre-line;margin:0 0 20px 0;">${richText(p.text)}</div>
      ${details}
      <p style="margin:22px 0 0 0;font-size:13.5px;color:#4a5674;">Questions? Reply to this email or message our help line on WhatsApp: ${HELP_WHATSAPP}.</p>
    </div>
    <div style="background:#0a274f;padding:16px 28px;text-align:center;font-size:12px;color:#b9c3d6;">
      <img src="${SCHOOL_LOGO}" alt="CKH International School" width="56" height="56" style="display:block;margin:0 auto 10px auto;border:0;width:56px;height:56px;">
      CKH International School &middot; Admissions Office${refLine}
    </div>
  </div>
</div>`;
}

// ---------------------------------------------------------------------------
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeadersFor(req) });
  }
  if (req.method !== 'POST') return json(req, 405, { ok: false, error: 'Method not allowed' });

  const origin = req.headers.get('Origin') ?? '';
  if (!isAllowedOrigin(origin)) return json(req, 403, { ok: false, error: 'Origin not allowed' });

  if (!RESEND_API_KEY) {
    console.error('[send-email] RESEND_API_KEY is not set');
    return json(req, 500, { ok: false, error: 'Email service is not configured' });
  }

  const ip = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown';
  if (rateLimited(ip)) return json(req, 429, { ok: false, error: 'Too many emails sent. Please wait a few minutes.' });

  let payload: Record<string, unknown>;
  try {
    payload = await req.json();
  } catch {
    return json(req, 400, { ok: false, error: 'Invalid JSON' });
  }

  const to = oneLine(payload.to, 254).toLowerCase();
  const subject = oneLine(payload.subject, 200);
  const text = clean(payload.text, 45000);
  const toName = oneLine(payload.toName, 120);
  const heading = oneLine(payload.heading, 160);
  const refNumber = oneLine(payload.refNumber, 60);
  const extra = oneLine(payload.extra, 600);
  const layout = payload.layout === 'received' ? 'received' : 'decision';
  const replyToRaw = oneLine(payload.replyTo, 254).toLowerCase();
  const replyTo = EMAIL_RE.test(replyToRaw) ? replyToRaw : DEFAULT_REPLY_TO;

  if (!EMAIL_RE.test(to)) return json(req, 400, { ok: false, error: 'A valid recipient email is required' });
  if (recipientLimited(to)) return json(req, 429, { ok: false, error: 'Too many emails to this address. Please wait a while.' });
  if (!subject) return json(req, 400, { ok: false, error: 'Subject is required' });
  if (!text) return json(req, 400, { ok: false, error: 'Message body is required' });

  // "Dear Name," unless the message already opens with its own greeting.
  const greet = !!toName && !/^(hello|dear|hi)\b/i.test(text);
  const parts: MailParts = { heading, toName, greet, text, refNumber, extra };
  const html = layout === 'received' ? buildReceivedHtml(parts) : buildDecisionHtml(parts);

  const plain =
    `${greet ? `Dear ${toName},\n\n` : ''}${plainText(text)}` +
    (refNumber ? `\n\nReference: ${refNumber}` : '') +
    (extra ? `\n${extra}` : '') +
    `\n\n-- \nCKH International School, Admissions Office\nHelp line (WhatsApp): ${HELP_WHATSAPP}`;

  const resendRes = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: FROM_EMAIL,
      to: [to],
      subject,
      reply_to: replyTo,
      html,
      text: plain,
    }),
  });

  const data = await resendRes.json().catch(() => ({}));
  if (!resendRes.ok) {
    console.error('[send-email] Resend error', resendRes.status, JSON.stringify(data));
    // 429 from Resend = daily/monthly quota used up (or sending too fast). The browser
    // reads `quota: true` and sends this email through EmailJS instead.
    if (resendRes.status === 429) {
      return json(req, 429, { ok: false, quota: true, error: (data && (data.message || data.error)) || 'Email quota reached.' });
    }
    return json(req, 502, { ok: false, error: (data && (data.message || data.error)) || 'The email could not be sent.' });
  }
  return json(req, 200, { ok: true, id: data.id ?? null });
});
