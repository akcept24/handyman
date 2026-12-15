'use strict';
// Regression pin (QA finding 2026-12-13, repeated 2026-12-15): the site sells
// TWO different remote services at the same $79 — office remote support is
// $79 per session flat, home remote help is $79/hr with a $49 minimum. A bare
// price reads as a contradiction ($79 vs ~$158 for two hours). Every remote
// price on every published page must name its service on the same line:
// "office" for per-session prices, "home" for hourly / $49-minimum prices.
// Prices themselves are the owner's and must not change here — labels only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { resolve } = require('node:path');

const root = resolve(__dirname, '..');
const files = [
  ...readdirSync(root).filter(name => name.endsWith('.html')),
  'services-feed.json',
  'llms.txt',
];

function remotePriceLines(file) {
  return readFileSync(resolve(root, file), 'utf8')
    .split('\n')
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => /remote/i.test(line) && /\$\s?(79|49)\b/.test(line)
      // Subscription prices ($79/mo Tech Care) are a different product and
      // are labelled by the plan name; they are not session/hour prices.
      && !/\$\s?79\s*\/\s*mo/.test(line));
}

test('every remote price names its service (office per-session vs home per-hour)', () => {
  const failures = [];
  for (const file of files) {
    for (const { line, n } of remotePriceLines(file)) {
      const where = `${file}:${n}`;
      if (/\$\s?79\s+per session/i.test(line) && !/office/i.test(line)) {
        failures.push(`${where}: "$79 per session" without "office" — ${line.trim().slice(0, 120)}`);
      }
      if (/\$\s?79\s*(\/\s*hr|per hour)/i.test(line) && !/home/i.test(line)) {
        failures.push(`${where}: hourly $79 without "home" — ${line.trim().slice(0, 120)}`);
      }
      if (/\$\s?49\b/.test(line) && !/(home|office|lesson)/i.test(line)) {
        failures.push(`${where}: remote $49 without a service label — ${line.trim().slice(0, 120)}`);
      }
      if (/\$\s?79\b/.test(line) && !/(home|office)/i.test(line)) {
        failures.push(`${where}: remote $79 without a service label — ${line.trim().slice(0, 120)}`);
      }
      if (/from \$\s?49 remote/i.test(line)) {
        failures.push(`${where}: bare "From $49 remote" — ${line.trim().slice(0, 120)}`);
      }
    }
  }
  assert.deepEqual(failures, [], `Unlabelled remote prices:\n${failures.join('\n')}`);
});

test('the two remote prices themselves are unchanged (labels only, owner pricing)', () => {
  const all = files.map(f => readFileSync(resolve(root, f), 'utf8')).join('\n');
  assert.match(all, /Office remote support · \$79 per session/);
  assert.match(all, /Home remote help · \$79\/hr · min\. \$49/);
  assert.match(all, /Home remote help is \$79 per hour with a \$49 minimum\./);
});
