/**
 * CKH International School — Email Service (Resend)
 * Handles confirmation emails for student and teacher applications.
 *
 * Emails go out through Resend first (Supabase Edge Function `send-email`,
 * which holds the secret RESEND_API_KEY) and fall back to EmailJS when Resend
 * is over its daily quota or unavailable. See "Hybrid sending" below.
 * The function names below are unchanged from the old EmailJS version, so no
 * page needs to change. (The params below keep their old names.)
 *
 * Parameters used:
 *   {{to_name}}           — recipient's name
 *   {{to_email}}          — recipient's email address
 *   {{ref_number}}        — application reference number  e.g. ADM-1234 / JOB-5678
 *   {{application_type}}  — e.g. "Student Application" or "Teacher Application"
 *   {{message}}           — body paragraph (varies per recipient)
 *   {{extra_details}}     — optional extra line (programme, grade, etc.)
 *   {{reply_to}}          — reply-to address
 */

// ---------------------------------------------------------------------------
// Hybrid sending: Resend first, EmailJS as the backup.
//   1. Every email is tried on Resend (Supabase Edge Function `send-email`).
//   2. If Resend is out of quota (free plan: 100/day), down, or unreachable,
//      the same email is sent through EmailJS instead (the original templates).
//   3. After a quota/outage failure this browser skips Resend for a few minutes
//      so each email is not delayed; it then tries Resend again, so once the
//      daily quota resets, sending moves back to Resend by itself.
// Real problems (bad address, missing fields) are NOT retried on EmailJS.
// ---------------------------------------------------------------------------
const EMAILJS_PUBLIC_KEY            = 'qgK5ln7VTxefX0Ciw';   // public by design
const EMAILJS_SERVICE_ID            = 'service_q74cetv';
const EMAILJS_TEMPLATE_ID           = 'template_7reiyko';  // "Application Received" layout
const EMAILJS_DECISION_TEMPLATE_ID  = 'template_r7d8tvu';  // general notice layout (subject = {{subject}})
const RESEND_SKIP_KEY               = 'ckh_resend_skip_until';
const RESEND_SKIP_MS                = 10 * 60 * 1000;

async function resendSend(p) {
    let skipUntil = 0;
    try { skipUntil = Number(localStorage.getItem(RESEND_SKIP_KEY) || 0); } catch (e) { /* storage blocked */ }

    if (Date.now() >= skipUntil) {
        try {
            const out = await sendViaResend(p);
            try { localStorage.removeItem(RESEND_SKIP_KEY); } catch (e) { /* ignore */ }
            return out;
        } catch (err) {
            if (!err || !err.fallback) throw err;   // a real error: do not retry elsewhere
            try { localStorage.setItem(RESEND_SKIP_KEY, String(Date.now() + RESEND_SKIP_MS)); } catch (e) { /* ignore */ }
            console.warn('[Email] Resend unavailable (' + (err.message || 'error') + '). Sending through EmailJS instead.');
        }
    }
    return sendViaEmailJS(p);
}

// Backup route: EmailJS REST API (no SDK needed). Uses the old template params.
async function sendViaEmailJS(p) {
    const params = {
        to_name:          p.to_name,
        to_email:         p.to_email,
        ref_number:       p.ref_number,
        application_type: p.application_type,
        subject:          p.subject,
        // EmailJS templates render {{message}} as literal text - strip the
        // "**bold**" markers the Resend HTML path turns into <strong>.
        message:          String(p.message || '').replace(/\*\*([^*\n]+)\*\*/g, '$1'),
        extra_details:    p.extra_details,
        reply_to:         p.reply_to
    };
    const res = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            service_id:      EMAILJS_SERVICE_ID,
            template_id:     p.layout === 'received' ? EMAILJS_TEMPLATE_ID : EMAILJS_DECISION_TEMPLATE_ID,
            user_id:         EMAILJS_PUBLIC_KEY,
            template_params: params
        })
    });
    if (!res.ok) {
        let msg = '';
        try { msg = await res.text(); } catch (e) { /* ignore */ }
        const err = new Error(msg || 'The email could not be sent.');
        err.text = err.message;
        throw err;
    }
    return { ok: true, via: 'emailjs' };
}

// Primary route: one email through the `send-email` Edge Function (Resend).
// `p` uses the old EmailJS parameter names: to_email, to_name, subject,
// message, application_type, ref_number, reply_to. Throws on failure with
// err.text / err.message set; err.fallback = true when EmailJS should take over.
async function sendViaResend(p) {
    const base = (typeof SUPABASE_URL !== 'undefined') ? SUPABASE_URL : 'https://uihyoelzilsnizuyrgoj.supabase.co';
    const anon  = (typeof SUPABASE_ANON_KEY !== 'undefined') ? SUPABASE_ANON_KEY : '';
    const ref   = String(p.ref_number || '');
    const isAppRef = /^[A-Z]{2,5}-\d+/.test(ref);
    const extra = String(p.extra_details || '');
    const payload = {
        to:        p.to_email,
        toName:    p.to_name || '',
        subject:   p.subject || (`${p.application_type || 'Message'}${isAppRef ? ` (${ref})` : ''} - CKH International School`),
        text:      p.message,
        heading:   p.application_type || '',
        refNumber: ref,
        extra:     extra === 'Login details' ? '' : extra,   // placeholder text, not worth a details box
        replyTo:   p.reply_to || '',
        layout:    p.layout === 'received' ? 'received' : 'decision'
    };
    let res;
    try {
        res = await fetch(`${base}/functions/v1/send-email`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'apikey': anon, 'Authorization': `Bearer ${anon}` },
            body: JSON.stringify(payload)
        });
    } catch (netErr) {
        const err = new Error('Could not reach the email service.');
        err.text = err.message;
        err.fallback = true;   // offline / blocked: let EmailJS try
        throw err;
    }
    let data = {};
    try { data = await res.json(); } catch (e) { /* non-JSON error body */ }
    if (!res.ok || !data.ok) {
        const err = new Error(data.error || 'The email could not be sent.');
        err.text = err.message;
        // quota/rate limit from Resend (data.quota) or a server-side failure => back up on EmailJS
        err.fallback = !!data.quota || res.status >= 500;
        throw err;
    }
    return data;
}

