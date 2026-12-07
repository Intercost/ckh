/* CKH in-system document viewer (all four portals).

   openDocumentViewer({ title, name, getUrl | url, type }) opens a modal that
   renders the file without leaving the portal:
     - PDF    -> pdf.js (cdnjs, pinned) rendered to canvases: scroll, page
                 counter, zoom +/- and fit-to-width.
     - images -> inline with zoom +/-.
     - A/V    -> native player.
     - other  -> short note + Download button (no external viewers).

   getUrl may be an async function returning a FRESH signed URL each time the
   viewer opens, so expired links are re-signed automatically. Pass `url` for
   a static link instead. `type` is an optional mime type; the kind is
   detected from it or the file name.

   Expand/Theatre controls come from js/recording-player.js, which is loaded
   lazily if the page did not include it. */
(function () {
  'use strict';

  const PDFJS_VER = '3.11.174'; // last build that ships classic .js files on cdnjs (4.x is .mjs only)
  const PDFJS_LIB = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VER}/pdf.min.js`;
  const PDFJS_WORKER = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VER}/pdf.worker.min.js`;
  const SELF_SRC = (document.currentScript && document.currentScript.src) || '';

  let pdfjsPromise = null;
  let rpPromise = null;
  let modal = null;
  let current = null; // { name, getUrl, kind, destroy }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error('Failed to load ' + src));
      document.head.appendChild(s);
    });
  }

  function loadPdfJs() {
    if (window.pdfjsLib) { window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER; return Promise.resolve(window.pdfjsLib); }
    if (!pdfjsPromise) {
      pdfjsPromise = loadScript(PDFJS_LIB).then(() => {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
        return window.pdfjsLib;
      });
    }
    return pdfjsPromise;
  }

  function loadRecordingPlayer() {
    if (window.RecordingPlayer) return Promise.resolve(window.RecordingPlayer);
    if (!rpPromise) {
      const src = SELF_SRC ? new URL('recording-player.js', SELF_SRC).href : 'recording-player.js';
      rpPromise = loadScript(src).then(() => window.RecordingPlayer || null).catch(() => null);
    }
    return rpPromise;
  }

  function injectCss() {
    if (document.getElementById('ckh-dv-css')) return;
    const s = document.createElement('style');
    s.id = 'ckh-dv-css';
    s.textContent = [
      '.ckh-dv-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px;flex-wrap:wrap}',
      '.ckh-dv-title{font-family:\'Fraunces\',serif;font-size:17px;color:var(--navy-900,#0a274f);margin:0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.ckh-dv-actions{display:flex;gap:8px;flex:none}',
      '.ckh-dv-btn{border:1px solid var(--line,rgba(10,39,79,.14));background:#fff;color:var(--navy-900,#0a274f);border-radius:8px;padding:8px 14px;font-size:13px;font-weight:600;cursor:pointer;font-family:inherit;min-height:38px}',
      '.ckh-dv-btn:hover{border-color:var(--gold-500,#c9a13a)}',
      '.ckh-dv-btn:focus-visible{outline:2px solid var(--gold-500,#c9a13a);outline-offset:2px}',
      '.ckh-dv-zoom{display:flex;gap:6px;align-items:center;margin:0 0 10px}',
      '.ckh-dv-zoom .ckh-dv-btn{padding:5px 11px;min-height:32px;font-size:12.5px}',
      '.ckh-dv-zoom .ckh-dv-zoomval{font-size:12.5px;color:var(--ink-soft,#4a5674);min-width:44px;text-align:center;font-variant-numeric:tabular-nums}',
      '.ckh-dv-body{position:relative;min-height:120px}',
      '.ckh-dv-pages{display:flex;flex-direction:column;gap:10px;align-items:center}',
      '.ckh-dv-page{position:relative;background:#fff;box-shadow:0 2px 10px rgba(0,0,0,.12);max-width:100%}',
      '.ckh-dv-page canvas{display:block;max-width:100%;height:auto}',
      '.ckh-dv-note{padding:36px 20px;text-align:center;color:var(--ink-soft,#4a5674);font-size:14px;line-height:1.6}',
      '.ckh-dv-note a{color:var(--navy-900,#0a274f);font-weight:700}',
      '.ckh-dv-media{display:flex;justify-content:center;background:#000;border-radius:10px;overflow:hidden}',
      '.ckh-dv-media video,.ckh-dv-media audio{width:100%;max-height:70vh;display:block}',
      '.ckh-dv-media audio{padding:14px;background:#111}',
      '.ckh-dv-imgwrap{display:flex;justify-content:center;overflow:auto;max-height:70vh;background:repeating-conic-gradient(#eee 0 25%,#fff 0 50%) 0 0/16px 16px;border-radius:10px}',
      '.ckh-dv-imgwrap img{display:block;transition:width .15s ease}',
      '.ckh-dv-status{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:var(--ink-soft,#4a5674);font-size:14px;background:rgba(255,255,255,.7)}',
      '.ckh-dv-download[disabled]{opacity:.65;cursor:default}',
      '.ckh-dv-spin{display:inline-block;width:11px;height:11px;margin-right:6px;border:2px solid rgba(10,39,79,.25);border-top-color:#0a274f;border-radius:50%;animation:ckh-dv-rot .7s linear infinite;vertical-align:-1px}',
      '@keyframes ckh-dv-rot{to{transform:rotate(360deg)}}',
      '@media (max-width:640px){.ckh-dv-download{white-space:normal;text-align:center}}',
      '.ckh-modal-box{background:#fff;border-radius:16px;max-width:960px;width:100%;max-height:92vh;overflow-y:auto;padding:20px;box-shadow:0 20px 60px rgba(0,0,0,.3);position:relative}',
      '.ckh-dv-close{position:absolute;top:10px;right:12px;background:none;border:none;font-size:22px;cursor:pointer;color:var(--ink-soft,#4a5674);z-index:5;line-height:1}',
      '@media (max-width:640px){.ckh-modal-box{padding:14px;border-radius:12px}.ckh-dv-title{font-size:15px}}'
    ].join('\n');
    document.head.appendChild(s);
  }

  function ensureModal() {
    if (modal) return modal;
    injectCss();
    modal = document.createElement('div');
    modal.id = 'ckhDocViewerModal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.style.cssText = 'position:fixed;inset:0;background:rgba(7,27,58,.6);z-index:6000;display:none;align-items:center;justify-content:center;padding:14px;';
    modal.innerHTML = `<div class="ckh-modal-box">
      <button type="button" class="ckh-dv-close" aria-label="Close">&#10005;</button>
      <div class="ckh-dv-bar">
        <h2 class="ckh-dv-title"></h2>
        <div class="ckh-dv-actions"><button type="button" class="ckh-dv-btn ckh-dv-download">Download</button></div>
      </div>
      <div class="ckh-dv-zoom" style="display:none;">
        <button type="button" class="ckh-dv-btn ckh-dv-zoomout" aria-label="Zoom out">&minus;</button>
        <span class="ckh-dv-zoomval"></span>
        <button type="button" class="ckh-dv-btn ckh-dv-zoomin" aria-label="Zoom in">+</button>
        <button type="button" class="ckh-dv-btn ckh-dv-zoomin" data-fit>Fit width</button>
      </div>
      <div class="ckh-dv-body"></div>
    </div>`;
    document.body.appendChild(modal);
    const box = modal.firstElementChild;
    modal.querySelector('.ckh-dv-close').addEventListener('click', close);
    modal.addEventListener('click', e => { if (e.target === modal) close(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && modal.style.display !== 'none' && !(window.RecordingPlayer && box.classList.contains('rp-theatre'))) close(); });
    modal.querySelector('.ckh-dv-download').addEventListener('click', () => { if (current) download(current); });
    return modal;
  }

  function kindOf(name, type) {
    const t = String(type || '').toLowerCase();
    const n = String(name || '').toLowerCase();
    if (t === 'application/pdf' || /\.pdf$/i.test(n)) return 'pdf';
    if (t.startsWith('image/') || /\.(jpe?g|png|gif|webp|bmp|svg|avif)$/i.test(n)) return 'image';
    if (t.startsWith('video/') || /\.(mp4|mov|webm|m4v|3gp)$/i.test(n)) return 'video';
    if (t.startsWith('audio/') || /\.(mp3|wav|ogg|m4a|aac|opus)$/i.test(n)) return 'audio';
    return 'other';
  }

  function body() { return modal.querySelector('.ckh-dv-body'); }
  function setStatus(html) {
    const b = body();
    b.innerHTML = `<div class="ckh-dv-status">${html}</div>`;
  }
  function clearBody() { body().innerHTML = ''; }

  async function resolveUrl(opts) {
    if (typeof opts.getUrl === 'function') return await opts.getUrl();
    return opts.url || '';
  }

  // ---------- renderers ----------
  async function renderPdf(url, opts) {
    const pdfjs = await loadPdfJs();
    const doc = await pdfjs.getDocument({ url }).promise;
    const wrap = document.createElement('div');
    wrap.className = 'ckh-dv-pages';
    const status = document.createElement('div');
    status.className = 'ckh-dv-status';
    status.textContent = 'Rendering pages…';
    body().appendChild(status);
    body().appendChild(wrap);

    let zoom = 1;
    const baseWidth = Math.min(modal.querySelector('.ckh-modal-box').clientWidth - 28, 860);
    const counter = document.createElement('div');
    counter.style.cssText = 'font-size:12px;color:var(--ink-soft,#4a5674);text-align:center;margin:8px 0 0;';
    const zoomBar = modal.querySelector('.ckh-dv-zoom');
    const zoomVal = modal.querySelector('.ckh-dv-zoomval');

    async function renderAll() {
      wrap.innerHTML = '';
      status.style.display = '';
      status.textContent = 'Rendering pages…';
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const vp0 = page.getViewport({ scale: 1 });
        const scale = (baseWidth * zoom) / vp0.width;
        const vp = page.getViewport({ scale: scale * dpr });
        const canvas = document.createElement('canvas');
        canvas.width = vp.width; canvas.height = vp.height;
        const ctx = canvas.getContext('2d');
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        const holder = document.createElement('div');
        holder.className = 'ckh-dv-page';
        holder.dataset.page = i;
        canvas.style.width = (vp.width / dpr) + 'px';
        canvas.style.height = 'auto';
        holder.appendChild(canvas);
        wrap.appendChild(holder);
      }
      status.style.display = 'none';
      updateCounter();
    }

    function updateCounter() {
      const pages = [...wrap.querySelectorAll('.ckh-dv-page')];
      if (!pages.length) { counter.textContent = ''; return; }
      const mid = window.scrollY + innerHeight * 0.35;
      let cur = 1;
      pages.forEach(p => { if (p.getBoundingClientRect().top + window.scrollY <= mid) cur = Number(p.dataset.page); });
      counter.textContent = `Page ${cur} of ${doc.numPages}`;
    }
    modal.addEventListener('scroll', updateCounter, { passive: true });
    window.addEventListener('scroll', updateCounter, { passive: true });
    // counter lives inside body so it scrolls with content
    body().appendChild(counter);

    zoomBar.style.display = 'flex';
    zoomVal.textContent = Math.round(zoom * 100) + '%';
    modal.querySelector('.ckh-dv-zoomin').onclick = () => { zoom = Math.min(zoom + 0.25, 4); zoomVal.textContent = Math.round(zoom * 100) + '%'; renderAll(); };
    modal.querySelector('.ckh-dv-zoomout').onclick = () => { zoom = Math.max(zoom - 0.25, 0.25); zoomVal.textContent = Math.round(zoom * 100) + '%'; renderAll(); };
    modal.querySelector('[data-fit]').onclick = () => { zoom = 1; zoomVal.textContent = '100%'; renderAll(); };

    await renderAll();
    return () => { try { doc.destroy(); } catch (e) {} modal.removeEventListener('scroll', updateCounter); window.removeEventListener('scroll', updateCounter); };
  }

  function renderImage(url, name, opts) {
    const wrap = document.createElement('div');
    wrap.className = 'ckh-dv-imgwrap';
    const img = document.createElement('img');
    img.alt = name || 'Document image';
    img.src = url;
    // Tap the image to open it full size in a new tab (fresh URL, so an
    // expired signature is re-created).
    img.style.cursor = 'zoom-in';
    img.title = 'Tap to open full size';
    img.addEventListener('click', () => {
      const openFull = async () => {
        try {
          const fresh = opts && typeof opts.getUrl === 'function' ? await resolveUrl(opts) : url;
          window.open(fresh || url, '_blank', 'noopener');
        } catch (e) { window.open(url, '_blank', 'noopener'); }
      };
      openFull();
    });
    img.onerror = () => showLoadError(opts, 'The image could not be loaded.');
    wrap.appendChild(img);
    body().appendChild(wrap);
    const zoomBar = modal.querySelector('.ckh-dv-zoom');
    const zoomVal = modal.querySelector('.ckh-dv-zoomval');
    let pct = 100;
    zoomBar.style.display = 'flex';
    zoomVal.textContent = pct + '%';
    function apply() { img.style.width = (baseImgWidth * pct / 100) + 'px'; img.style.maxWidth = 'none'; zoomVal.textContent = pct + '%'; }
    const baseImgWidth = Math.min(modal.querySelector('.ckh-modal-box').clientWidth - 28, 900);
    img.onload = () => { img.style.maxWidth = '100%'; img.style.width = 'auto'; };
    modal.querySelector('.ckh-dv-zoomin').onclick = () => { pct = Math.min(pct + 25, 400); apply(); };
    modal.querySelector('.ckh-dv-zoomout').onclick = () => { pct = Math.max(pct - 25, 25); apply(); };
    modal.querySelector('[data-fit]').onclick = () => { pct = 100; apply(); };
    return () => {};
  }

  function renderMedia(url, kind, opts) {
    const wrap = document.createElement('div');
    wrap.className = 'ckh-dv-media';
    const el = document.createElement(kind === 'video' ? 'video' : 'audio');
    el.controls = true;
    el.playsInline = true;
    el.preload = 'metadata';
    el.src = url;
    el.onerror = () => showLoadError(opts, 'The media file could not be loaded.');
    if (kind === 'video') el.style.maxHeight = '68vh';
    wrap.appendChild(el);
    body().appendChild(wrap);
    return () => { el.pause(); el.removeAttribute('src'); el.load(); };
  }

  function formatSize(bytes) {
    const n = Number(bytes);
    if (!isFinite(n) || n <= 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function renderOther(opts) {
    const note = document.createElement('div');
    note.className = 'ckh-dv-note';
    const name = String(opts.name || 'this file');
    const ext = name.includes('.') ? name.split('.').pop() : '';
    const size = formatSize(opts.size);
    note.innerHTML = `<strong>${escapeHtml(name)}</strong>${size ? `<br><span style="font-size:12.5px">${escapeHtml(size)}</span>` : ''}<br><br>` +
      `This file type${ext ? ` (.${escapeHtml(ext)})` : ''} can't be previewed inside the portal.<br>Use the <strong>Download</strong> button to open it on your device.`;
    body().appendChild(note);
    return () => {};
  }

  function escapeHtml(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  function markDownloaded(btn, setBtn) {
    setBtn('Downloaded ✓', false);
    setTimeout(() => { if (btn && btn.textContent === 'Downloaded ✓') setBtn('Download', false); }, 2000);
  }

  async function download(opts) {
    const btn = modal ? modal.querySelector('.ckh-dv-download') : null;
    const setBtn = (label, busy) => {
      if (!btn) return;
      btn.disabled = !!busy;
      btn.innerHTML = busy ? `<span class="ckh-dv-spin" aria-hidden="true"></span>${label}` : label;
    };
    setBtn('Downloading…', true);

    // 1) Preferred path: a signed URL created with the `download` option
    //    (response-content-disposition: attachment). A plain anchor click
    //    then makes the browser SAVE the file with the right name - no
    //    blob, no popup, works in Android WebViews. A cheap HEAD request
    //    first confirms the link is alive so a bad signature cannot
    //    navigate the tab to an error page.
    if (typeof opts.getDownloadUrl === 'function') {
      try {
        const url = await opts.getDownloadUrl();
        if (url) {
          const head = await fetch(url, { method: 'HEAD' }).catch(() => null);
          if (head && head.ok) {
            const a = document.createElement('a');
            a.href = url;
            a.download = opts.name || 'document';
            document.body.appendChild(a);
            a.click();
            a.remove();
            markDownloaded(btn, setBtn);
            return;
          }
        }
      } catch (e) { /* fall through to the blob path */ }
    }

    // 2) Blob fallback: fetch the file and hand the browser an object URL.
    //    Progress is shown when Content-Length is known.
    let httpError = false;
    try {
      const url = await resolveUrl(opts);
      if (!url) throw new Error('no url');
      const res = await fetch(url);
      if (!res.ok) { httpError = true; throw new Error('HTTP ' + res.status); }
      const total = parseInt(res.headers.get('content-length') || '0', 10) || 0;
      let blob;
      if (total > 0 && res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let received = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          received += value.length;
          const pct = Math.min(99, Math.round((received / total) * 100));
          setBtn(`Downloading ${pct}%`, true);
        }
        blob = new Blob(chunks, { type: res.headers.get('content-type') || opts.type || '' });
      } else {
        blob = await res.blob();
      }
      const obj = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = obj;
      a.download = opts.name || 'document';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(obj), 10000);
      markDownloaded(btn, setBtn);
    } catch (e) {
      // Last resort: open the signed URL in a new tab. fetch can fail on
      // CORS while a plain navigation still works; an HTTP error means the
      // link itself is bad, so say so either way.
      try {
        const url = await resolveUrl(opts);
        if (url) {
          const a = document.createElement('a');
          a.href = url; a.target = '_blank'; a.rel = 'noopener'; a.download = opts.name || 'document';
          document.body.appendChild(a); a.click(); a.remove();
          setBtn(httpError ? 'Download failed - tap to retry' : 'Download', false);
        } else {
          alert('The file could not be loaded. Please close this window and try again.');
          setBtn('Download failed - tap to retry', false);
        }
      } catch (e2) {
        alert('The file could not be downloaded. Please try again.');
        setBtn('Download failed - tap to retry', false);
      }
    }
  }

  function close() {
    if (!modal || modal.style.display === 'none') return;
    clearWatchdog();
    if (current && current.destroy) { try { current.destroy(); } catch (e) {} }
    if (current && current.api) { try { current.api.exitTheatre(); } catch (e) {} }
    modal.style.display = 'none';
    current = null;
  }

  // Error state with a working Retry: clears the body and re-opens with the
  // same options (getUrl re-signs, so an expired link heals itself).
  let watchdogTimer = null;
  function clearWatchdog() { if (watchdogTimer) { clearTimeout(watchdogTimer); watchdogTimer = null; } }

  function showLoadError(opts, message) {
    clearWatchdog();
    modal.querySelector('.ckh-dv-zoom').style.display = 'none';
    body().innerHTML = `<div class="ckh-dv-note">${escapeHtml(message || 'This file could not be previewed.')}<br><br><button type="button" class="ckh-dv-btn" id="ckhDvRetry">Retry</button></div>`;
    const retry = body().querySelector('#ckhDvRetry');
    if (retry) retry.addEventListener('click', () => { if (opts) open(opts); });
  }

  // If nothing but the loading spinner is left after a generous timeout,
  // show the error state instead of an endless "Loading document…".
  function armWatchdog(opts) {
    clearWatchdog();
    watchdogTimer = setTimeout(() => {
      watchdogTimer = null;
      if (!modal || modal.style.display === 'none') return;
      const b = body();
      // Real content only - the .ckh-dv-pages/.ckh-dv-imgwrap/.ckh-dv-media
      // wrappers are appended before their content finishes loading.
      const hasContent = b.querySelector('.ckh-dv-page, canvas, img, video, audio, .ckh-dv-note');
      const stillLoading = [...b.querySelectorAll('.ckh-dv-status')]
        .some(el => el.style.display !== 'none');
      if (!hasContent && (stillLoading || !b.firstElementChild)) {
        showLoadError(opts, 'The file is taking too long to load.');
      }
    }, 45000);
  }

  async function open(opts) {
    if (!opts) return;
    const m = ensureModal();
    if (current) close();
    clearWatchdog();
    const name = opts.name || opts.title || 'Document';
    m.querySelector('.ckh-dv-title').textContent = opts.title || name;
    m.querySelector('.ckh-dv-zoom').style.display = 'none';
    clearBody();
    setStatus('Loading document…');
    m.style.display = 'flex';

    const kind = opts.kind || kindOf(name, opts.type);
    let url = '';
    try { url = await resolveUrl(opts); } catch (e) { url = ''; }
    if (!url) {
      showLoadError(opts, 'The file could not be loaded.');
      return;
    }
    // The loading overlay must never sit on top of rendered content.
    clearBody();
    // Arm the watchdog BEFORE rendering: a hung pdfjs.getDocument() or a
    // media element that never fires load/error must still end in the
    // error state rather than an endless spinner.
    armWatchdog(opts);
    try {
      if (kind === 'pdf') current = { name, destroy: await renderPdf(url, opts) };
      else if (kind === 'image') current = { name, destroy: renderImage(url, name, opts) };
      else if (kind === 'video' || kind === 'audio') current = { name, destroy: renderMedia(url, kind, opts) };
      else current = { name, destroy: renderOther(opts) };
    } catch (e) {
      console.error('docviewer render failed', e);
      showLoadError(opts, 'This file could not be previewed.');
      return;
    }
    current = current || { name, destroy: () => {} };
    current.name = name;
    current.opts = opts;

    // Expand/Theatre controls (same behaviour as the recording player).
    const box = m.firstElementChild;
    const bodyEl = m.querySelector('.ckh-dv-body');
    loadRecordingPlayer().then(RP => {
      if (!RP || modal.style.display === 'none' || !current) return;
      current.api = RP.attach({
        backdrop: m,
        box,
        player: bodyEl,
        close
      });
    });
  }

  window.CKHDocViewer = { open, close };
  window.openDocumentViewer = open;
})();
