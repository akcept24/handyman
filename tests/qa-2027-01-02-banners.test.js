'use strict';
// Seasonal banner removal 2027-01-02: the holiday closure banner
// (Dec 24, 2026 – Jan 1, 2027) and the Dec 2026 rain/storm banner were
// marked "REMOVE after Jan 2, 2027". Pin their absence so stale seasonal
// copy cannot silently come back on the public pages, in the stylesheet,
// or in the chat's canned remote-price reply.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

const BANNER_PAGES = ['index.html', 'computer-help.html', 'wifi-mesh.html', 'remote-it-support.html'];

test('no holiday or rain banner on the public pages', () => {
  for (const page of BANNER_PAGES) {
    const html = read(page);
    assert.doesNotMatch(html, /HOLIDAY NOTICE|holiday-notice|Holiday hours:/, page);
    assert.doesNotMatch(html, /RAIN NOTICE|rain-notice|Rain on the way:/, page);
    assert.match(html, /hero-layout/, page);
  }
});

test('no holiday or rain banner styles left in styles.css', () => {
  const css = read('styles.css');
  assert.doesNotMatch(css, /\.holiday-notice|\.rain-notice/);
});

test('chat remote-price reply carries no stale holiday closure line', () => {
  const core = read('agent-core.js');
  assert.doesNotMatch(core, /Holiday hours:/);
  assert.match(core, /\$79\/hr with a \$49 minimum/);
  assert.match(core, /flat \$79 per session/);
});
