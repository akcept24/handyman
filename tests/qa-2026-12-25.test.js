'use strict';
// QA live-walk 2026-12-25 residuals (guest role, California Handymen):
// 1. Mesh Wi-Fi pricing contradicted itself: wifi-mesh promised "flat
//    prices" over "From $..." figures, and computer-help called the mesh
//    "$169 flat". Canon (services-feed.json + JSON-LD): Wi-Fi setup
//    "from $119", mesh installation "from $169" — starting prices.
// 2. Clean URLs with a trailing slash (/computer-help/) returned the
//    bare JSON 404; the server now redirects them to the .html page and
//    serves a branded 404.html for anything else unknown.
// 3. The chat answered a direct remote-price question with the full
//    three-menu dump and no holiday note; it now has a short canned
//    remote_price reply with the holiday line.
// 4. thank-you stacked the one-business-hour promise directly over the
//    holiday exception; the exception is now signposted as primary.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

test('wifi-mesh sells starting prices and never promises flat prices', () => {
  const html = read('wifi-mesh.html');
  assert.doesNotMatch(html, /flat price/i);
  assert.match(html, /service-price">From \$119</);
  assert.match(html, /service-price">From \$169</);
  assert.match(html, /service-price">From \$129</);
});

test('computer-help quotes mesh as From $169, same model as wifi-mesh', () => {
  const html = read('computer-help.html');
  assert.match(html, /service-price">From \$169</);
  assert.match(html, /Mesh Wi-Fi installation \(2–3 nodes\)<\/th><td>From \$169<\/td>/);
  assert.doesNotMatch(html, /\$169 flat/);
});

test('wifi-mesh remote-help line states the rate and the minimum', () => {
  const html = read('wifi-mesh.html');
  assert.match(html, /Home remote help \$79\/hr · \$49 minimum/);
  assert.doesNotMatch(html, /Home remote help from \$49/);
});

test('wifi-mesh speaks as "we" in its own copy', () => {
  const html = read('wifi-mesh.html');
  assert.doesNotMatch(html, /First I find the dead zones/);
  assert.doesNotMatch(html, /I confirm the flat price|I confirm the price/);
  assert.doesNotMatch(html, /before I leave/);
});

test('thank-you states the standard promise with no holiday exception (removed 2027-01-02)', () => {
  const html = read('thank-you.html');
  assert.match(html, /We typically respond within one business hour during opening hours/);
  assert.doesNotMatch(html, /Holiday exception:/);
  assert.doesNotMatch(html, /Outside the holiday period/);
});

test('branded 404 page exists and carries navigation', () => {
  const html = read('404.html');
  assert.match(html, /Page Not Found \| California Handymen/);
  assert.match(html, /href="\/computer-help\.html"/);
  assert.match(html, /href="\/wifi-mesh\.html"/);
  assert.match(html, /href="\/remote-it-support\.html"/);
  assert.match(html, /\(661\) 485-3595/);
});

test('clean URLs with a trailing slash redirect to the .html page', async () => {
  const { createApp } = require('../server');
  const server = createApp({});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const slug of ['computer-help', 'remote-it-support', 'wifi-mesh']) {
      const res = await fetch(`${base}/${slug}/`, { redirect: 'manual' });
      assert.equal(res.status, 301, `/${slug}/ must redirect`);
      assert.equal(res.headers.get('location'), `/${slug}.html`);
    }
    const missing = await fetch(`${base}/no-such-page/`, { redirect: 'manual' });
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get('content-type'), /text\/html/);
    const body = await missing.text();
    assert.match(body, /Page Not Found \| California Handymen/);
    assert.match(body, /href="\/wifi-mesh\.html"/);
    const apiMissing = await fetch(`${base}/api/nope`, { redirect: 'manual' });
    assert.equal(apiMissing.status, 404);
    assert.match(apiMissing.headers.get('content-type'), /application\/json/);
  } finally {
    server.close();
  }
});

test('chat answers a direct remote-price question with the short reply', () => {
  const { enforceReplyPolicy, SAFE_REPLIES, LOCALIZED_REPLIES } = require('../agent-core');
  const q = 'How much is remote tech help, and is it per session or per hour?';
  assert.equal(enforceReplyPolicy('{"intent":"services"}', q), SAFE_REPLIES.remote_price);
  assert.equal(enforceReplyPolicy('{"intent":"remote_price"}', q), SAFE_REPLIES.remote_price);
  assert.match(SAFE_REPLIES.remote_price, /\$79\/hr with a \$49 minimum/);
  // Holiday closure line removed 2027-01-02 with the seasonal banners.
  assert.doesNotMatch(SAFE_REPLIES.remote_price, /January 4|Holiday hours/);
  assert.doesNotMatch(LOCALIZED_REPLIES.ru.remote_price, /4 января/);
  assert.doesNotMatch(LOCALIZED_REPLIES.es.remote_price, /4 de enero/);
  assert.equal(
    enforceReplyPolicy('{"intent":"services"}', 'Сколько стоит удалённая помощь?'),
    LOCALIZED_REPLIES.ru.remote_price,
  );
  // A general services question still gets the full services reply.
  assert.equal(
    enforceReplyPolicy('{"intent":"services"}', 'my laptop has a virus'),
    SAFE_REPLIES.services,
  );
});
