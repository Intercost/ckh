/* =====================================================================
   CKH messaging - one shared inbox / compose screen for every portal.
   Usage: await Messaging.mount(element, { role: 'teacher' | 'student' | 'parent' | 'admin' })
   Who may message whom is enforced by the database (migration_25_messaging.sql);
   this file only shows the choices the database will accept.
   Needs the supabase client (sb) loaded first.
   ===================================================================== */
(function () {
  'use strict';

  const REFRESH_MS = 30000;
  const ROLE_LABEL = { admin: 'Administration', teacher: 'Teacher', student: 'Student', parent: 'Parent' };
  const GROUP_LABEL = { admin: 'Administration', teacher: 'Teachers', student: 'Students', parent: 'Parents' };
  const GROUP_ORDER = ['admin', 'teacher', 'student', 'parent'];
  // Non-admin portals offer ONE "School Office" entry instead of listing each
  // admin. Its option value routes the send through send_office_message().
  const OFFICE_VALUE = '__office__';
  const MISSING_RPC = 'Messaging is being updated, please try again soon';
  const missingRpc = e => e && /could not find the function|pgrst202|42883|does not exist/i.test(String(e.message || e.code || ''));

  const MODES = {
    teacher: [['direct', 'One person'], ['class', 'A class'], ['broadcast', 'Everyone I teach']],
    student: [['direct', 'One person'], ['class', 'Whole class']],
    parent: [['direct', 'A teacher or the school']],
    admin: [['direct', 'One person'], ['class', 'A class'], ['broadcast', 'A whole group']]
  };
  const CLASS_AUDIENCE = [['students', 'Students'], ['parents', 'Parents'], ['both', 'Students and parents']];
  const BROADCAST_AUDIENCE = {
    teacher: CLASS_AUDIENCE,
    admin: [['students', 'All students'], ['parents', 'All parents'], ['teachers', 'All teachers'], ['everyone', 'Everyone']]
  };

  const CSS = `
.msg-tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px;}
.msg-tab{border:1px solid var(--line,#d9dee7);background:#fff;color:var(--ink,#14213d);border-radius:999px;padding:8px 16px;font:inherit;font-size:13.5px;font-weight:600;cursor:pointer;}
.msg-tab.active{background:var(--navy-900,#0a274f);color:#fff;border-color:var(--navy-900,#0a274f);}
.msg-count{display:inline-block;min-width:18px;padding:0 6px;margin-left:6px;border-radius:999px;background:var(--gold-500,#c9a13a);color:#14213d;font-size:11.5px;line-height:18px;text-align:center;}
.msg-card{background:#fff;border:1px solid var(--line,#d9dee7);border-radius:14px;padding:18px 20px;}
.msg-item{padding:14px 0;border-bottom:1px solid var(--line,#d9dee7);}
.msg-item:last-child{border-bottom:0;}
.msg-item.unread{background:var(--gold-100,#f3e6c4);margin:0 -20px;padding:14px 20px;}
.msg-head{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:baseline;}
.msg-who{font-weight:700;color:var(--navy-900,#0a274f);display:inline-flex;align-items:center;gap:8px;}
.msg-meta{font-size:12.5px;color:var(--ink-soft,#4a5674);}
.msg-tag{display:inline-block;font-size:11.5px;font-weight:600;padding:2px 8px;border-radius:999px;background:#eef1f6;color:var(--navy-900,#0a274f);margin-left:6px;}
.msg-body{margin:6px 0 0;white-space:pre-wrap;word-break:break-word;font-size:14px;line-height:1.5;}
.msg-actions{margin-top:8px;}
.msg-empty{color:var(--ink-soft,#4a5674);font-size:13.5px;padding:6px 0;}
.msg-modes{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 14px;}
.msg-mode{border:1.5px solid var(--line,#d9dee7);background:#fff;border-radius:10px;padding:8px 14px;font:inherit;font-size:13.5px;cursor:pointer;color:var(--ink,#14213d);}
.msg-mode.active{border-color:var(--gold-500,#c9a13a);background:var(--gold-100,#f3e6c4);font-weight:600;}
.msg-field{margin-bottom:14px;}
.msg-field label{display:block;font-size:13px;font-weight:600;margin-bottom:4px;color:var(--ink,#14213d);}
.msg-field select,.msg-field input,.msg-field textarea{width:100%;max-width:560px;padding:10px 12px;border:1px solid var(--line,#d9dee7);border-radius:8px;font:inherit;box-sizing:border-box;background:#fff;color:var(--ink,#14213d);}
.msg-field textarea{min-height:130px;resize:vertical;}
.msg-note{font-size:13px;color:var(--ink-soft,#4a5674);margin:0 0 12px;}
.msg-ok{color:#176b3a;font-size:13.5px;margin-top:10px;}
.msg-err{color:#b3261e;font-size:13.5px;margin-top:10px;}
.nav-badge{margin-left:auto;min-width:20px;padding:0 6px;border-radius:999px;background:#d64545;color:#fff;font-size:11.5px;font-weight:700;line-height:20px;text-align:center;flex-shrink:0;}
.msg-search{position:relative;margin-bottom:14px;}
.msg-search input{width:100%;max-width:560px;padding:10px 38px 10px 12px;border:1px solid var(--line,#d9dee7);border-radius:10px;font:inherit;box-sizing:border-box;background:#fff;color:var(--ink,#14213d);}
.msg-search .msg-clear{position:absolute;right:6px;top:50%;transform:translateY(-50%);border:0;background:transparent;color:var(--ink-soft,#4a5674);font-size:18px;line-height:1;cursor:pointer;padding:6px 8px;}
.msg-search .msg-clear:hover{color:var(--ink,#14213d);}
.msg-section{font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--ink-soft,#4a5674);margin:4px 0 8px;}
.msg-person{display:flex;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid var(--line,#d9dee7);}
.msg-person .msg-who{flex:1;min-width:0;}
.msg-person .msg-detail{font-size:12.5px;color:var(--ink-soft,#4a5674);}
.msg-person mark,.msg-body mark{background:#ffe9a8;padding:0 1px;border-radius:2px;}
`;

  const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const when = d => new Date(d).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');

  async function rpc(name, args) {
    const { data, error } = await sb.rpc(name, args || {});
    if (error) throw error;
    return data;
  }

  function injectCss() {
    if (document.getElementById('msg-css')) return;
    const style = document.createElement('style');
    style.id = 'msg-css';
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  // ---- Unread badge for a sidebar link -------------------------------------
  // Messaging.watchUnread('#sidebar a[href="messages.html"]') puts a red count on
  // the link and keeps it fresh. The count comes from my_unread_count() in the database.
  let badgeLinks = [];
  let badgeTimer = null;
  let badgeListening = false;

  function paintBadge(count) {
    badgeLinks.forEach(link => {
      let b = link.querySelector('.nav-badge');
      if (!count) { if (b) b.remove(); return; }
      if (!b) { b = document.createElement('span'); b.className = 'nav-badge'; link.appendChild(b); }
      b.textContent = count > 99 ? '99+' : String(count);
      b.title = plural(count, 'unread message');
    });
  }

  async function refreshBadge() {
    if (!badgeLinks.length) return;
    try { paintBadge(Number(await rpc('my_unread_count')) || 0); }
    catch (e) { console.error('unread count:', e.message); }
  }

  function watchUnread(target) {
    injectCss();
    badgeLinks = Array.from(typeof target === 'string' ? document.querySelectorAll(target) : [].concat(target || [])).filter(Boolean);
    if (!badgeLinks.length) return;
    refreshBadge();
    clearInterval(badgeTimer);
    badgeTimer = setInterval(() => { if (!document.hidden) refreshBadge(); }, REFRESH_MS);
    if (!badgeListening) {
      badgeListening = true;
      document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshBadge(); });
    }
  }

  async function mount(el, opts) {
    injectCss();
    const role = (opts && opts.role) || 'student';
    const modes = MODES[role] || MODES.student;
    const st = { tab: 'inbox', inbox: [], sent: [], sentLoaded: false, contacts: [], classes: [], unread: 0, mode: modes[0][0], prefill: null, timer: null, query: '', searchTimer: null };

    el.innerHTML = `<div class="msg-search"><input id="msgSearch" type="search" placeholder="Search people and messages" autocomplete="off" aria-label="Search people and messages"><button type="button" class="msg-clear" id="msgClear" aria-label="Clear search" hidden>&times;</button></div><div class="msg-tabs" id="msgTabs"></div><div id="msgPane"></div>`;
    const searchEl = el.querySelector('#msgSearch');
    const clearEl = el.querySelector('#msgClear');
    const tabsEl = el.querySelector('#msgTabs');
    const pane = el.querySelector('#msgPane');

    // Escape first, then wrap matches - the raw query is never injected.
    function highlight(text, q) {
      const s = String(text == null ? '' : text);
      const lq = q.toLowerCase();
      const idx = s.toLowerCase().indexOf(lq);
      if (idx < 0) return esc(s);
      return esc(s.slice(0, idx)) + '<mark>' + esc(s.slice(idx, idx + q.length)) + '</mark>' + highlight(s.slice(idx + q.length), q);
    }

    function matches(text, q) {
      return String(text == null ? '' : text).toLowerCase().includes(q.toLowerCase());
    }

    async function drawSearch() {
      const q = st.query.trim();
      clearEl.hidden = !q;
      if (!q) { show(st.tab); return; }
      const people = st.contacts.filter(c =>
        (role === 'admin' || c.role !== 'admin')
        && (matches(c.name, q) || matches(c.detail, q)));
      const inboxHits = st.inbox.filter(m => matches(m.sender_name, q) || matches(m.body, q));
      if (!st.sentLoaded) {
        try { st.sent = (await rpc('my_sent', { p_limit: 150 })) || []; st.sentLoaded = true; } catch (e) { console.error('sent:', e.message); }
      }
      const sentHits = (st.sent || []).filter(m => matches(m.recipient_names, q) || matches(m.body, q) || matches(m.course_name, q));
      let html = '';
      if (people.length) {
        html += `<div class="msg-section">People</div><div class="msg-card">${people.map(c => `
          <div class="msg-person">
            <span class="msg-who">${typeof avatarCircleHtml === 'function' ? avatarCircleHtml(c.id) : ''}${esc(c.name)}<span class="msg-tag">${esc(ROLE_LABEL[c.role] || c.role)}</span></span>
            <span class="msg-detail">${esc(c.detail || '')}</span>
            <button type="button" class="btn btn-outline btn-sm" data-msg-person="${esc(c.id)}">Message</button>
          </div>`).join('')}</div>`;
      }
      const msgHits = [
        ...inboxHits.map(m => ({ who: m.sender_name, tag: 'Received', when: m.created_at, body: m.body })),
        ...sentHits.map(m => ({ who: 'To: ' + (m.recipient_names || m.course_name || 'Broadcast'), tag: 'Sent', when: m.created_at, body: m.body }))
      ];
      if (msgHits.length) {
        html += `<div class="msg-section" style="margin-top:18px;">Messages</div><div class="msg-card">${msgHits.map(m => `
          <div class="msg-item">
            <div class="msg-head"><div><span class="msg-who">${highlight(m.who, q)}</span><span class="msg-tag">${esc(m.tag)}</span></div><div class="msg-meta">${esc(when(m.when))}</div></div>
            <p class="msg-body">${highlight(m.body, q)}</p>
          </div>`).join('')}</div>`;
      }
      if (!html) html = `<div class="msg-card"><p class="msg-empty">No people or messages match &lsquo;${esc(q)}&rsquo;</p></div>`;
      pane.innerHTML = html;
      pane.querySelectorAll('[data-msg-person]').forEach(b => b.addEventListener('click', () => {
        st.mode = 'direct'; st.prefill = b.dataset.msgPerson; st.query = ''; searchEl.value = ''; clearEl.hidden = true; show('compose');
      }));
      if (typeof hydratePeerAvatars === 'function') hydratePeerAvatars(pane).catch(e => console.error('avatars:', e.message));
    }

    searchEl.addEventListener('input', () => {
      st.query = searchEl.value;
      clearTimeout(st.searchTimer);
      st.searchTimer = setTimeout(drawSearch, 150);
    });
    searchEl.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); searchEl.value = ''; st.query = ''; clearTimeout(st.searchTimer); drawSearch(); }
    });
    clearEl.addEventListener('click', () => {
      searchEl.value = ''; st.query = ''; clearTimeout(st.searchTimer); searchEl.focus(); drawSearch();
    });

    function drawTabs() {
      const defs = [['inbox', 'Inbox'], ['compose', 'New message'], ['sent', 'Sent']];
      tabsEl.innerHTML = defs.map(([k, label]) =>
        `<button type="button" class="msg-tab${st.tab === k ? ' active' : ''}" data-tab="${k}">${label}${k === 'inbox' && st.unread ? `<span class="msg-count">${st.unread}</span>` : ''}</button>`).join('');
      tabsEl.querySelectorAll('.msg-tab').forEach(b => b.addEventListener('click', () => show(b.dataset.tab)));
    }

    async function loadInbox() {
      try {
        st.inbox = (await rpc('my_inbox', { p_limit: 150 })) || [];
        st.unread = st.inbox.filter(m => !m.read_at).length;
      } catch (e) { console.error('inbox:', e.message); }
    }

    function scopeLabel(m) {
      if (m.scope === 'class') return 'Class: ' + (m.course_name || 'class');
      if (m.scope === 'broadcast') return 'Broadcast';
      return 'Personal';
    }

    function drawInbox() {
      if (!st.inbox.length) { pane.innerHTML = `<div class="msg-card"><p class="msg-empty">No messages yet. When someone writes to you, it will show up here.</p></div>`; return; }
      const reachable = new Set(st.contacts.map(c => c.id));
      pane.innerHTML = `<div class="msg-card">${st.inbox.map((m, i) => `
        <div class="msg-item${m.read_at ? '' : ' unread'}">
          <div class="msg-head"><div><span class="msg-who">${typeof avatarCircleHtml === 'function' ? avatarCircleHtml(m.sender_id) : ''}${esc(m.sender_name)}</span><span class="msg-tag">${esc(ROLE_LABEL[m.sender_role] || m.sender_role)}</span><span class="msg-tag">${esc(scopeLabel(m))}</span></div><div class="msg-meta">${esc(when(m.created_at))}</div></div>
          <p class="msg-body">${esc(m.body)}</p>
          <div class="msg-actions">
            ${reachable.has(m.sender_id) ? `<button type="button" class="btn btn-outline btn-sm" data-reply="${esc(m.sender_id)}" data-srole="${esc(m.sender_role)}">Reply</button>` : ''}
            ${role === 'student' && m.sender_role === 'student' ? `<button type="button" class="btn btn-outline btn-sm" data-report="${i}" title="Send this message to the school office">Report</button>` : ''}
          </div>
        </div>`).join('')}</div>`;
      pane.querySelectorAll('[data-reply]').forEach(b => b.addEventListener('click', () => {
        st.mode = 'direct';
        // Replying to an admin goes through the School Office entry so every
        // admin who can read Messages sees it.
        st.prefill = (role !== 'admin' && b.dataset.srole === 'admin') ? OFFICE_VALUE : b.dataset.reply;
        show('compose');
      }));
      pane.querySelectorAll('[data-report]').forEach(b => b.addEventListener('click', () => reportMessage(Number(b.dataset.report), b)));
      // Show each sender's photo where the viewer is allowed to see it (needs db.js on the page).
      if (typeof hydratePeerAvatars === 'function') hydratePeerAvatars(pane).catch(e => console.error('avatars:', e.message));
    }

    async function markVisibleRead() {
      const ids = st.inbox.filter(m => !m.read_at).map(m => m.message_id);
      if (!ids.length) return;
      try { await rpc('mark_messages_read', { p_ids: ids }); refreshBadge(); } catch (e) { console.error('mark read:', e.message); }
    }

    // A student reporting another student's message: the report itself is sent
    // to the school office through send_office_message, so it lands in the
    // same inbox and counts toward the office rate limit.
    async function reportMessage(index, btn) {
      const m = st.inbox[index];
      if (!m) return;
      const text = `REPORTED MESSAGE:\nFrom: ${m.sender_name}\n${when(m.created_at)}\n\n${m.body}`;
      btn.disabled = true;
      try {
        await rpc('send_office_message', { p_body: text });
        btn.textContent = 'Reported';
        if (typeof showPortalToast === 'function') showPortalToast('Thanks - the school office has been told.', 'success');
      } catch (e) {
        btn.disabled = false;
        const msg = missingRpc(e) ? MISSING_RPC : (e.message || 'The report could not be sent.');
        if (typeof showPortalToast === 'function') showPortalToast(msg, 'error'); else window.alert(msg);
      }
    }

    async function drawSent() {
      try { st.sent = (await rpc('my_sent', { p_limit: 150 })) || []; st.sentLoaded = true; } catch (e) { console.error('sent:', e.message); }
      if (!st.sent.length) { pane.innerHTML = `<div class="msg-card"><p class="msg-empty">You have not sent any messages yet.</p></div>`; return; }
      const audienceText = a => ({ students: 'students', parents: 'parents', both: 'students and parents', teachers: 'teachers', everyone: 'everyone' }[a] || '');
      pane.innerHTML = `<div class="msg-card">${st.sent.map(m => {
        // Office messages never expose how many admins receive them
        // (my_sent returns recipient_count NULL + 'School Office').
        const to = m.audience === 'office' ? 'School Office'
          : m.scope === 'direct' ? (m.recipient_names || 'One person')
          : m.scope === 'class' ? `${m.course_name || 'Class'} (${audienceText(m.audience)})`
          : `Broadcast to ${audienceText(m.audience)}`;
        const tag = m.audience === 'office' ? 'School team'
          : (m.recipient_count == null ? '' : esc(plural(m.recipient_count, 'recipient')));
        return `<div class="msg-item"><div class="msg-head"><div><span class="msg-who">To: ${esc(to)}</span>${tag ? `<span class="msg-tag">${tag}</span>` : ''}</div><div class="msg-meta">${esc(when(m.created_at))}</div></div><p class="msg-body">${esc(m.body)}</p></div>`;
      }).join('')}</div>`;
    }

    function contactOptions(filter) {
      const f = String(filter || '').trim().toLowerCase();
      const list = st.contacts.filter(c => !f || (c.name + ' ' + (c.detail || '')).toLowerCase().includes(f));
      const groups = GROUP_ORDER
        .filter(r => role === 'admin' || r !== 'admin')
        .map(r => {
          const items = list.filter(c => c.role === r);
          if (!items.length) return '';
          return `<optgroup label="${esc(GROUP_LABEL[r])}">${items.map(c =>
            `<option value="${esc(c.id)}">${esc(c.name)}${c.detail && r !== 'admin' ? ' - ' + esc(c.detail) : ''}</option>`).join('')}</optgroup>`;
        }).join('');
      // One entry for the whole office; sending goes through send_office_message.
      const office = role === 'admin' ? '' : `<option value="${OFFICE_VALUE}">School Office</option>`;
      return office + groups;
    }

    function drawCompose() {
      const audienceFor = mode => mode === 'class' ? CLASS_AUDIENCE : (BROADCAST_AUDIENCE[role] || CLASS_AUDIENCE);
      const modeButtons = modes.length > 1
        ? `<div class="msg-modes">${modes.map(([k, label]) => `<button type="button" class="msg-mode${st.mode === k ? ' active' : ''}" data-mode="${k}">${esc(label)}</button>`).join('')}</div>` : '';

      let target = '';
      if (st.mode === 'direct') {
        target = `<div class="msg-field"><label for="msgFind">Find a person</label><input id="msgFind" placeholder="Type a name"></div>
           <div class="msg-field"><label for="msgTo">To</label><select id="msgTo">${contactOptions('')}</select></div>`
          + (st.contacts.length ? '' : `<p class="msg-note">There is nobody you can message yet. People appear here once they are linked to you through a class.</p>`);
      } else if (st.mode === 'class') {
        target = st.classes.length
          ? `<div class="msg-field"><label for="msgClass">Class</label><select id="msgClass">${st.classes.map(c => `<option value="${esc(c.id)}">${esc(c.name)}${c.detail ? ' - ' + esc(c.detail) : ''} (${plural(c.students, 'student')})</option>`).join('')}</select></div>
             ${role === 'student' ? '' : `<div class="msg-field"><label for="msgAud">Send to</label><select id="msgAud">${audienceFor('class').map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>`}`
          : `<p class="msg-note">You are not in any class yet.</p>`;
      } else {
        target = `<div class="msg-field"><label for="msgAud">Send to</label><select id="msgAud">${audienceFor('broadcast').map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
          ${role === 'teacher' ? `<p class="msg-note">This goes to everyone you teach, across all your classes.</p>` : ''}`;
      }

      pane.innerHTML = `<div class="msg-card">${modeButtons}${target}
        <div class="msg-field"><label for="msgBody">Message</label><textarea id="msgBody" maxlength="4000" placeholder="Write your message..."></textarea></div>
        <button type="button" class="btn btn-gold" id="msgSend">Send message</button>
        <div id="msgStatus" role="status"></div></div>`;

      pane.querySelectorAll('[data-mode]').forEach(b => b.addEventListener('click', () => { st.mode = b.dataset.mode; st.prefill = null; drawCompose(); }));
      const to = pane.querySelector('#msgTo');
      if (to && st.prefill) { to.value = st.prefill; st.prefill = null; pane.querySelector('#msgBody').focus(); }
      const find = pane.querySelector('#msgFind');
      if (find && to) find.addEventListener('input', () => { to.innerHTML = contactOptions(find.value); });
      pane.querySelector('#msgSend').addEventListener('click', send);
    }

    async function send() {
      const status = pane.querySelector('#msgStatus');
      const btn = pane.querySelector('#msgSend');
      const body = pane.querySelector('#msgBody').value.trim();
      const val = id => { const n = pane.querySelector(id); return n ? n.value : null; };
      status.className = ''; status.textContent = '';
      if (!body) { status.className = 'msg-err'; status.textContent = 'Write a message first.'; return; }
      const args = { p_scope: st.mode, p_recipient: null, p_course: null, p_audience: null, p_body: body };
      let office = false;
      if (st.mode === 'direct') {
        args.p_recipient = val('#msgTo');
        if (!args.p_recipient) { status.className = 'msg-err'; status.textContent = 'Choose who to send it to.'; return; }
        office = args.p_recipient === OFFICE_VALUE;
        if (office) args.p_recipient = null;
      } else if (st.mode === 'class') {
        args.p_course = val('#msgClass');
        args.p_audience = val('#msgAud');
        if (!args.p_course) { status.className = 'msg-err'; status.textContent = 'Choose a class.'; return; }
      } else {
        args.p_audience = val('#msgAud');
      }
      btn.disabled = true;
      try {
        const count = office
          ? await rpc('send_office_message', { p_body: body })
          : await rpc('send_message', args);
        status.className = 'msg-ok';
        status.textContent = office ? 'Sent to the school office.' : `Sent to ${plural(count, 'person')}.`;
        pane.querySelector('#msgBody').value = '';
      } catch (e) {
        status.className = 'msg-err';
        status.textContent = missingRpc(e) ? MISSING_RPC : (e.message || 'The message could not be sent.');
      } finally {
        btn.disabled = false;
      }
    }

    async function show(tab) {
      st.tab = tab;
      drawTabs();
      if (st.query.trim()) { drawSearch(); return; }
      if (tab === 'inbox') {
        await loadInbox();
        drawInbox();
        drawTabs();
        await markVisibleRead();
        st.unread = 0;
        drawTabs();
      } else if (tab === 'compose') {
        drawCompose();
      } else {
        await drawSent();
      }
    }

    // Load the people and classes this user may message, then open the inbox.
    try { st.contacts = (await rpc('message_contacts')) || []; } catch (e) { console.error('contacts:', e.message); }
    try { st.classes = (await rpc('message_classes')) || []; } catch (e) { console.error('classes:', e.message); }
    await show('inbox');

    // Pick up new messages while the page stays open.
    st.timer = setInterval(async () => {
      if (document.hidden || st.tab !== 'inbox') return;
      const before = st.inbox.length;
      await loadInbox();
      if (st.inbox.length !== before) {
        if (st.query.trim()) { drawSearch(); drawTabs(); }
        else { drawInbox(); drawTabs(); await markVisibleRead(); st.unread = 0; drawTabs(); }
      }
    }, REFRESH_MS);
  }

  window.Messaging = { mount, watchUnread };
})();