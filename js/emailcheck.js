/* CKH shared email validation (typo-safe).
 *
 * Used by the public application forms (apply-teacher, apply-student),
 * parent/contact email fields and the admin edit screens so every surface
 * applies the SAME rules:
 *   - trim + lowercase + strict format check
 *   - likely-typo detection with a "Did you mean ...?" suggestion
 *     (never silently rewrites the address - the user must accept it)
 *
 * The same typo list is enforced server-side by the insert guard in
 * migration_65, so bypassing the browser check still cannot save a
 * misspelled address.
 */
window.CKHEmail = (function () {
  'use strict';

  // Stricter than the browser's type="email": local part <=64 chars, domain
  // labels dot-separated, final label letters only (2-63), whole address
  // <=254 chars.
  const EMAIL_RE = /^[^\s@]{1,64}@[^\s@.]+(\.[^\s@.]+)*\.[A-Za-z]{2,63}$/;

  // Whole-domain misspellings -> intended domain.
  const TYPO_DOMAINS = {
    // provider misspellings
    'gmial.com': 'gmail.com', 'gmai.com': 'gmail.com', 'gnail.com': 'gmail.com',
    'gamil.com': 'gmail.com', 'gmil.com': 'gmail.com', 'gmal.com': 'gmail.com',
    'gmaill.com': 'gmail.com',
    'yaho.com': 'yahoo.com', 'yahooo.com': 'yahoo.com',
    'hotmial.com': 'hotmail.com', 'hotmal.com': 'hotmail.com',
    'hotmali.com': 'hotmail.com', 'hotmil.com': 'hotmail.com',
    'outlok.com': 'outlook.com',
    'iclod.com': 'icloud.com',
    // provider + wrong TLD combos seen in the wild
    'gmail.co': 'gmail.com', 'gmail.om': 'gmail.com', 'gmail.con': 'gmail.com',
    'gmail.cm': 'gmail.com', 'gmail.cmo': 'gmail.com', 'gmail.comm': 'gmail.com',
    'gmail.vom': 'gmail.com', 'gmail.xom': 'gmail.com', 'gmail.ocm': 'gmail.com',
    'gmail.c0m': 'gmail.com', 'gmail.co,m': 'gmail.com',
    'yahoo.co': 'yahoo.com', 'yahoo.con': 'yahoo.com', 'yahoo.cm': 'yahoo.com',
    'hotmail.co': 'hotmail.com', 'hotmail.con': 'hotmail.com',
    'hotmail.cm': 'hotmail.com', 'outlook.co': 'outlook.com',
    'outlook.con': 'outlook.com', 'outlook.cm': 'outlook.com',
    'icloud.co': 'icloud.com', 'icloud.con': 'icloud.com',
    'icloud.cm': 'icloud.com', 'aol.con': 'aol.com'
  };

  // Bare TLD typos -> .com (none of these are real TLDs except handled
  // separately below, so they are safe to fix on ANY domain).
  const TLD_TYPOS = {
    'con': 'com', 'cmo': 'com', 'vom': 'com', 'xom': 'com',
    'comm': 'com', 'ocm': 'com', 'c0m': 'com'
  };

  // '.cm' IS a real ccTLD (Cameroon), so a bare ".cm" is only treated as a
  // typo when the second-level label is a known freemail provider.
  const FREEMAIL_SLD = new Set([
    'gmail', 'googlemail', 'yahoo', 'hotmail', 'outlook', 'live', 'msn',
    'icloud', 'me', 'mac', 'aol', 'proton', 'protonmail', 'mail', 'gmx'
  ]);

  function normalize(value) {
    return String(value == null ? '' : value).trim().toLowerCase();
  }

  function isValid(value) {
    const e = normalize(value);
    return e.length > 0 && e.length <= 254 && EMAIL_RE.test(e);
  }

  function domainOf(email) {
    const e = normalize(email);
    const at = e.lastIndexOf('@');
    return at < 0 ? '' : e.slice(at + 1);
  }

  /* Returns the corrected full address ("name@gmail.com") when the domain
   * is a known typo, else null. Never rewrites anything else. */
  function suggestionFor(email) {
    const e = normalize(email);
    const at = e.lastIndexOf('@');
    if (at <= 0 || at === e.length - 1) return null;
    const local = e.slice(0, at);
    const domain = e.slice(at + 1);
    if (!domain || domain.indexOf(' ') >= 0) return null;

    let fixed = TYPO_DOMAINS[domain];

    if (!fixed) {
      const labels = domain.split('.');
      const tld = labels[labels.length - 1];
      if (labels.length >= 2 && TLD_TYPOS[tld]) {
        labels[labels.length - 1] = TLD_TYPOS[tld];
        fixed = labels.join('.');
      }
    }

    if (!fixed) {
      const labels = domain.split('.');
      if (labels.length >= 2) {
        const last = labels[labels.length - 1];
        const sld = labels[labels.length - 2];
        // "co,m" is never a real TLD; ".cm" only a typo for freemail providers.
        if (last === 'co,m' || (last === 'cm' && FREEMAIL_SLD.has(sld))) {
          labels[labels.length - 1] = 'com';
          fixed = labels.join('.');
        }
      }
    }

    if (!fixed || fixed === domain) return null;
    return local + '@' + fixed;
  }

  /* One-tap "Did you mean ...?" bar. Renders into `host` (a container
   * element): a message plus a button that accepts the suggestion by
   * calling onAccept(suggestion) - the caller decides what to do with it
   * (usually fill the input). hide() clears it. */
  function showTypoHint(host, email, onAccept) {
    if (!host) return function () {};
    const suggestion = suggestionFor(email);
    host.innerHTML = '';
    host.style.display = 'none';
    if (!suggestion) return function () {};
    host.innerHTML =
      '<span style="color:#8a5a00;">Did you mean <strong>' + escapeHtml(suggestion) + '</strong>?</span> ' +
      '<button type="button" class="btn btn-outline btn-sm" data-typo-use>Use this email</button>';
    host.style.display = 'block';
    const btn = host.querySelector('[data-typo-use]');
    if (btn) btn.addEventListener('click', () => { if (onAccept) onAccept(suggestion); });
    return function hide() { host.innerHTML = ''; host.style.display = 'none'; };
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  return { EMAIL_RE, normalize, isValid, domainOf, suggestionFor, showTypoHint };
})();