// Returns `list` with duplicate recipients removed. Matching is
// case-insensitive and trimmed; empty addresses are dropped. Accepts plain
// email strings or objects with an `email`/`toEmail` property. Use it for any
// action that could email the same person twice (e.g. a student application
// that also sends a copy to each parent/guardian).
function dedupeEmailRecipients(list) {
    const seen = new Set();
    const out = [];
    (list || []).forEach(r => {
        const raw = typeof r === 'string' ? r : (r && (r.email != null ? r.email : r.toEmail));
        const email = String(raw == null ? '' : raw).trim().toLowerCase();
        if (!email || seen.has(email)) return;
        seen.add(email);
        out.push(r);
    });
    return out;
}
// Public page where teacher applicants follow their application (reference + email)
const TRACK_URL = 'https://www.ckhinternationalschool.com/track-application.html';
// Public written-interview page (migration_56). Emailed to the candidate when an
// admin presses "Open form and send link". Clean URL - the ?ref= is the
// candidate's own application reference, not a tracking parameter.
const INTERVIEW_FORM_URL = 'https://ckhinternationalschool.com/interview-form.html';
// Application notices go to the admissions team mailbox; also the reply-to on outgoing emails
const ADMIN_EMAIL         = 'admissions@ckhinternationalschool.com';
// School owner mailbox - receives teacher-application recommendations from the
// admin "Recommend" action. Single source of truth: change it here only.
const OWNER_EMAIL         = 'calebikwara.ceo@ckhinternationalschool.com';

/** Kept as a no-op so any page that still calls it keeps working. Resend needs no browser SDK. */
function initEmailJS() {}

/**
 * Sends two emails:
 *   1. A confirmation to the applicant.
 *   2. A new-application notification to the admin.
 *
 * @param {object} opts
 * @param {string} opts.toName           - Applicant's full name
 * @param {string} opts.toEmail          - Applicant's email address
 * @param {string} opts.refNumber        - Application reference  e.g. "ADM-1234"
 * @param {string} opts.applicationType  - "Student Application" | "Teacher Application"
 * @param {string} [opts.extraDetails]   - Optional extra line shown in both emails
 * @param {boolean} [opts.notifyStaff]   - Send the staff notice to the admissions team (default true).
 *                                         Pass false for extra copies (e.g. to a parent) so the team
 *                                         gets only one notice per application.
 */
async function sendApplicationEmails({ toName, toEmail, refNumber, applicationType, extraDetails = '', notifyStaff = true }) {
    // ── 1. Applicant confirmation ──────────────────────────────────────────────
    const isTeacherApp = /teacher/i.test(applicationType);
    const applicantMessage = isTeacherApp
        ? `Thank you for applying to teach at CKH International School! We have received your teacher application and our team will review it shortly.\n\nWhat happens next:\n1. Application review: our team goes through your application and documents.\n2. Interview & Demo: if your application goes through, we will invite you for an interview and a short teaching demo. You will receive an email with the date and time.\n3. Final review & approval: after the interview and demo, your application goes to final review and, if successful, approval.\n\nYou can expect to hear from us Track your application at any time: ${TRACK_URL}?ref=${refNumber}\nYou will need your reference number and the email address you applied with. Please make sure that email address is correct, because we use it to send updates and to track your application.\n\nYou can expect to hear from us within 5 working days.`
        : `Thank you for applying to CKH International School! We have received your ${applicationType.toLowerCase()} and our admissions team will review it shortly. You can expect to hear from us within 3 working days.`;

    const applicantParams = {
        to_name:          toName,
        to_email:         toEmail,
        ref_number:       refNumber,
        application_type: applicationType,
        message:          applicantMessage,
        extra_details:    extraDetails,
        reply_to:         ADMIN_EMAIL,
        layout:           'received'
    };

    try {
        await resendSend(applicantParams);
        console.log(`[Email] Confirmation sent to applicant: ${toEmail}`);
    } catch (err) {
        console.error('[Email] Failed to send applicant confirmation:', err);
    }

    // ── 2. Admissions team notification ────────────────────────────────────────
    if (!notifyStaff) return;
    // If the applicant's own address IS the staff mailbox they already received
    // the confirmation above - sending the "new application" notice too would
    // deliver two emails to the same inbox for one action.
    if (String(toEmail || '').trim().toLowerCase() === String(ADMIN_EMAIL).toLowerCase()) return;
    const adminParams = {
        to_name:          'CKH Admission Team',
        to_email:         ADMIN_EMAIL,
        ref_number:       refNumber,
        application_type: applicationType,
        message:          `A new ${applicationType} has just been submitted on the CKH portal.\n\nApplicant: ${toName}\nEmail: ${toEmail}\nReference: ${refNumber}`,
        extra_details:    extraDetails,
        reply_to:         toEmail,
        layout:           'received'
    };

    try {
        await resendSend(adminParams);
        console.log(`[Email] Admissions team notification sent to: ${ADMIN_EMAIL}`);
    } catch (err) {
        console.error('[Email] Failed to send admissions team notification:', err);
    }
}

