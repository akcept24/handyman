'use strict';
// Regression pins for the QA live walk of 2026-12-18 (California Handymen,
// guest role). Prices themselves are the owner's — wording/labels only.
// 1. Wi-Fi setup was "$119 flat" on the computer-help card but "from $119"
//    in the same page's price table and on wifi-mesh — one wording: "from".
// 2. Home remote help mixed three minimum statements ("30-minute minimum",
//    "$49 minimum for the first 30 minutes", "min. $49"). Canonical: $79 per
//    hour with a $49 minimum (same sentence the remote-price-labels pin uses).
// 3. The chat's canned "services" reply quoted only "remote help $79/hr" —
//    no office per-session variant, no $49 minimum — so a guest asking from
//    the homepage (per-session wording) could not reconcile prices.
// 4. Form validation never reset: after a blocked submit, red highlights
//    and the error banner stayed until the next submit even when the guest
//    had fixed every field.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');

const root = resolve(__dirname, '..');
const read = name => readFileSync(resolve(root, name), 'utf8');

test('computer-help Wi-Fi card says "From $119", never "$119 flat"', () => {
  const page = read('computer-help.html');
  assert.ok(!page.includes('$119 flat'), 'computer-help.html still contains "$119 flat"');
  const card = page.slice(page.indexOf('Wi-Fi setup &amp; dead-zone fix'));
  assert.match(card.slice(0, 600), /From \$119/);
});

test('home remote minimum is stated one way: $49 minimum, no 30-minute minimum', () => {
  const page = read('computer-help.html');
  assert.ok(!/30-minute minimum/i.test(page), 'stale "30-minute minimum" remains');
  assert.ok(!/for the first 30 minutes/i.test(page), 'stale "$49 for the first 30 minutes" remains');
  assert.match(page, /Home remote help is \$79 per hour with a \$49 minimum\./);
  assert.match(page, /Minimum charge \$49\./);
});

test('homepage remote card shows BOTH remote prices', () => {
  const page = read('index.html');
  assert.match(page, /Office remote support · \$79 per session/);
  assert.match(page, /Home remote help · \$79\/hr · min\. \$49/);
});

test('chat services reply names both remote variants and the $49 minimum', () => {
  const { SAFE_REPLIES, LOCALIZED_REPLIES } = require('../agent-core.js');
  assert.match(SAFE_REPLIES.services, /home: \$79\/hr with a \$49 minimum; office: \$79 per session/);
  assert.match(LOCALIZED_REPLIES.ru.services, /минимум \$49/);
  assert.match(LOCALIZED_REPLIES.es.services, /mínimo de \$49/);
});

test('form validation clears highlights live as fields are fixed', () => {
  const script = read('script.js');
  assert.match(script, /form\.addEventListener\('input', refreshField\)/);
  assert.match(script, /form\.addEventListener\('change', refreshField\)/);
  assert.match(script, /field\.removeAttribute\('aria-invalid'\)/);
});
