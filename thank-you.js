'use strict';

// Request reference (QA 2027-01-01): the form flow redirects here with
// ?ref=<Beckloop cabinet order number> when the cabinet sync confirmed
// the request, so the client has a number to quote on a call. Digits
// only, rendered via textContent; without a valid ref the honest
// fallback ("give us the phone number from your form") stays visible
// instead — no number is ever invented here. External file because the
// site CSP (script-src 'self') blocks inline scripts.
(() => {
  const ref = new URLSearchParams(window.location.search).get('ref');
  if (!ref || !/^[0-9]{1,10}$/.test(ref)) return;
  const box = document.getElementById('request-reference');
  const value = document.getElementById('request-reference-value');
  const fallback = document.getElementById('request-reference-fallback');
  if (!box || !value || !fallback) return;
  value.textContent = `#${ref}`;
  box.hidden = false;
  fallback.hidden = true;
})();
