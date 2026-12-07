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

  // pdf.js can leave a promise pending forever on corrupt files or a dead
  // worker; without a timeout open() never settles and callers' busy
  // states get stuck on "Opening...".
  function withTimeout(promise, ms, label) {
    return Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' timed out')), ms))
    ]);
  }

  function loadPdfJs() {
    if (window.pdfjsLib) { window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER; return Promise.resolve(window.pdfjsLib); }
    if (!pdfjsPromise) {
      pdfjsPromise = withTimeout(loadScript(PDFJS_LIB), 25000, 'PDF library').then(() => {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
        return window.pdfjsLib;
      });
      pdfjsPromise.catch(() => { pdfjsPromise = null; });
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
      '.ckh-dv-status{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;color:var(--ink-soft,#4a5674);font-size:14px;background:rgba(255,255,255,.7);text-align:center;padding:16px}',
      '.ckh-dv-progress{width:min(320px,80%);height:5px;background:rgba(10,39,79,.12);border-radius:3px;overflow:hidden}',
      '.ckh-dv-progress>i{display:block;height:100%;width:0;background:var(--gold-500,#c9a13a);border-radius:3px;transition:width .2s ease}',
      '.ckh-dv-dlmsg{display:none;margin:0 0 10px;padding:8px 12px;border:1px solid #f0c9c4;background:#fdf1ef;color:#8f2d22;border-radius:8px;font-size:13px;align-items:center;gap:8px;flex-wrap:wrap}',
      '.ckh-dv-dlmsg.show{display:flex}',
      '.ckh-dv-dlmsg .ckh-dv-btn{padding:4px 10px;min-height:30px;font-size:12px}',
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
      <div class="ckh-dv-dlmsg" role="alert"></div>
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
  // One persistent status overlay per open: renderers reuse it so the
  // spinner can show real progress and is hidden the moment content is up.
  function statusBox() {
    let el = body().querySelector('.ckh-dv-status');
    if (!el) {
      el = document.createElement('div');
      el.className = 'ckh-dv-status';
      body().appendChild(el);
    }
    el.style.display = '';
    return el;
  }
  function hideStatus() {
    const el = body().querySelector('.ckh-dv-status');
    if (el) el.style.display = 'none';
  }
  function setOpeningStatus(text) {
    statusBox().innerHTML = `<span class="ckh-dv-spin" aria-hidden="true"></span><span>${text || 'Opening document...'}</span>`;
  }
  function clearBody() { body().innerHTML = ''; }
  function dlMsg() { return modal ? modal.querySelector('.ckh-dv-dlmsg') : null; }
  function clearDlMsg() { const el = dlMsg(); if (el) { el.className = 'ckh-dv-dlmsg'; el.innerHTML = ''; } }
  function showDownloadError(message) {
    const el = dlMsg();
    if (!el) return;
    el.innerHTML = `<span>${escapeHtml(message || 'The download failed.')}</span><button type="button" class="ckh-dv-btn" id="ckhDvDlRetry">Retry</button>`;
    el.className = 'ckh-dv-dlmsg show';
    const retry = el.querySelector('#ckhDvDlRetry');
    if (retry) retry.addEventListener('click', () => { clearDlMsg(); if (current) download(current.opts || current); });
  }

  async function resolveUrl(opts) {
    if (typeof opts.getUrl === 'function') return await opts.getUrl();
    return opts.url || '';
  }

  // ---------- renderers ----------
  async function renderPdf(url, opts) {
    const pdfjs = await loadPdfJs();
    // Reuse the opening spinner: "Loading..." while pdf.js fetches the
    // document, then "Rendering page X of N" with a progress bar.
    const status = statusBox();
    status.innerHTML = `<span class="ckh-dv-spin" aria-hidden="true"></span><span id="ckhDvPdfMsg">Loading...</span><div class="ckh-dv-progress"><i id="ckhDvPdfBar"></i></div>`;
    const doc = await withTimeout(pdfjs.getDocument({ url }).promise, 45000, 'PDF document');
    const wrap = document.createElement('div');
    wrap.className = 'ckh-dv-pages';
    body().appendChild(wrap);
    const pdfMsg = () => status.querySelector('#ckhDvPdfMsg');
    const pdfBar = () => status.querySelector('#ckhDvPdfBar');
    const setPdfProgress = (text, pct) => {
      const m = pdfMsg(); if (m) m.textContent = text;
      const b = pdfBar(); if (b) b.style.width = Math.max(0, Math.min(100, pct)) + '%';
    };

    let zoom = 1;
    const baseWidth = Math.min(modal.querySelector('.ckh-modal-box').clientWidth - 28, 860);
    const counter = document.createElement('div');
    counter.style.cssText = 'font-size:12px;color:var(--ink-soft,#4a5674);text-align:center;margin:8px 0 0;';
    const zoomBar = modal.querySelector('.ckh-dv-zoom');
    const zoomVal = modal.querySelector('.ckh-dv-zoomval');

    async function renderAll() {
      wrap.innerHTML = '';
      status.style.display = '';
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const renderDeadline = Date.now() + 120000;
      for (let i = 1; i <= doc.numPages; i++) {
        if (Date.now() > renderDeadline) throw new Error('PDF rendering timed out');
        setPdfProgress(`Rendering page ${i} of ${doc.numPages}`, (i - 1) / doc.numPages * 100);
        const page = await withTimeout(doc.getPage(i), 30000, 'PDF page ' + i);
        const vp0 = page.getViewport({ scale: 1 });
        const scale = (baseWidth * zoom) / vp0.width;
        const vp = page.getViewport({ scale: scale * dpr });
        const canvas = document.createElement('canvas');
        canvas.width = vp.width; canvas.height = vp.height;
        const ctx = canvas.getContext('2d');
        await withTimeout(page.render({ canvasContext: ctx, viewport: vp }).promise, 45000, 'PDF page ' + i);
        const holder = document.createElement('div');
        holder.className = 'ckh-dv-page';
        holder.dataset.page = i;
        canvas.style.width = (vp.width / dpr) + 'px';
        canvas.style.height = 'auto';
        holder.appendChild(canvas);
        wrap.appendChild(holder);
        setPdfProgress(`Rendering page ${i} of ${doc.numPages}`, i / doc.numPages * 100);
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

    const rerender = () => renderAll().catch(err => {
      console.error('PDF re-render failed', err);
      showLoadError(opts, 'This file could not be previewed.');
    });
    zoomBar.style.display = 'flex';
    zoomVal.textContent = Math.round(zoom * 100) + '%';
    modal.querySelector('.ckh-dv-zoomin').onclick = () => { zoom = Math.min(zoom + 0.25, 4); zoomVal.textContent = Math.round(zoom * 100) + '%'; rerender(); };
    modal.querySelector('.ckh-dv-zoomout').onclick = () => { zoom = Math.max(zoom - 0.25, 0.25); zoomVal.textContent = Math.round(zoom * 100) + '%'; rerender(); };
    modal.querySelector('[data-fit]').onclick = () => { zoom = 1; zoomVal.textContent = '100%'; rerender(); };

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
    img.onload = () => { img.style.maxWidth = '100%'; img.style.width = 'auto'; hideStatus(); };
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
    el.addEventListener('loadedmetadata', hideStatus, { once: true });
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
    hideStatus();
    return () => {};
  }

  function escapeHtml(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  const DL_URL_FRESH_MS = 45 * 60 * 1000;

  function anchorDownloadClick(url, name) {
    const a = document.createElement('a');
    a.href = url;
    a.download = name || 'document';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  // Pre-generate the Content-Disposition signed URL when the viewer opens so
  // the Download click can fire synchronously inside the user gesture.
  function prepareViewerDownload(opts) {
    const o = (opts && opts.opts) || opts || {};
    if (!current) return;
    current.dlUrl = null;
    current.dlAt = 0;
    current.dlPromise = null;
    if (typeof o.getDownloadUrl !== 'function') { setDownloadBtn('Download', false); return; }
    setDownloadBtn('Preparing...', true);
    current.dlPromise = Promise.resolve()
      .then(() => o.getDownloadUrl())
      .then(u => {
        if (u) { current.dlUrl = u; current.dlAt = Date.now(); }
      })
      .catch(() => {})
      .finally(() => {
        // Ready (or failed - the click will retry / fall back to blob).
        if (current && current.opts === o) setDownloadBtn('Download', false);
      });
  }

  function setDownloadBtn(label, busy) {
    const btn = modal ? modal.querySelector('.ckh-dv-download') : null;
    if (!btn) return;
    btn.disabled = !!busy;
    btn.innerHTML = busy ? `<span class="ckh-dv-spin" aria-hidden="true"></span>${label}` : label;
  }

  async function download(rawOpts) {
    // Accept either the stored viewer options (current.opts) or a plain
    // options object - current itself only carries {name, opts, destroy}.
    const opts = (rawOpts && rawOpts.opts) || rawOpts || {};
    const name = opts.name || (current && current.name) || 'document';
    clearDlMsg();

    // 1) Fast path: a fresh pre-generated Content-Disposition URL -> plain
    //    anchor click, fully synchronous inside the tap. No await, so no
    //    popup/gesture blocking in Chrome or in-app WebViews.
    if (current && current.dlUrl && Date.now() - (current.dlAt || 0) < DL_URL_FRESH_MS) {
      anchorDownloadClick(current.dlUrl, name);
      setDownloadBtn('Downloaded', false);
      setTimeout(() => setDownloadBtn('Download', false), 2000);
      return;
    }

    // 2) No fresh URL: generate one now (button shows Preparing...), then
    //    click. If generation fails, fall through to the blob path.
    setDownloadBtn('Preparing...', true);
    if (typeof opts.getDownloadUrl === 'function') {
      try {
        const url = await opts.getDownloadUrl();
        if (url) {
          if (current) { current.dlUrl = url; current.dlAt = Date.now(); }
          anchorDownloadClick(url, name);
          setDownloadBtn('Downloaded', false);
          setTimeout(() => setDownloadBtn('Download', false), 2000);
          return;
        }
      } catch (e) { /* fall through to blob */ }
    }

    // 3) Blob fallback: fetch the preview URL and hand the browser an
    //    object URL with progress when Content-Length is known.
    setDownloadBtn('Downloading...', true);
    let fetched = null;
    try {
      const view = await resolveUrl(opts);
      if (!view) throw new Error('no url');
      const res = await fetch(view);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      fetched = res;
    } catch (e) {
      fetched = null;
    }
    if (fetched) {
      try {
        const res = fetched;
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
            setDownloadBtn(`Downloading ${pct}%`, true);
          }
          blob = new Blob(chunks, { type: res.headers.get('content-type') || opts.type || '' });
        } else {
          blob = await res.blob();
        }
        const obj = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = obj;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(obj), 10000);
        setDownloadBtn('Downloaded', false);
        setTimeout(() => setDownloadBtn('Download', false), 2000);
        return;
      } catch (e) { /* fall through to last resort */ }
    }

    // 4) Last resort: open the signed URL in a new tab. fetch can fail on
    //    CORS while a plain navigation still works; the click may be
    //    popup-blocked after the awaits, so show an inline retry either way.
    try {
      const view = await resolveUrl(opts);
      if (view) {
        const a = document.createElement('a');
        a.href = view; a.target = '_blank'; a.rel = 'noopener'; a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
      }
    } catch (e) { /* ignore - inline error below */ }
    showDownloadError('The download could not be completed. Check your connection and try again.');
    setDownloadBtn('Download', false);
  }

  function close() {
    if (!modal || modal.style.display === 'none') return;
    clearWatchdog();
    clearDlMsg();
    setDownloadBtn('Download', false);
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
  // show the error state instead of an endless "Opening document...".
  function armWatchdog(opts) {
    clearWatchdog();
    watchdogTimer = setTimeout(() => {
      watchdogTimer = null;
      if (!modal || modal.style.display === 'none') return;
      const b = body();
      // Real content only: rendered PDF pages, the "other" note, or media
      // that has actually loaded (a bare <img>/<video> still fetching does
      // NOT count - its spinner must not hang forever).
      const mediaReady = [...b.querySelectorAll('img, video, audio')]
        .some(el => el.tagName === 'IMG' ? (el.complete && el.naturalWidth > 0) : el.readyState > 0);
      const hasContent = !!b.querySelector('.ckh-dv-page, canvas, .ckh-dv-note') || mediaReady;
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
    clearDlMsg();
    setDownloadBtn('Download', false);
    setOpeningStatus('Opening document...');
    m.style.display = 'flex';

    const kind = opts.kind || kindOf(name, opts.type);
    let url = '';
    try { url = await resolveUrl(opts); } catch (e) { url = ''; }
    if (!url) {
      showLoadError(opts, 'The file could not be loaded.');
      return;
    }
    // The opening spinner stays up while the renderer takes over - each
    // renderer hides it the moment its first content is visible, so it can
    // never overlap rendered content.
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
    // Start signing the download URL in the background so the Download
    // button is ready ("Preparing..." -> "Download") by the time it is tapped.
    prepareViewerDownload(opts);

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