/**
 * Emails a teacher their portal login (email + temporary password).
 * Uses the decision template (its subject is {{subject}}).
 * Never throws. Returns { success: boolean, message?: string }.
 *
 * @param {object} opts
 * @param {string} opts.toName
 * @param {string} opts.toEmail
 * @param {string} opts.tempPassword
 * @param {string} [opts.portalUrl]  - where to sign in
 * @param {boolean} [opts.isReset]   - true when the password was reset, not a new account
 */
async function sendTeacherCredentialsEmail({ toName, toEmail, tempPassword, portalUrl = '', isReset = false }) {
    if (!toEmail) return { success: false, message: 'This teacher has no email address saved.' };

    const subject = isReset
        ? 'Your CKH Teacher Portal password has been reset'
        : 'Your CKH Teacher Portal account is ready';
    const body =
        (isReset
            ? `Your CKH International School Teacher Portal password has been reset.\n\n`
            : `Welcome to CKH International School! Your Teacher Portal account has been created.\n\n`) +
        `Login email: ${toEmail}\n` +
        `Temporary password: ${tempPassword}\n\n` +
        (portalUrl ? `Sign in here: ${portalUrl}\n\n` : '') +
        `IMPORTANT: this is a temporary password. After you sign in, please go to My Account and change it straight away. Do not share it with anyone.`;

    const params = {
        to_name:          toName,
        to_email:         toEmail,
        ref_number:       'Teacher Portal',
        application_type: isReset ? 'Teacher Portal: Password Reset' : 'Teacher Portal: Account Created',
        subject:          subject,
        message:          body,
        extra_details:    'Login details',
        reply_to:         ADMIN_EMAIL
    };

    try {
        await resendSend(params);
        console.log(`[Email] Teacher credentials emailed to: ${toEmail}`);
        return { success: true };
    } catch (err) {
        console.error(`[Email] Failed to email credentials to ${toEmail}:`, err);
        return { success: false, message: (err && (err.text || err.message)) || 'The email could not be sent.' };
    }
}

/**
 * Emails the applicant (and the parent/guardian, if one was given) about the
 * decision on their admission application. Uses the same EmailJS service and
 * template as the "application received" emails; the decision-specific text
 * travels in {{message}}, {{extra_details}} and {{subject}}.
 *
 * Never throws. Returns { attempted, sentTo: [emails], failed: [emails] }.
 *
 * @param {object} opts
 * @param {'approved'|'rejected'} opts.decision
 * @param {string} opts.toName
 * @param {string} opts.toEmail
 * @param {string} [opts.parentEmail]
 * @param {string} opts.refNumber
 * @param {string} [opts.programmeName]
 * @param {string} [opts.reason]    - shown to the applicant on rejection (optional)
 * @param {string} [opts.portalUrl] - where to sign in (approval email)
 */
async function sendDecisionEmails({ decision, toName, toEmail, parentEmail = '', refNumber, programmeName = '', reason = '', portalUrl = '', amountDue = 0 }) {
    const result = { attempted: false, sentTo: [], failed: [] };

    const recipients = dedupeEmailRecipients([
        toEmail ? { email: toEmail, isParent: false } : null,
        parentEmail ? { email: parentEmail, isParent: true } : null
    ].filter(Boolean));
    if (recipients.length === 0) return result;
    result.attempted = true;

    const forProgramme = programmeName ? ` to ${programmeName}` : '';
    let subject, applicationType, body;

    if (decision === 'approved') {
        subject = `Your CKH admission has been approved (${refNumber})`;
        applicationType = 'Admission Decision: Approved';
        body =
            `Congratulations, ${toName}! We are delighted to let you know that your application${forProgramme} at CKH International School has been approved.\n\n` +
            `You can now sign in to the student portal with the email address and password you chose when you applied` +
            (portalUrl ? `: ${portalUrl}` : '.') + `\n\n` +
            (Number(amountDue) > 0
                ? `Next step: please pay USD ${Number(amountDue).toLocaleString('en-US')} to secure your place (M-Pesa and bank payments settle in KES at the day's rate). Once you are signed in, your dashboard in the student portal shows the amount and how to pay it.\n\n`
                : `Once you are signed in, your dashboard will show the deposit needed to secure your place and how to pay it.\n\n`) +
            `Welcome to the CKH family!`;
    } else {
        subject = `Update on your CKH admission application (${refNumber})`;
        applicationType = 'Admission Decision: Unsuccessful';
        body =
            `Thank you for your interest in CKH International School and for the time you put into your application${forProgramme}. ` +
            `After careful review, we are unable to offer a place at this time.` +
            (reason ? `\n\nNote from our admissions team: ${reason}` : '') + `\n\n` +
            `If you have any questions, or would like to apply again in future, please reply to this email and our admissions team will be happy to help.`;
    }

    for (const r of recipients) {
        const params = {
            to_name:          toName,
            to_email:         r.email,
            ref_number:       refNumber,
            application_type: applicationType,
            subject:          subject,
            message:          r.isParent ? `This is a copy of the message sent to ${toName}.\n\n${body}` : body,
            extra_details:    `Reference: ${refNumber}` + (programmeName ? ` | Programme: ${programmeName}` : ''),
            reply_to:         ADMIN_EMAIL
        };
        try {
            await resendSend(params);
            result.sentTo.push(r.email);
            console.log(`[Email] Decision (${decision}) email sent to: ${r.email}`);
        } catch (err) {
            console.error(`[Email] Failed to send decision email to ${r.email}:`, err);
            result.failed.push(r.email);
        }
    }
    return result;
}

