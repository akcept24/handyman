'use strict';
// QA live-walk 2026-12-20 residuals (guest role):
// 1. The computer-help price TABLE still quoted Wi-Fi as a bare "$119"
//    while the card on the same page (fixed 2026-12-18) and the wifi-mesh
//    page say "From $119" — same wording class, one missed cell.
// 2. The computer-help hero showed as a big gray empty block on load:
//    tech-hero.webp weighed 425 KB. Re-encoded to its display size
//    (960x1440, ~107 KB); both pages using it must declare the real
//    dimensions so the reserved box matches the file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

test('computer-help price table quotes Wi-Fi as From $119 like everywhere else', () => {
  const html = read('computer-help.html');
  assert.match(html, /Wi-Fi setup &amp; dead-zone fix<\/th><td>From \$119<\/td>/);
  assert.doesNotMatch(html, /Wi-Fi setup &amp; dead-zone fix<\/th><td>\$119<\/td>/);
});

test('tech hero image stays light and its declared size matches the file', () => {
  const bytes = fs.statSync(path.join(root, 'images/generated/tech-hero.webp')).size;
  assert.ok(bytes < 200_000, `tech-hero.webp is ${bytes} bytes — hero must stay light`);
  for (const page of ['computer-help.html', 'ai-at-home.html']) {
    const html = read(page);
    assert.match(html, /tech-hero\.webp"[^>]*width="960" height="1440"/, `${page} must declare 960x1440`);
  }
});
