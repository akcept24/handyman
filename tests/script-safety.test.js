'use strict';

// H14 (Aikido first scan, 2026-12-01): script.js used innerHTML to
// swap and restore the submit button's content — an HTML-parsing
// sink on the landing's lead forms. The button flow now works with
// DOM nodes only (createElement / createTextNode / replaceChildren
// over cloned child nodes). These pins keep the sink from coming
// back: script.js must never parse markup strings again.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');

test('script.js contains no document.write / writeln', () => {
  assert.equal(/document\.write(?:ln)?\s*\(/.test(source), false);
});

test('script.js contains no innerHTML reads or writes', () => {
  assert.equal(/\.innerHTML\b/.test(source), false);
});

test('script.js contains no other HTML-parsing insertion sinks', () => {
  assert.equal(/\.outerHTML\b/.test(source), false);
  assert.equal(/insertAdjacentHTML\s*\(/.test(source), false);
  assert.equal(/DOMParser\b/.test(source), false);
});

test('the submit-button swap uses DOM nodes, not markup strings', () => {
  assert.match(source, /document\.createElement\('i'\)/);
  assert.match(source, /document\.createTextNode\(' Sending…'\)/);
  assert.match(source, /submitButton\.replaceChildren\(/);
  assert.match(source, /cloneNode\(true\)/);
});

test('form status messages still go through textContent', () => {
  assert.match(source, /status\.textContent = message;/);
});