/**
 * Emails a teacher applicant that they passed the first phase and are now
 * scheduled for an interview and teaching demo at the time the admin chose.
 * Uses the decision template (its subject is {{subject}}).
 * Never throws. Returns { success: boolean, message?: string }.
 *
 * @param {object} opts
 * @param {string} opts.toName
 * @param {string} opts.toEmail
 * @param {string} opts.refNumber
 * @param {string} opts.interviewAt  - date/time value the admin picked (datetime-local string or ISO)
 * @param {string} [opts.details]    - venue or other instructions (optional)
 * @param {string} [opts.meetingLink] - online meeting link (optional)
 * @param {boolean} [opts.writtenPassed] - stage-2 path (migration_57): the
 *        written interview was successful, so this email says so and states
 *        the interview is today. Never carries the written-form link.
 */
function buildInterviewInviteEmail({ toName, toEmail, refNumber, interviewAt, details = '', meetingLink = '', writtenPassed = false }) {
    const when = new Date(interviewAt);
    const whenText = when.toLocaleString('en-GB', {
        weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
        hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short'
    });

    const link = String(meetingLink || '').trim();
    const body = writtenPassed
        ? `Thank you for completing the written interview for your CKH teacher application (${refNumber}) - your answers were successful.\n\n` +
          `You are now invited to a one-on-one interview with our team, which will take place today:\n\n` +
          `Date and time: ${whenText}\n` +
          (link ? `Join the online meeting: ${link}\nPlease join at the scheduled time - the interviewer will open the meeting.\n` : '') +
          (details ? `Details: ${details}\n` : '') + `\n` +
          `Please reply to this email to confirm that you can attend.\n\n` +
          `After the interview, your application goes to final review and approval. We will email you the outcome.\n\nTrack your progress here: ${TRACK_URL}?ref=${refNumber}`
        : `Good news: your teacher application (${refNumber}) has passed the first phase of our review.\n\n` +
          `You are now scheduled for an interview and teaching demo:\n\n` +
          `Date and time: ${whenText}\n` +
          (link ? `Join the online meeting: ${link}\nPlease join at the scheduled time - the interviewer will open the meeting.\n` : '') +
          (details ? `Details: ${details}\n` : '') + `\n` +
          `**How your session will run (35 minutes in total)**\n` +
          `1. Teaching demo: 10 minutes\n` +
          `2. Break: 10 minutes\n` +
          `3. One-on-one interview: 15 minutes\n\n` +
          `Prepare for your interview\n\n` +
          `Please prepare a 10-minute sample online lesson on one of the subjects you applied for. Include one learner activity: this can be any work you have given your learners before, such as an exercise, worksheet, quiz, group task or homework. Have it ready to show during the lesson.\n\n` +
          `Please reply to this email to confirm that you can attend, or to ask for another time if this one does not work for you.\n\n` +
          `After the interview and demo, your application goes to final review and approval. We will email you the outcome.\n\nTrack your progress here: ${TRACK_URL}?ref=${refNumber}`;

    return {
        to_name:          toName,
        to_email:         toEmail,
        ref_number:       refNumber,
        application_type: writtenPassed ? 'Teacher Application: One-on-One Interview' : 'Teacher Application: Interview & Demo',
        subject:          writtenPassed
            ? `Your one-on-one interview today: CKH teacher application (${refNumber})`
            : `Interview invitation: your CKH teacher application (${refNumber})`,
        message:          body,
        extra_details:    `Reference: ${refNumber} | Interview: ${whenText}` + (link ? ` | Meeting link: ${link}` : ''),
        reply_to:         ADMIN_EMAIL
    };
}

async function sendInterviewInviteEmail(opts) {
    const { toEmail, refNumber } = opts || {};
    if (!toEmail) return { success: false, message: 'This applicant has no email address saved.' };

    const params = buildInterviewInviteEmail(opts);

    try {
        await resendSend(params);
        console.log(`[Email] Interview invitation sent to: ${toEmail}`);
        return { success: true };
    } catch (err) {
        console.error(`[Email] Failed to send interview invitation to ${toEmail}:`, err);
        return { success: false, message: (err && (err.text || err.message)) || 'The email could not be sent.' };
    }
}

