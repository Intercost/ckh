/* CKH two-stage interview flow - shared client helpers (migration_57).
 *
 * Used by admin/interviews.html, admin/teachers.html, admin/recommended.html
 * and admin/interview-answers.html so the "send written form" and
 * "schedule one-on-one" actions behave identically everywhere.
 *
 * Requires: js/db.js, js/emailservice.js, js/interview-questions.js and
 * js/interview-rules.js loaded before this file.
 */
(function () {
  'use strict';

  // East Africa Time is UTC+3 all year (no DST), so EAT conversions are
  // exact arithmetic - no Intl timezone quirks.
  const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;

  // "YYYY-MM-DDTHH:mm" typed by the admin means EAT wall-clock time.
  function eatLocalToIso(localStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(localStr || '').trim());
    if (!m) return null;
    const [, y, mo, d, h, mi] = m.map(Number);
    return new Date(Date.UTC(y, mo - 1, d, h, mi) - EAT_OFFSET_MS).toISOString();
  }

  // ISO -> "YYYY-MM-DDTHH:mm" in EAT, for pre-filling datetime-local inputs.
  function isoToEatLocal(iso) {
    const t = new Date(iso).getTime();
    if (!isFinite(t)) return '';
    const d = new Date(t + EAT_OFFSET_MS);
    const p = n => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
  }

  // "Friday, 3 October 2025, 2:30 PM EAT" - the exact format Email 1 uses.
  function formatEat(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    const parts = new Intl.DateTimeFormat('en-GB', {
      weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
      hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Africa/Nairobi'
    }).formatToParts(d);
    const get = t => (parts.find(p => p.type === t) || {}).value || '';
    return `${get('weekday')}, ${get('day')} ${get('month')} ${get('year')}, ${get('hour')}:${get('minute')} ${get('dayPeriod')} EAT`;
  }

  function interviewFormUrl(ref) {
    return `https://ckhinternationalschool.com/interview-form.html?ref=${encodeURIComponent(ref)}`;
  }

  /* Stage 1: open the written form, then send Email 1. The RPC stores
   * submit_by and opens the form; the email only goes out after it succeeds,
   * and invite_email_sent_at is stamped only on a successful send.
   * Returns { ok, emailed, link, message, assessment }. */
  async function sendWrittenInterviewForm({ app, submitByIso, note = '', ceoNote = '', demoLesson = null }) {
    const res = await adminSendInterviewForm(app.id, submitByIso, note, ceoNote, demoLesson);
    if (!res || !res.ok) {
      return { ok: false, message: (res && (res.message || res.error)) || 'Could not open the interview form.' };
    }
    const link = interviewFormUrl(app.id);
    const email = await sendInterviewFormInviteEmail({
      toName: app.name, toEmail: app.email,
      refNumber: app.id, submitBy: submitByIso, note, demoLesson
    });
    if (email && email.success) {
      await adminMarkInviteEmailSent(app.id).catch(() => {});
      return { ok: true, emailed: true, link, assessment: res.assessment };
    }
    return {
      ok: true, emailed: false, link,
      message: 'Email not sent - Resend',
      emailError: (email && email.message) || 'The email could not be sent.'
    };
  }

  /* Small shared "email preview" overlay - shows the exact subject and
   * plain-text body the candidate will receive. */
  function showEmailPreview(subject, body) {
    let ov = document.getElementById('ivfEmailPreview');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'ivfEmailPreview';
      ov.style.cssText = 'position:fixed;inset:0;background:rgba(7,27,58,.55);z-index:240;display:flex;align-items:center;justify-content:center;padding:16px;';
      ov.innerHTML =
        '<div style="background:#fff;border-radius:14px;max-width:620px;width:100%;max-height:88vh;display:flex;flex-direction:column;box-shadow:0 18px 50px rgba(0,0,0,.3);">' +
        '  <div style="display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid #e5e0d5;">' +
        '    <strong style="color:#071b3a;">Email preview</strong>' +
        '    <button type="button" class="btn btn-outline btn-sm" id="ivfPreviewClose">Close</button>' +
        '  </div>' +
        '  <div style="padding:14px 18px;overflow:auto;">' +
        '    <div style="font-size:12px;color:#6b7280;margin-bottom:10px;"><strong>Subject:</strong> <span id="ivfPreviewSubject"></span></div>' +
        '    <pre id="ivfPreviewBody" style="white-space:pre-wrap;font:13px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace;background:#f7f5f0;border:1px solid #e5e0d5;border-radius:10px;padding:14px;color:#1f2937;"></pre>' +
        '  </div>' +
        '</div>';
      document.body.appendChild(ov);
      ov.addEventListener('click', e => { if (e.target === ov) ov.style.display = 'none'; });
      ov.querySelector('#ivfPreviewClose').addEventListener('click', () => { ov.style.display = 'none'; });
    }
    ov.querySelector('#ivfPreviewSubject').textContent = subject || '';
    ov.querySelector('#ivfPreviewBody').textContent = body || '';
    ov.style.display = 'flex';
  }

  /* The shared "Send written interview" modal. Fields are always entered in
   * East Africa Time; the value stored and emailed is the ISO instant.
   *
   * opts:
   *   app        - { id, name, email } of the teacher_applications row
   *   assessment - optional existing interview_assessments row (resend path);
   *               pre-fills submit-by and switches the copy to "resend"
   *   ceoNote    - optional string or () => string; only used by the CEO
   *               portal, stored on the recommendation row (not emailed)
   *   title      - modal heading
   *   onDone     - async ({ ok, emailed, link, message }) => void
   */
  function openSendWrittenFormModal({ app, assessment, ceoNote, title, onDone }) {
    const iv = window.CKH_INTERVIEW || {};
    const examMinutes = iv.INTERVIEW_FORM_MINUTES || 40;
    const questionCount = iv.QUESTIONS ? iv.QUESTIONS.length : 29;
    const warnText = `Less than ${examMinutes} minutes remain - the candidate may not finish all ${questionCount} questions in time.`;
    const existingSubmitBy = assessment && assessment.submitBy;
    const defaultLocal = existingSubmitBy
      ? isoToEatLocal(existingSubmitBy)
      : isoToEatLocal(new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString());

    const ov = document.createElement('div');
    ov.id = 'ivfSendModal';
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(7,27,58,.55);z-index:230;display:flex;align-items:center;justify-content:center;padding:16px;';
    ov.innerHTML =
      '<div style="background:#fff;border-radius:14px;max-width:520px;width:100%;max-height:90vh;overflow:auto;box-shadow:0 18px 50px rgba(0,0,0,.3);">' +
      '  <div style="padding:16px 20px;border-bottom:1px solid #e5e0d5;display:flex;align-items:center;justify-content:space-between;gap:10px;">' +
      '    <strong style="color:#071b3a;font-size:15px;">' + (title || 'Send written interview') + '</strong>' +
      '    <button type="button" class="btn btn-outline btn-sm" data-x>Close</button>' +
      '  </div>' +
      '  <div style="padding:16px 20px;display:flex;flex-direction:column;gap:12px;">' +
      '    <div style="font-size:13px;color:#4b5563;">To: <strong>' + escapeHtml(app.name || '') + '</strong> &lt;' + escapeHtml(app.email || '') + '&gt; &middot; ' + escapeHtml(app.id) + '</div>' +
      '    <div data-f="emailWarn" style="display:none;font-size:12.5px;color:#92400e;background:#fffbeb;border:1px solid #fde68a;border-radius:9px;padding:9px 12px;line-height:1.5;"></div>' +
      '    <label style="display:flex;flex-direction:column;gap:4px;font-size:12.5px;font-weight:600;color:#374151;">Submit latest by <span style="font-weight:400;color:#6b7280;">(East Africa Time)</span>' +
      '      <input type="datetime-local" data-f="submitBy" value="' + defaultLocal + '" style="padding:9px 11px;border:1px solid #d1d5db;border-radius:9px;font-size:14px;">' +
      '    </label>' +
      '    <div data-f="warn" style="display:none;font-size:12.5px;color:#92400e;background:#fffbeb;border:1px solid #fde68a;border-radius:9px;padding:9px 12px;">' + warnText + '</div>' +
      '    <div data-f="err" style="display:none;font-size:12.5px;color:#b3261e;background:#fef2f2;border:1px solid #fecaca;border-radius:9px;padding:9px 12px;"></div>' +
      '    <div data-f="demoWrap">' +
      '      <label style="display:flex;flex-direction:column;gap:4px;font-size:12.5px;font-weight:600;color:#374151;">Demo lesson subject <span style="font-weight:400;color:#6b7280;">(optional - adds a topic note to the email)</span>' +
      '        <select data-f="demo" style="padding:9px 11px;border:1px solid #d1d5db;border-radius:9px;font-size:13.5px;background:#fff;"></select>' +
      '      </label>' +
      '      <div data-f="demoPreview" style="display:none;margin-top:6px;font-size:12px;color:#4b5563;background:#f7f5f0;border:1px solid #e5e0d5;border-radius:8px;padding:8px 10px;white-space:pre-wrap;line-height:1.5;"></div>' +
      '    </div>' +
      '    <label style="display:flex;flex-direction:column;gap:4px;font-size:12.5px;font-weight:600;color:#374151;">Note to the candidate <span style="font-weight:400;color:#6b7280;">(optional - included in the email)</span>' +
      '      <textarea data-f="note" rows="3" maxlength="1000" style="padding:9px 11px;border:1px solid #d1d5db;border-radius:9px;font-size:13.5px;resize:vertical;" placeholder="e.g. Please have your TSC certificate and a quiet space ready."></textarea>' +
      '    </label>' +
      '    <div style="display:flex;gap:8px;flex-wrap:wrap;">' +
      '      <button type="button" class="btn btn-outline btn-sm" data-f="preview">Preview email</button>' +
      '      <button type="button" class="btn btn-gold" data-f="send" style="flex:1;">' + (assessment ? 'Resend / extend deadline' : 'Send written interview') + '</button>' +
      '    </div>' +
      '    <div style="font-size:11.5px;color:#6b7280;line-height:1.5;">The form opens for the candidate immediately and Email 1 is sent with the link. If the email fails you will see "Email not sent - Resend" and can retry from here.</div>' +
      '  </div>' +
      '</div>';

    const close = () => ov.remove();
    ov.querySelector('[data-x]').addEventListener('click', close);
    ov.addEventListener('click', e => { if (e.target === ov) close(); });

    const submitByEl = ov.querySelector('[data-f="submitBy"]');
    const noteEl = ov.querySelector('[data-f="note"]');
    const warnEl = ov.querySelector('[data-f="warn"]');
    const errEl = ov.querySelector('[data-f="err"]');
    const sendBtn = ov.querySelector('[data-f="send"]');
    const demoSelect = ov.querySelector('[data-f="demo"]');
    const demoPreview = ov.querySelector('[data-f="demoPreview"]');
    const emailWarn = ov.querySelector('[data-f="emailWarn"]');

    // Likely-typo email guard (js/emailcheck.js): warn and block sending
    // until the stored address is corrected via the application modal's
    // Edit email option - a misspelled address can never receive the link.
    const typoSuggestion = (window.CKHEmail && typeof CKHEmail.suggestionFor === 'function')
      ? CKHEmail.suggestionFor(app.email) : null;
    if (typoSuggestion) {
      emailWarn.innerHTML =
        'This email address looks misspelled (' + escapeHtml(app.email || '') + '). ' +
        'Did you mean <strong>' + escapeHtml(typoSuggestion) + '</strong>? ' +
        'Correct it with Edit email in the application details before sending - ' +
        'the interview link will not reach a misspelled address.';
      emailWarn.style.display = 'block';
      sendBtn.disabled = true;
    }

    // ---- Demo lesson subject (migration_62) ------------------------------
    // demoChoices[i] = { subject, topic } or null for "No demo lesson note".
    // demoPick = index into demoChoices, or '' while the admin must choose.
    let demoChoices = [];
    let demoPick = '';

    // cert_course_name entries look like "English - First Language
    // (Cambridge)" or "Chemistry (Competency-Based Education)". Normalise to
    // the canonical subject: lowercase, drop "(...)" groups, then keep only
    // the text before the first " - ". Whole-string equality is used for
    // matching, so "Physical Education" never matches Physics and
    // "Biochemistry" never matches Chemistry.
    const normSubject = s => String(s || '')
      .replace(/\([^)]*\)/g, ' ')
      .split(' - ')[0]
      .replace(/\s+/g, ' ').trim().toLowerCase();

    // Every normalised name a topic row answers to: its canonical subject
    // plus any aliases (migration_63).
    function topicKeys(t) {
      const keys = [normSubject(t.subject)];
      (t.aliases || []).forEach(a => {
        const n = normSubject(a);
        if (n && !keys.includes(n)) keys.push(n);
      });
      return keys;
    }

    function applicantSubjects() {
      // certCourseName is "Name (Curriculum)" entries joined with ", ".
      const raw = String(app.certCourseName || app.cert_course_name || '');
      const out = [];
      raw.split(',').forEach(part => {
        const n = normSubject(part);
        if (n && !out.includes(n)) out.push(n);
      });
      return out;
    }

    function demoNotePreview(choice) {
      if (!choice) return '';
      return `Demo lesson\n\n` +
        `If your written responses are successful, you will be invited to a one-on-one interview, where you will teach a 10 to 15 minute demo lesson.\n\n` +
        `Your topic: ${choice.topic}\n\n` +
        `How you plan and deliver the lesson is entirely up to you. Please prepare in advance.`;
    }

    function currentDemoLesson() {
      if (demoPick === '' || demoPick == null) return { unset: true, lesson: null };
      const c = demoChoices[Number(demoPick)];
      return { unset: false, lesson: c || null };
    }

    function refreshDemoPreview() {
      const { lesson } = currentDemoLesson();
      if (lesson) {
        demoPreview.textContent = demoNotePreview(lesson);
        demoPreview.style.display = 'block';
      } else {
        demoPreview.style.display = 'none';
        demoPreview.textContent = '';
      }
    }

    function populateDemoTopics(topics) {
      const wanted = applicantSubjects();
      const matched = (topics || []).filter(t =>
        wanted.some(w => topicKeys(t).includes(w)));
      // De-duplicate topics (a subject may repeat across curricula).
      const seen = new Set();
      const unique = matched.filter(t => {
        const k = normSubject(t.subject) + '|' + String(t.topic || '').toLowerCase();
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      demoChoices = unique.map(t => ({ subject: t.subject, topic: t.topic }));
      demoChoices.push(null); // "No demo lesson note" - always last

      const subjectsWithTopics = wanted.filter(s =>
        unique.some(t => topicKeys(t).includes(s)));

      let html = '';
      if (subjectsWithTopics.length > 1) {
        html += '<option value="" selected>Choose a demo lesson subject…</option>';
      } else if (subjectsWithTopics.length === 0) {
        html += '<option value="none" selected>No demo lesson note</option>';
      } else {
        html += '<option value="" disabled hidden>Choose…</option>';
      }
      unique.forEach((t, i) => {
        html += `<option value="${i}">${escapeHtml(t.subject)} — ${escapeHtml(t.topic)}</option>`;
      });
      if (subjectsWithTopics.length > 0) {
        html += '<option value="none">No demo lesson note</option>';
      }
      demoSelect.innerHTML = html;

      // Preselect: resend keeps the stored choice; a single subject with
      // topics defaults to it; multi-subject stays unchosen until picked.
      const stored = app && app.demoLessonSubject && app.demoLessonTopic
        ? unique.findIndex(t => t.subject === app.demoLessonSubject && t.topic === app.demoLessonTopic)
        : -1;
      if (stored >= 0) {
        demoPick = String(stored);
      } else if (subjectsWithTopics.length === 1) {
        demoPick = '0';
      } else if (subjectsWithTopics.length === 0) {
        demoPick = 'none';
      } else {
        demoPick = '';
      }
      demoSelect.value = demoPick === '' ? (subjectsWithTopics.length > 1 ? '' : demoSelect.options[0].value) : demoPick;
      if (demoPick === '') demoSelect.selectedIndex = 0;
      refreshDemoPreview();
    }

    demoSelect.addEventListener('change', () => {
      demoPick = demoSelect.value;
      refreshDemoPreview();
    });

    // Topics load async (RLS already limits this to inviting scopes; a
    // missing table just leaves "No demo lesson note" as the only choice).
    Promise.resolve(typeof getDemoLessonTopics === 'function' ? getDemoLessonTopics() : [])
      .then(populateDemoTopics)
      .catch(() => populateDemoTopics([]));
    populateDemoTopics([]); // immediate "none only" state until topics arrive

    const currentIso = () => eatLocalToIso(submitByEl.value);
    const refreshWarn = () => {
      const iso = currentIso();
      const remain = iso ? new Date(iso).getTime() - Date.now() : Infinity;
      warnEl.style.display = (iso && remain > 0 && remain < examMinutes * 60 * 1000) ? 'block' : 'none';
    };
    submitByEl.addEventListener('change', refreshWarn);
    refreshWarn();

    ov.querySelector('[data-f="preview"]').addEventListener('click', () => {
      const iso = currentIso();
      if (!iso) { errEl.textContent = 'Choose a submit-by date and time first.'; errEl.style.display = 'block'; return; }
      const { unset, lesson } = currentDemoLesson();
      if (unset) { errEl.textContent = 'Choose a demo lesson subject or "No demo lesson note".'; errEl.style.display = 'block'; return; }
      const built = buildInterviewFormInviteEmail({
        toName: app.name, toEmail: app.email,
        refNumber: app.id, submitBy: iso, note: noteEl.value, demoLesson: lesson
      });
      showEmailPreview(built.subject, built.message);
    });

    sendBtn.addEventListener('click', async () => {
      const iso = currentIso();
      errEl.style.display = 'none';
      if (!iso || new Date(iso).getTime() <= Date.now()) {
        errEl.textContent = 'Choose a submit-by date and time in the future (East Africa Time).';
        errEl.style.display = 'block';
        return;
      }
      const demo = currentDemoLesson();
      if (demo.unset) {
        errEl.textContent = 'Choose a demo lesson subject or "No demo lesson note".';
        errEl.style.display = 'block';
        return;
      }
      // Belt-and-braces: never send to a listed typo domain even if the
      // warning above was bypassed.
      if (typoSuggestion) {
        errEl.textContent = 'This email address looks misspelled (' + app.email + '). Correct it with Edit email first - suggested: ' + typoSuggestion;
        errEl.style.display = 'block';
        return;
      }
      sendBtn.disabled = true;
      sendBtn.textContent = 'Sending...';
      try {
        const result = await sendWrittenInterviewForm({
          app, submitByIso: iso, note: noteEl.value,
          ceoNote: typeof ceoNote === 'function' ? ceoNote() : (ceoNote || ''),
          demoLesson: demo.lesson
        });
        if (!result.ok) {
          errEl.textContent = result.message || 'Could not send.';
          errEl.style.display = 'block';
          if (typeof showPortalToast === 'function') {
            showPortalToast(result.message || 'Could not send the written interview.', 'error');
          }
          sendBtn.disabled = false;
          sendBtn.textContent = 'Send written interview';
          return;
        }
        if (onDone) await onDone(result);
        if (!result.emailed) {
          // Keep the modal open so the admin can hit resend immediately.
          errEl.textContent = `Form opened for ${app.id}, but ${result.message}${result.emailError ? ' (' + result.emailError + ')' : ''}.`;
          errEl.style.display = 'block';
          if (typeof showPortalToast === 'function') {
            showPortalToast('Form opened, but the email failed - use "Resend / extend deadline" to retry.', 'error');
          }
          sendBtn.disabled = false;
          sendBtn.textContent = 'Resend / extend deadline';
          return;
        }
        if (typeof showPortalToast === 'function') {
          showPortalToast('Written interview sent to ' + (app.name || app.email || 'the candidate'), 'success');
        }
        close();
      } catch (err) {
        errEl.textContent = (err && err.message) || 'Something went wrong.';
        errEl.style.display = 'block';
        sendBtn.disabled = false;
        sendBtn.textContent = 'Send written interview';
      }
    });

    document.body.appendChild(ov);
    submitByEl.focus();
  }

  /* Stage 2: schedule the one-on-one for a submitted written form. */
  async function scheduleOneOnOne({ app, interviewAtIso, meetingLink = '', details = '' }) {
    const res = await adminScheduleOneOnOne(app.id, interviewAtIso, meetingLink, details);
    if (!res || !res.ok) {
      return { ok: false, message: (res && (res.message || res.error)) || 'Could not schedule the interview.' };
    }
    return { ok: true, application: res.application };
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  window.CKHInterviewFlow = {
    eatLocalToIso, isoToEatLocal, formatEat, interviewFormUrl,
    sendWrittenInterviewForm, openSendWrittenFormModal,
    scheduleOneOnOne, showEmailPreview
  };
})();
