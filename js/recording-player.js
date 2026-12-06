/* CKH lesson recording player controls (shared by admin, teacher, student
   and parent portals).

   RecordingPlayer.attach({ backdrop, box, player, close }) adds an
   "Expand" button (element fullscreen, with an iOS "theatre" fallback) and
   a "Theatre" toggle (~full-viewport / ~95vw x 90vh modal) above the player.
   The theatre choice is remembered for the session in sessionStorage.
   On phones it tries to lock landscape orientation while expanded and
   unlocks on exit. Esc and the Close button always work.

   - backdrop: the modal overlay element (the one that gets .open/.show)
   - box:      the modal box element inside it
   - player:   the iframe/video element (or its container, e.g. .lt-video)
   - close:    optional function that closes the modal (used by the theatre X)
*/
(function () {
  'use strict';

  const THEATRE_KEY = 'ckh-rec-theatre';
  let cssDone = false;

  function injectCss() {
    if (cssDone || document.getElementById('ckh-rp-css')) return;
    cssDone = true;
    const s = document.createElement('style');
    s.id = 'ckh-rp-css';
    s.textContent = [
      '.rp-bar{display:flex;gap:8px;justify-content:flex-end;margin:0 0 10px;flex-wrap:wrap}',
      '.rp-btn{border:1px solid rgba(255,255,255,.4);background:rgba(255,255,255,.14);color:#fff;border-radius:8px;padding:7px 13px;font-size:12.5px;font-weight:700;cursor:pointer;font-family:inherit;min-height:36px}',
      '.rp-btn:hover{background:rgba(255,255,255,.26)}',
      '.rp-btn:focus-visible{outline:2px solid #e3c47c;outline-offset:2px}',
      '.rp-btn.rp-theatre-on{background:var(--gold-500,#c9a13a);color:var(--navy-950,#071b3a);border-color:transparent}',
      '.rp-close-theatre{display:none;background:#b91c1c;border-color:#b91c1c}',
      '.rp-player-wrap{position:relative;min-width:0}',
      '.rp-player-wrap iframe,.rp-player-wrap video{display:block}',
      /* Wide "theatre" modal (~95vw x 90vh, remembered per session) */
      '.rp-box.rp-wide{width:96vw!important;max-width:1500px!important;height:92vh!important;max-height:92vh!important;display:flex;flex-direction:column;overflow:hidden}',
      '.rp-box.rp-wide .rp-player-wrap{flex:1;min-height:0;display:flex;align-items:center;justify-content:center}',
      '.rp-box.rp-wide .rp-player-wrap>iframe,.rp-box.rp-wide .rp-player-wrap>video{flex:1;width:100%;height:100%;border:0;min-height:0}',
      /* containers that size themselves with a padding-top aspect hack (e.g. .lt-video) */
      '.rp-box.rp-wide .rp-player-wrap>.lt-video,.rp-theatre .rp-player-wrap>.lt-video{flex:1 1 auto;width:100%!important;height:100%!important;min-height:0;padding-top:0!important}',
      /* iOS/fullscreen fallback: fixed theatre filling the viewport */
      '.rp-theatre{padding:0!important;background:#000!important;align-items:stretch!important;justify-content:stretch!important}',
      '.rp-theatre .rp-box{width:100%!important;max-width:none!important;height:100dvh!important;max-height:100dvh!important;margin:0!important;border-radius:0!important;background:#000!important;color:#fff;display:flex;flex-direction:column;overflow:hidden;padding:12px!important;box-sizing:border-box}',
      '.rp-theatre .rp-hide-in-theatre{display:none!important}',
      '.rp-theatre .rp-player-wrap{flex:1;min-height:0;display:flex;align-items:center;justify-content:center}',
      '.rp-theatre .rp-player-wrap>iframe,.rp-theatre .rp-player-wrap>video{flex:1;width:100%;height:100%;border:0;min-height:0}',
      '.rp-theatre .rp-close-theatre{display:inline-flex}',
      '@media (max-width:720px){.rp-btn{padding:10px 14px;min-height:40px}}'
    ].join('\n');
    document.head.appendChild(s);
  }

  function theatrePref() {
    try { return sessionStorage.getItem(THEATRE_KEY) === '1'; } catch (e) { return false; }
  }
  function setTheatrePref(v) {
    try { sessionStorage.setItem(THEATRE_KEY, v ? '1' : '0'); } catch (e) { /* private mode */ }
  }

  function isPhone() {
    return window.matchMedia('(max-width: 820px)').matches || (navigator.maxTouchPoints > 0 && window.innerWidth < 1024);
  }
  function lockOrientation() {
    if (!isPhone()) return;
    try {
      const so = screen.orientation;
      if (so && so.lock) { const p = so.lock('landscape'); if (p && p.catch) p.catch(() => {}); }
    } catch (e) { /* orientation lock is best-effort */ }
  }
  function unlockOrientation() {
    try {
      const so = screen.orientation;
      if (so && so.unlock) so.unlock();
    } catch (e) { /* ignore */ }
  }

  // backdrop: modal overlay; box: modal box; player: iframe/video (or its
  // container such as .lt-video); close: optional modal-close callback.
  function attach(opts) {
    injectCss();
    const backdrop = opts && opts.backdrop;
    const box = opts && opts.box;
    const player = opts && opts.player;
    const onClose = typeof opts.close === 'function' ? opts.close : null;
    if (!backdrop || !box || !player) return null;
    if (box.__rpApi) return box.__rpApi;

    box.classList.add('rp-box');

    // Wrap the media so wide/theatre modes can size it.
    let wrap = player.closest('.rp-player-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'rp-player-wrap';
      player.parentNode.insertBefore(wrap, player);
      wrap.appendChild(player);
    }
    // The top-level child of the box that contains the player stays visible
    // in theatre mode; everything else is hidden.
    let wrapRoot = wrap;
    while (wrapRoot.parentElement && wrapRoot.parentElement !== box) wrapRoot = wrapRoot.parentElement;

    // Hide non-player children while in theatre mode.
    Array.from(box.children).forEach(el => {
      if (el === wrapRoot || el.classList.contains('rp-bar')) return;
      el.classList.add('rp-hide-in-theatre');
    });

    // Control bar above the player.
    let bar = box.querySelector('.rp-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'rp-bar';
      const expandBtn = document.createElement('button');
      expandBtn.type = 'button';
      expandBtn.className = 'rp-btn';
      expandBtn.innerHTML = '&#x26F6; Expand';
      expandBtn.setAttribute('aria-label', 'Expand player to fullscreen');
      const theatreBtn = document.createElement('button');
      theatreBtn.type = 'button';
      theatreBtn.className = 'rp-btn';
      theatreBtn.textContent = 'Theatre';
      theatreBtn.setAttribute('aria-pressed', 'false');
      const closeTheatreBtn = document.createElement('button');
      closeTheatreBtn.type = 'button';
      closeTheatreBtn.className = 'rp-btn rp-close-theatre';
      closeTheatreBtn.innerHTML = '&#10005; Close';
      bar.appendChild(expandBtn);
      bar.appendChild(theatreBtn);
      bar.appendChild(closeTheatreBtn);
      wrapRoot.parentNode.insertBefore(bar, wrapRoot);
    }
    const expandBtn = bar.querySelector('.rp-btn');
    const theatreBtn = bar.querySelectorAll('.rp-btn')[1];
    const closeTheatreBtn = bar.querySelector('.rp-close-theatre');

    let theatreOn = false;

    function syncTheatreBtn() {
      const wide = box.classList.contains('rp-wide');
      theatreBtn.classList.toggle('rp-theatre-on', wide || theatreOn);
      theatreBtn.setAttribute('aria-pressed', String(wide || theatreOn));
      theatreBtn.textContent = theatreOn ? 'Exit theatre' : (wide ? 'Exit wide view' : 'Theatre');
    }

    function enterTheatre() {
      backdrop.classList.add('rp-theatre');
      theatreOn = true;
      closeTheatreBtn.style.display = '';
      syncTheatreBtn();
      lockOrientation();
    }
    function exitTheatre() {
      backdrop.classList.remove('rp-theatre');
      theatreOn = false;
      closeTheatreBtn.style.display = 'none';
      syncTheatreBtn();
      unlockOrientation();
    }
    function toggleWide() {
      const on = !box.classList.contains('rp-wide');
      box.classList.toggle('rp-wide', on);
      setTheatrePref(on);
      syncTheatreBtn();
    }

    function requestElementFullscreen() {
      const el = wrap;
      const req = el.requestFullscreen || el.webkitRequestFullscreen || el.webkitRequestFullScreen;
      if (!req) return false;
      try {
        const res = req.call(el);
        if (res && typeof res.catch === 'function') {
          res.catch(() => { unlockOrientation(); enterTheatre(); });
        } else {
          lockOrientation();
        }
        return true;
      } catch (e) {
        return false;
      }
    }

    expandBtn.addEventListener('click', () => {
      if (document.fullscreenElement || document.webkitFullscreenElement) return;
      if (!requestElementFullscreen()) enterTheatre();
    });
    theatreBtn.addEventListener('click', () => {
      if (theatreOn) { exitTheatre(); return; }
      toggleWide();
    });
    closeTheatreBtn.addEventListener('click', () => {
      exitTheatre();
      if (onClose) onClose();
    });

    // Leaving element fullscreen unlocks orientation.
    const onFsChange = () => {
      if (!document.fullscreenElement && !document.webkitFullscreenElement) unlockOrientation();
    };
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);

    // Esc leaves theatre mode only (the modal's own Esc handler would
    // otherwise close the whole modal). Capture phase + immediate stop so
    // page-level document keydown handlers don't see it.
    const onKeyCapture = (e) => {
      if (e.key !== 'Escape') return;
      if (theatreOn) {
        e.stopImmediatePropagation();
        e.preventDefault();
        exitTheatre();
      } else if (box.classList.contains('rp-wide')) {
        // Desktop "theatre" (wide modal): Esc steps back to the normal modal.
        e.stopImmediatePropagation();
        e.preventDefault();
        toggleWide(); // toggles off and clears the remembered preference
      }
    };
    document.addEventListener('keydown', onKeyCapture, true);

    // If the modal closes while theatre is on, reset the theatre state so the
    // next open starts normally. Also drop element fullscreen if the modal
    // was closed while the player was fullscreen.
    const observer = new MutationObserver(() => {
      const visible = backdrop.classList.contains('open') || backdrop.classList.contains('show')
        || getComputedStyle(backdrop).display !== 'none';
      if (!visible) {
        if (theatreOn || backdrop.classList.contains('rp-theatre')) exitTheatre();
        const fe = document.fullscreenElement || document.webkitFullscreenElement;
        if (fe && wrap.contains(fe)) {
          const exit = document.exitFullscreen || document.webkitExitFullscreen;
          if (exit) { try { const r = exit.call(document); if (r && r.catch) r.catch(() => {}); } catch (e) { /* ignore */ } }
        }
      }
    });
    observer.observe(backdrop, { attributes: true, attributeFilter: ['class', 'style'] });

    // Restore the remembered wide/theatre preference.
    if (theatrePref()) box.classList.add('rp-wide');
    syncTheatreBtn();

    const api = {
      exitTheatre,
      destroy() {
        document.removeEventListener('fullscreenchange', onFsChange);
        document.removeEventListener('webkitfullscreenchange', onFsChange);
        document.removeEventListener('keydown', onKeyCapture, true);
        observer.disconnect();
        exitTheatre();
        unlockOrientation();
        delete box.__rpApi;
      }
    };
    box.__rpApi = api;
    return api;
  }

  window.RecordingPlayer = { attach };
})();