/**
 * Emails a parent / guardian their Parent Portal login (new account) or tells them a child
 * was added to their existing account. Uses the decision template (its subject is {{subject}}).
 * Never throws. Returns { success: boolean, message?: string }.
 *
 * @param {object} opts
 * @param {string} opts.toName
 * @param {string} opts.toEmail
 * @param {string} opts.studentName
 * @param {string} [opts.tempPassword]  - only for a newly created account
 * @param {string} [opts.portalUrl]
 */
async function sendParentCredentialsEmail({ toName, toEmail, studentName, tempPassword = '', portalUrl = '' }) {
    if (!toEmail) return { success: false, message: 'This parent has no email address saved.' };

    const isNew = !!tempPassword;
    const subject = isNew
        ? `Your CKH Parent Portal account for ${studentName}`
        : `${studentName} was added to your CKH Parent Portal`;
    const body = isNew
        ? `Welcome to CKH International School! A Parent Portal account has been created so you can follow ${studentName}'s attendance, grades, fees and lesson recordings.\n\n` +
          `Login email: ${toEmail}\n` +
          `Temporary password: ${tempPassword}\n\n` +
          (portalUrl ? `Sign in here (choose "Parent"): ${portalUrl}\n\n` : 'Sign in on the school website and choose "Parent".\n\n') +
          `IMPORTANT: this is a temporary password. After you sign in, please go to My Account and change it straight away. Do not share it with anyone.`
        : `${studentName} has been added to your CKH Parent Portal account.\n\n` +
          (portalUrl ? `Sign in here (choose "Parent"): ${portalUrl}\n\n` : 'Sign in on the school website and choose "Parent".\n\n') +
          `Use your usual email and password.`;

    const params = {
        to_name:          toName,
        to_email:         toEmail,
        ref_number:       'Parent Portal',
        application_type: isNew ? 'Parent Portal: Account Created' : 'Parent Portal: Student Added',
        subject:          subject,
        message:          body,
        extra_details:    'Login details',
        reply_to:         ADMIN_EMAIL
    };

    try {
        await resendSend(params);
        console.log(`[Email] Parent portal email sent to: ${toEmail}`);
        return { success: true };
    } catch (err) {
        console.error(`[Email] Failed to email parent ${toEmail}:`, err);
        return { success: false, message: (err && (err.text || err.message)) || 'The email could not be sent.' };
    }
}

/**
 * Emails a teacher applicant that the school needs more information for their
 * application. Uses the decision template (its subject is {{subject}}).
 * Never throws. Returns { success: boolean, message?: string }.
 *
 * @param {object} opts
 * @param {string} opts.toName
 * @param {string} opts.toEmail
 * @param {string} opts.refNumber
 * @param {string} opts.note      - what the school team needs (the admin's message)
 */
async function sendMoreInfoRequestEmail({ toName, toEmail, refNumber, note }) {
    if (!toEmail) return { success: false, message: 'This applicant has no email address saved.' };

    const trackUrl = `${TRACK_URL}?ref=${encodeURIComponent(refNumber)}`;
    const body =
        `Hello ${toName},\n\n` +
        `Thank you for your interest in teaching at CKH International School. While reviewing your teacher application (${refNumber}) our team needs a little more information from you:\n\n` +
        `${note}\n\n` +
        `How to send it:\n` +
        `1. Open your application tracker: ${trackUrl}\n` +
        `2. Enter your reference number (${refNumber}) and the email address you applied with.\n` +
        `3. You will see this message and an upload box - attach the requested documents there and press Send.\n\n` +
        `As soon as we receive your documents your application goes back into the review queue and we will be in touch.\n\n` +
        `If you have any questions, just reply to this email.`;

    const params = {
        to_name:          toName,
        to_email:         toEmail,
        ref_number:       refNumber,
        application_type: 'Teacher Application: More Information Needed',
        subject:          `Action needed: more information for your CKH teacher application (${refNumber})`,
        message:          body,
        extra_details:    `Reference: ${refNumber} | Track: ${trackUrl}`,
        reply_to:         ADMIN_EMAIL
    };

    try {
        await resendSend(params);
        console.log(`[Email] More-info request sent to: ${toEmail}`);
        return { success: true };
    } catch (err) {
        console.error(`[Email] Failed to send more-info request to ${toEmail}:`, err);
        return { success: false, message: (err && (err.text || err.message)) || 'The email could not be sent.' };
    }
}

// "Submit latest by <date, time> EAT (East Africa Time)" - the candidate's
// deadline is always shown in Nairobi time, whatever timezone the admin's
// browser happens to be in.
function eatDateTime(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso || '');
    return d.toLocaleString('en-GB', {
        weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
        hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Africa/Nairobi'
    }) + ' EAT (East Africa Time)';
}

function interviewFormMinutes() {
    return (window.CKH_INTERVIEW && window.CKH_INTERVIEW.INTERVIEW_FORM_MINUTES) || 40;
}

function interviewQuestionCount() {
    const iv = window.CKH_INTERVIEW;
    return (iv && iv.QUESTIONS ? iv.QUESTIONS.length : 29);
}

// The rules block shared with the candidate page and the admin preview.
// js/interview-rules.js must be loaded on any page that builds this email.
function interviewRulesText() {
    if (window.CKH_INTERVIEW_RULES && typeof window.CKH_INTERVIEW_RULES.text === 'function') {
        return window.CKH_INTERVIEW_RULES.text(interviewFormMinutes());
    }
    console.warn('[Email] js/interview-rules.js is not loaded - Email 1 will omit the rules list.');
    return '';
}

