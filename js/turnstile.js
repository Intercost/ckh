/* Cloudflare Turnstile - CAPTCHA for the public application forms.
 *
 * DISABLED by default. To switch it on once you have created the keys in the
 * Cloudflare dashboard:
 *   1. Set window.CKH_TURNSTILE.enabled = true and .siteKey = '<site key>'
 *      in js/supabaseClient.js (see the CKH_TURNSTILE block there).
 *   2. Include this file on apply-teacher.html / apply-student.html
 *      (after js/db.js).
 *   3. SERVER-SIDE VERIFICATION IS STILL REQUIRED before this is real
 *      protection - see SECURITY_AUDIT.md "Manual steps". The token must be
 *      verified by an Edge Function (or a DB check) before the application
 *      row is trusted; client-side enforcement alone only stops casual bots.
 *
 * When enabled, ckhCaptchaToken() resolves to the Turnstile token (or null
 * on failure/timeout). When disabled it resolves to 'disabled' so callers
 * can treat "no token" uniformly.
 */
(function () {
  const cfg = (window.CKH_TURNSTILE = window.CKH_TURNSTILE || { enabled: false, siteKey: '' });
  let widgetId = null;
  let tokenPromise = null;

  function loadScript() {
    if (window.turnstile) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      s.async = true;
      s.defer = true;
      s.onload = resolve;
      s.onerror = () => reject(new Error('turnstile-load-failed'));
      document.head.appendChild(s);
    });
  }

  // Renders the widget into #ckh-turnstile (created if missing, placed right
  // before the page's primary submit button area or appended to body).
  async function ensureWidget() {
    if (widgetId !== null || !cfg.enabled || !cfg.siteKey) return;
    await loadScript();
    let holder = document.getElementById('ckh-turnstile');
    if (!holder) {
      holder = document.createElement('div');
      holder.id = 'ckh-turnstile';
      holder.style.cssText = 'display:flex;justify-content:center;margin:12px 0;';
      const btn = document.querySelector('button[type="submit"], .btn-gold, #submitBtn');
      if (btn && btn.parentNode) btn.parentNode.insertBefore(holder, btn);
      else document.body.appendChild(holder);
    }
    widgetId = window.turnstile.render(holder, {
      sitekey: cfg.siteKey,
      callback: () => {},
      'expired-callback': () => { tokenPromise = null; },
      'error-callback': () => { tokenPromise = null; }
    });
  }

  window.ckhCaptchaToken = async function () {
    if (!cfg.enabled || !cfg.siteKey) return 'disabled';
    try {
      await ensureWidget();
      if (tokenPromise) return tokenPromise;
      tokenPromise = new Promise((resolve) => {
        const deadline = Date.now() + 30000;
        const poll = () => {
          try {
            const t = window.turnstile.getResponse(widgetId);
            if (t) { resolve(t); return; }
          } catch (_) { /* widget not ready */ }
          if (Date.now() > deadline) { resolve(null); return; }
          setTimeout(poll, 250);
        };
        poll();
      });
      return tokenPromise;
    } catch (_) {
      return null;
    }
  };
})();