/**
 * Builds the exact Email 1 payload (subject + plain-text body) WITHOUT
 * sending it - used by the admin "Preview email" panels and by
 * sendInterviewFormInviteEmail itself.
 *
 * @param {object} opts
 * @param {string} opts.toName
 * @param {string} opts.toEmail
 * @param {string} opts.refNumber   - e.g. "JOB-4821"
 * @param {string} opts.submitBy    - ISO timestamp, shown as EAT
 * @param {string} [opts.note]      - optional note from the admin, included verbatim
 * @param {object} [opts.demoLesson]- { subject, topic } chosen in the send dialog
 * @returns {{subject:string, message:string, extra_details:string, application_type:string}}
 */
function buildInterviewFormInviteEmail({ toName, toEmail, refNumber, submitBy, note = '', demoLesson = null }) {
    const link = `${INTERVIEW_FORM_URL}?ref=${encodeURIComponent(refNumber)}`;
    const mins = interviewFormMinutes();
    const rules = interviewRulesText();
    const noteText = String(note || '').trim();
    // Demo lesson block (migration_62): only rendered when the admin picked a
    // topic from demo_lesson_topics. Angle brackets are stripped so the text
    // can never inject markup into either the Resend HTML or the EmailJS
    // fallback; the send-email function additionally escapes everything.
    const dlSubject = demoLesson && demoLesson.subject ? cleanEmailText(demoLesson.subject, 80) : '';
    const dlTopic = demoLesson && demoLesson.topic ? cleanEmailText(demoLesson.topic, 200) : '';
    const demoBlock = (dlSubject && dlTopic)
        ? `Demo lesson\n\n` +
          `If your written responses are successful, you will be invited to a one-on-one interview, where you will teach a 10 to 15 minute demo lesson.\n\n` +
          `**Your topic: ${dlTopic}**\n\n` +
          `How you plan and deliver the lesson is entirely up to you. Please prepare in advance.\n\n`
        : '';

    const body =
        `Hello ${toName || 'there'},\n\n` +
        `Your written interview for CKH International School (reference ${refNumber}) is ready. It is a timed, typed-answers-only assessment you complete online - there is nothing to print or upload.\n\n` +
        `IMPORTANT - same-day interview: if your written answers are successful, you will have a one-on-one interview with our team on the same day you submit this form. You will receive a second email with the time and the meeting link. Please keep yourself available for the whole day and keep checking your email.\n\n` +
        `Open your written interview here:\n${link}\n\n` +
        `You will need two things to start:\n` +
        `- Your reference number: ${refNumber}\n` +
        `- The email address you applied with: ${toEmail}\n\n` +
        `Submit latest by: ${eatDateTime(submitBy)}\n\n` +
        `What to expect:\n` +
        `- ${interviewQuestionCount()} questions in 3 parts, answered in your own words - typed answers only.\n` +
        `- ${mins} minutes from the moment you press Start. The timer cannot be paused, so please start early enough to finish all your answers before the submit-by time above.\n` +
        `- Your answers save automatically as you type.\n\n` +
        `The rules:\n${rules}\n\n` +
        demoBlock +
        (noteText ? `A note from our team:\n${noteText}\n\n` : '') +
        `If you have any questions, call or WhatsApp our help line on +254 791 197 950, or reply to this email.`;

    return {
        subject: `Your CKH written interview (${refNumber}) - submit by ${eatDateTime(submitBy)}`,
        message: body,
        extra_details: `Reference: ${refNumber} | Written interview | Submit by: ${eatDateTime(submitBy)}`,
        application_type: 'Teacher Interview Form: Written Interview'
    };
}

/**
 * Written teacher-interview invitation ("Email 1" of the interview flow,
 * migration_57). Sent automatically when an admin presses "Open form and
 * send link" / "Resend / extend deadline" - the RPC has already opened the
 * form and stored submit_by, so the link works the moment it arrives.
 * Uses the decision template (its subject is {{subject}}), so the header
 * shows the CKH logo like every other school email. The one-on-one
 * interview invitation (sendInterviewInviteEmail) deliberately does NOT
 * carry this link.
 * Never throws. Returns { success: boolean, message?: string }.
 *
 * @param {object} opts - see buildInterviewFormInviteEmail
 */
async function sendInterviewFormInviteEmail(opts) {
    const { toEmail, toName, refNumber } = opts || {};
    if (!toEmail) return { success: false, message: 'This applicant has no email address saved.' };
    if (!refNumber) return { success: false, message: 'Missing application reference.' };
    if (!opts.submitBy) return { success: false, message: 'Missing submit-by time.' };

    const built = buildInterviewFormInviteEmail(opts);
    const params = {
        to_name:          toName || 'Applicant',
        to_email:         toEmail,
        ref_number:       refNumber,
        application_type: built.application_type,
        subject:          built.subject,
        message:          built.message,
        extra_details:    built.extra_details,
        reply_to:         ADMIN_EMAIL
    };

    try {
        await resendSend(params);
        console.log(`[Email] Interview form invitation sent to: ${toEmail}`);
        return { success: true };
    } catch (err) {
        console.error(`[Email] Failed to send interview form invitation to ${toEmail}:`, err);
        return { success: false, message: (err && (err.text || err.message)) || 'The email could not be sent.' };
    }
}

/**
 * Lets the admissions team know an applicant answered a "more info" request
 * with uploaded documents. Uses the decision template addressed to ADMIN_EMAIL.
 * Never throws.
 */
async function sendApplicantResponseAdminEmail({ refNumber, applicantName = '', applicantEmail = '', docCount = 0 }) {
    const body =
        `${applicantName || 'An applicant'} (${applicantEmail || 'no email'}) has uploaded ${docCount || 'some'} document${docCount === 1 ? '' : 's'} ` +
        `in response to the school's request for more information on teacher application ${refNumber}.\n\n` +
        `The application is back to Pending review. Open Teacher Management to view the new documents.`;
    try {
        await resendSend({
            to_name:          'CKH Admissions',
            to_email:         ADMIN_EMAIL,
            ref_number:       refNumber,
            application_type: 'Teacher Application: Applicant Responded',
            subject:          `Applicant replied with documents: ${refNumber}`,
            message:          body,
            extra_details:    `Reference: ${refNumber}`,
            reply_to:         ADMIN_EMAIL
        });
        return { success: true };
    } catch (err) {
        console.error('[Email] Failed to notify admin of applicant response:', err);
        return { success: false, message: (err && (err.text || err.message)) || 'The email could not be sent.' };
    }
}

// ---------------------------------------------------------------------------
// Teacher application recommendation (admin-only "Recommend" action)
// ---------------------------------------------------------------------------

// Plain-text cleanup for applicant-provided fields going into an email body:
// strips angle brackets (so no raw HTML tags or hidden markup can leak into
// the message), control characters, collapses whitespace and caps length.
function cleanEmailText(value, maxLen = 500) {
    return String(value == null ? '' : value)
        .replace(/[<>]/g, '')
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLen);
}

/**
 * Emails the school owner a summary of a teacher application plus secure
 * (7-day) links to every uploaded document. Files are NEVER attached - the
 * 'applications' bucket is private and links are Supabase signed URLs built
 * by the caller. Uses the shared decision template
 * (EMAILJS_DECISION_TEMPLATE_ID) like the credentials/interview emails, so
 * no extra EmailJS template slot is needed - the body travels as plain text
 * in {{message}}.
 *
 * Never throws. Returns { success: boolean, message?: string }.
 *
 * @param {object} opts
 * @param {object} opts.application   - teacher_applications row (camelCase ok)
 * @param {Array}  [opts.courses]     - cert_courses rows, to resolve subject names/curricula
 * @param {string} [opts.documentsText]- pre-built "- label: url" lines (built by caller)
 * @param {string} [opts.note]         - the admin's optional recommendation note (plain text)
 */
async function sendTeacherRecommendationEmail({ application, courses = [], documentsText = '', note = '' }) {
    if (!application || !application.id) return { success: false, message: 'No application selected.' };

    const courseById = new Map((courses || []).map(c => [String(c.id), c]));
    const app = application;
    const txt = (v, max) => cleanEmailText(v, max || 500);

    // Subjects / curricula: prefer the vacancy ids, fall back to the stored text.
    const vacancyIds = [...new Set(
        [...(app.certCourseIds || []), app.certCourseId].filter(Boolean).map(String)
    )];
    const subjectLines = vacancyIds
        .map(id => {
            const c = courseById.get(id);
            return c ? `${c.name || 'Subject'}${c.curriculum ? ` (${c.curriculum})` : ''}` : null;
        })
        .filter(Boolean);
    const subjectsText = subjectLines.length
        ? subjectLines.join(', ')
        : (app.certCourseName || 'Not specified');
    const curricula = [...new Set(
        vacancyIds.map(id => courseById.get(id) && courseById.get(id).curriculum).filter(Boolean)
    )];
    const curriculumText = curricula.length ? curricula.join(', ') : (app.curriculum || '');

    // Teaching levels per subject (teaching_levels is keyed by cert_course id).
    const tl = app.teachingLevels || app.teaching_levels || null;
    const levelLines = (tl && typeof tl === 'object')
        ? Object.entries(tl).map(([id, list]) => {
            const name = (courseById.get(String(id)) || {}).name || 'Subject';
            const levels = Array.isArray(list) ? list.join(', ') : String(list || '');
            return levels ? `${name}: ${levels}` : null;
        }).filter(Boolean)
        : [];
    const levelsText = levelLines.length ? levelLines.join('; ') : 'Not specified';

    const fmtDate = iso => {
        const d = iso ? new Date(iso) : null;
        return d && !isNaN(d.getTime())
            ? d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })
            : 'Not recorded';
    };
    const yesNo = v => (v === true || v === 'true') ? 'Yes' : (v === false || v === 'false') ? 'No' : null;
    const employment = String(app.employmentType || app.employment_type || '').toLowerCase();
    const empText = employment === 'full-time' ? 'Full-time' : employment === 'part-time' ? 'Part-time' : (app.employmentType || 'Not specified');
    const computer = yesNo(app.hasComputer), tablet = yesNo(app.hasPenTablet);
    const equipmentText = (computer === null && tablet === null)
        ? ''
        : `Laptop/computer: ${computer || 'Not answered'}; Pen tablet: ${tablet || 'Not answered'}${tablet === 'No' && app.otherDevice ? ` (uses: ${txt(app.otherDevice, 120)})` : ''}`;

    const line = (label, value, max) => {
        const v = txt(value, max);
        return v ? `${label}: ${v}` : '';
    };

    const fields = [
        line('Name', app.name),
        line('Reference', app.id),
        line('Email', app.email),
        line('Phone / WhatsApp', app.phone),
        line('Subjects applied for', subjectsText),
        line('Curricula', curriculumText),
        line('Teaching levels', levelsText),
        line('Highest qualification', app.highestQualification || app.highest_qualification),
        line('Field of study', app.fieldOfStudy || app.field_of_study),
        line('Institution', app.institution),
        line('Years of experience', app.yearsExperience != null ? app.yearsExperience : app.years_experience),
        line('City', app.city),
        line('Nationality', app.nationality),
        line('TSC number', app.tscNumber || app.tsc_number),
        line('Position applied for', empText),
        line('Equipment', equipmentText),
        line('Qualifications / experience', app.qualifications, 1000),
        line('Applicant notes', app.notes, 1000),
        `Application date: ${fmtDate(app.submittedAt || app.submitted_at)}`,
        line('Current status', app.status),
        line('Admin note on file', app.adminNote, 1000)
    ].filter(Boolean);

    const noteText = cleanEmailText(note, 1000);
    const noteBlock = noteText ? `\nNote from the recommending admin:\n${noteText}\n` : '';

    const docsBlock = documentsText && String(documentsText).trim()
        ? String(documentsText).trim()
        : 'No documents were uploaded.';

    const message =
        `Teacher application recommendation\n\n` +
        fields.join('\n') +
        `\n${noteBlock}\n` +
        `Documents (links expire in 7 days):\n${docsBlock}`;

    // EmailJS bodies cap around 50 KB; keep a safe margin under it.
    const safeMessage = message.length > 40000 ? message.slice(0, 40000) + '\n...' : message;

    const params = {
        to_name:          'School Owner',
        to_email:         OWNER_EMAIL,
        ref_number:       app.id,
        application_type: 'Teacher Application: Recommended',
        subject:          `Recommended teacher applicant: ${txt(app.name, 120) || 'Applicant'} (${app.id})`,
        message:          safeMessage,
        extra_details:    'Recommended applicant',
        reply_to:         ADMIN_EMAIL
    };

    try {
        await resendSend(params);
        console.log(`[Email] Recommendation sent to owner for applicant ${app.id}.`);
        return { success: true };
    } catch (err) {
        console.error(`[Email] Failed to send recommendation for ${app.id}:`, err);
        return { success: false, message: (err && (err.text || err.message)) || 'The email could not be sent.' };
    }
}

/**
 * Written teacher-interview submission notice (migration_56).
 * Goes to BOTH the admissions lead (ADMIN_EMAIL) and the school owner
 * (OWNER_EMAIL) every time a candidate submits the interview form - manual,
 * time-expired or left-screen. Called from the candidate's browser after the
 * submit RPC succeeds, and from admin/interview-answers.html for any
 * submission whose email never went out (email_sent = false).
 * Never throws. Returns { success, sent, failed }.
 */
async function sendInterviewAssessmentSubmittedEmail({ applicantName = '', refNumber = '', reason = 'manual', submittedAt = '', leaveCount = 0, pasteAttempts = 0 } = {}) {
    const reasonText = {
        manual: 'submitted by the candidate',
        time_expired: 'submitted automatically when the time ran out',
        left_screen: 'submitted automatically after leaving the exam screen twice'
    }[reason] || reason;
    const whenText = submittedAt
        ? new Date(submittedAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
        : '';
    const answersUrl = `https://www.ckhinternationalschool.com/admin/interview-answers.html?focus=${encodeURIComponent(refNumber)}`;
    const body =
        `The written interview form for a teacher applicant has been submitted.\n\n` +
        `Applicant: ${applicantName || 'Applicant'}\n` +
        `Reference: ${refNumber}\n` +
        `How it was submitted: ${reasonText}\n` +
        (whenText ? `Submitted at: ${whenText}\n` : '') +
        `Times the candidate left the screen: ${leaveCount}\n` +
        `Blocked paste attempts: ${pasteAttempts}\n\n` +
        `Read and mark the answers here: ${answersUrl}`;

    const recipients = dedupeEmailRecipients([
        { to_name: 'CKH Admissions Team', to_email: ADMIN_EMAIL },
        { to_name: 'Mr. Ikwara',        to_email: OWNER_EMAIL }
    ]);
    let sent = 0, failed = 0;
    for (const r of recipients) {
        const params = {
            to_name:          r.to_name,
            to_email:         r.to_email,
            ref_number:       refNumber,
            application_type: 'Teacher Interview Form: Submitted',
            subject:          `Interview form submitted: ${applicantName || 'Applicant'} (${refNumber})`,
            message:          body,
            extra_details:    `Reference: ${refNumber} | ${reasonText}`,
            reply_to:         ADMIN_EMAIL
        };
        try {
            await resendSend(params);
            sent++;
            console.log(`[Email] Interview submission notice sent to: ${r.to_email}`);
        } catch (err) {
            failed++;
            console.error(`[Email] Failed to send interview submission notice to ${r.to_email}:`, err);
        }
    }
    return { success: failed === 0, sent, failed };
}
