'use strict';
// QA live-walk 2027-01-01 residuals (guest role, California Handymen):
// 1. [repeat of 2026-12-29] Ask Alex: the reply was correct but its
//    start sat above the visible area of the panel — the guest saw the
//    tail of their own question and had to scroll by hand. Root cause
//    of the repeat: the 2026-12-29 fix measured offsetTop in the same
//    tick the reply was appended, while the typing bubble still sat
//    above the reply in the list (its later removal shifted the reply
//    up) and the stylesheet's scroll-behavior:smooth animated the jump.
//    Now the typing bubble is removed BEFORE the reply is added, and
//    the scroll runs post-layout via requestAnimationFrame, measures
//    getBoundingClientRect deltas and jumps with behavior 'auto'.
// 2. The thank-you page showed no request reference (the 2026-12-29
//    walk had seen one). The chain never carried one: the site's
//    /api/submit-quote discarded the Beckloop intake response, which
//    does return the cabinet order number. postLeadToBeckloop now
//    returns that order number, the API exposes it as `reference`,
//    script.js carries it to /thank-you.html?ref=…, and the page
//    renders it (digits-only, textContent) — or, when the cabinet sync
//    did not confirm, shows the honest phone-number fallback instead
//    of an invented number.
// 3. remote-it-support.html home tariff ($79/hr, $49 minimum) — the
//    walk reported it missing; it is in fact present twice on the
//    live page (scope note + FAQ). Pinned here so it cannot silently
//    disappear.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createApp, postLeadToBeckloop } = require('../server');

const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

const BECKLOOP_ENV = ['BECKLOOP_INTAKE_URL', 'BECKLOOP_INTAKE_SECRET', 'BECKLOOP_TENANT_ID'];
function setBeckloopEnv() {
  process.env.BECKLOOP_INTAKE_URL = 'https://beckloop.example/api/intake/web-lead';
  process.env.BECKLOOP_INTAKE_SECRET = 'test-secret';
  process.env.BECKLOOP_TENANT_ID = 'a22dcb52-7919-44cc-9855-2de349db4fb8';
}
function clearBeckloopEnv() {
  for (const key of BECKLOOP_ENV) delete process.env[key];
}

test('chat removes the typing bubble before the reply is added', () => {
  const js = read('chat-widget.js');
  const sendChat = js.slice(js.indexOf('async function sendChat'), js.indexOf("launcher.addEventListener('click'"));
  const replyAt = sendChat.indexOf("const reply = String(payload.reply)");
  const removeAt = sendChat.indexOf('typing.remove()', replyAt);
  const addAt = sendChat.indexOf("addMessage(reply, 'bot')");
  assert.ok(replyAt !== -1 && removeAt !== -1 && addAt !== -1, 'sendChat success path keeps its shape');
  assert.ok(removeAt < addAt, 'typing.remove() must precede addMessage(reply)');
  const catchAt = sendChat.indexOf('} catch (error) {');
  const catchRemoveAt = sendChat.indexOf('typing.remove()', catchAt);
  const catchAddAt = sendChat.indexOf('addMessage(error.message', catchAt);
  assert.ok(catchRemoveAt !== -1 && catchAddAt !== -1 && catchRemoveAt < catchAddAt, 'error path also removes typing first');
});

test('chat scrolls to a reply start with rects, post-layout, no smooth animation', () => {
  const js = read('chat-widget.js');
  assert.doesNotMatch(js, /\.offsetTop\b/, 'the offsetTop measurement that failed live must not come back');
  const helper = js.slice(js.indexOf('function scrollToMessageStart'), js.indexOf('function addMessage'));
  assert.match(helper, /getBoundingClientRect\(\)/);
  assert.match(helper, /requestAnimationFrame/);
  assert.match(helper, /scrollTo\(\{ top: Math\.max\(0, top\), behavior: 'auto' \}\)/);
});

test('chat booking confirmation quotes the request reference when present', () => {
  const js = read('chat-widget.js');
  assert.match(js, /result\.reference/);
  assert.match(js, /Your request reference is #\$\{reference\}/);
});

test('postLeadToBeckloop returns the cabinet order number from the intake receipt', async () => {
  setBeckloopEnv();
  try {
    const fetchImpl = async () => new Response(
      JSON.stringify({ ok: true, jobId: '252aca52-306c-4e46-917e-6fe9e6604d51', orderNumber: 1035 }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
    const result = await postLeadToBeckloop({
      fetchImpl,
      lead: { name: 'QA Test', phone: '+19495550100', service: 'computer-tech-help', zip: '91355' },
    });
    assert.deepEqual(result, { attempted: true, orderNumber: 1035 });
  } finally {
    clearBeckloopEnv();
  }
});

test('the cabinet sync budget is 12s so a loaded host cannot eat the receipt', () => {
  const server = read('server.js');
  const fn = server.slice(server.indexOf('async function postLeadToBeckloop'), server.indexOf('function sendJson'));
  assert.match(fn, /AbortSignal\.timeout\(12_000\)/);
});

test('postLeadToBeckloop tolerates an unparseable receipt (lead is still durable)', async () => {
  setBeckloopEnv();
  try {
    const fetchImpl = async () => new Response('not json', { status: 200 });
    const result = await postLeadToBeckloop({
      fetchImpl,
      lead: { name: 'QA Test', phone: '+19495550100', service: 'computer-tech-help', zip: '91355' },
    });
    assert.deepEqual(result, { attempted: true, orderNumber: null });
  } finally {
    clearBeckloopEnv();
  }
});

test('postLeadToBeckloop is a no-op without env configuration', async () => {
  clearBeckloopEnv();
  const fetchImpl = async () => { throw new Error('must not be called'); };
  const result = await postLeadToBeckloop({ fetchImpl, lead: { name: 'QA Test', phone: '+19495550100' } });
  assert.deepEqual(result, { attempted: false });
});

async function startServer(options = {}) {
  const server = createApp(options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

function telegramOk() {
  return { ok: true, json: async () => ({ ok: true, result: { message_id: 17 } }) };
}

const QA_LEAD = {
  name: 'QA Test', phone: '(949) 555-0100', email: '',
  service: 'computer-tech-help', zip: '91355', message: 'QA Test — please ignore',
  form_type: 'contact_form', consent_version: '2026-08-20', contact_consent: true,
};

test('submit-quote returns the reference when the cabinet sync confirms an order number', async (t) => {
  setBeckloopEnv();
  t.after(() => clearBeckloopEnv());
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handymen-leads-'));
  const { server, baseUrl } = await startServer({
    telegramToken: 'test-token', chatId: '123',
    leadStorePath: path.join(storeDir, 'leads.jsonl'),
    fetchImpl: async (url) => {
      if (String(url).includes('api.telegram.org')) return telegramOk();
      if (String(url) === process.env.BECKLOOP_INTAKE_URL) {
        return new Response(JSON.stringify({ ok: true, jobId: 'job-1', orderNumber: 1035 }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  t.after(() => server.close());

  const response = await fetch(`${baseUrl}/api/submit-quote`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(QA_LEAD),
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.success, true);
  assert.equal(payload.delivered, true);
  assert.equal(payload.reference, '1035');
});

test('submit-quote omits the reference when the cabinet sync fails (no invented number)', async (t) => {
  setBeckloopEnv();
  t.after(() => clearBeckloopEnv());
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handymen-leads-'));
  const { server, baseUrl } = await startServer({
    telegramToken: 'test-token', chatId: '123',
    leadStorePath: path.join(storeDir, 'leads.jsonl'),
    fetchImpl: async (url) => {
      if (String(url).includes('api.telegram.org')) return telegramOk();
      throw new Error('beckloop unreachable');
    },
  });
  t.after(() => server.close());

  const response = await fetch(`${baseUrl}/api/submit-quote`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(QA_LEAD),
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.success, true);
  assert.equal(payload.delivered, true);
  assert.equal('reference' in payload, false, 'a failed cabinet sync must not fabricate a reference');
});

test('script.js carries a validated reference to the thank-you page', () => {
  const js = read('script.js');
  assert.match(js, /result\.reference/);
  assert.match(js, /\/thank-you\.html\?ref=\$\{reference\}/);
  // The bare redirect stays as the no-reference fallback.
  assert.match(js, /window\.location\.assign\('\/thank-you\.html'\)/);
});

test('thank-you page renders the reference safely and keeps an honest fallback', () => {
  const html = read('thank-you.html');
  assert.match(html, /id="request-reference"/);
  assert.match(html, /id="request-reference-fallback"/);
  assert.match(html, /give the phone number you entered on the form/);
  assert.match(html, /<script src="thank-you\.js" defer><\/script>/);
  assert.doesNotMatch(html, /<script>[\s\S]*?URLSearchParams/, 'no inline script (CSP script-src self)');

  const js = read('thank-you.js');
  assert.match(js, /URLSearchParams/);
  assert.match(js, /\/\^\[0-9\]\{1,10\}\$\//);
  assert.match(js, /textContent = `#\$\{ref\}`/);
  assert.doesNotMatch(js, /innerHTML/);
});

test('server serves thank-you.js as a static file', () => {
  const server = read('server.js');
  assert.match(server, /\['\/thank-you\.js', 'thank-you\.js'\]/);
});

test('every STATIC_FILES entry exists on disk and is copied into the Docker image', () => {
  // The Dockerfile copies files by name; a page asset registered in
  // server.js but missing from the COPY list 404s in production while
  // every local check stays green (thank-you.js, first deploy of this
  // wave). Pin the parity for the whole map, not just the new file.
  const server = read('server.js');
  const mapBody = server.slice(server.indexOf('const STATIC_FILES = new Map(['), server.indexOf(']);', server.indexOf('const STATIC_FILES')));
  const files = [...mapBody.matchAll(/\[\s*'\/[^']*',\s*'([^']+)'\s*\]/g)].map((m) => m[1]);
  assert.ok(files.length >= 30, `expected the full static map, saw ${files.length}`);
  const dockerfile = read('Dockerfile');
  const firstCopyLine = dockerfile.split('\n').find((line) => line.startsWith('COPY package.json'));
  const pageCopyLine = dockerfile.split('\n').find((line) => line.startsWith('COPY index.html'));
  const copied = new Set(`${firstCopyLine} ${pageCopyLine}`.split(/\s+/));
  for (const file of files) {
    assert.ok(fs.existsSync(path.join(root, file)), `${file} is in STATIC_FILES but missing on disk`);
    if (file.startsWith('images/')) continue;
    assert.ok(copied.has(file), `${file} is in STATIC_FILES but not copied by the Dockerfile`);
  }
});

test('remote-it-support states the home tariff next to the office session price', () => {
  const html = read('remote-it-support.html');
  assert.match(html, /\$79\/hr with a \$49 minimum/, 'scope note states the home tariff');
  assert.match(html, /Home remote help is billed by time: \$79\/hr with a \$49 minimum/, 'FAQ states the home tariff');
  assert.match(html, /\$79 per session/, 'the office flat session price stays untouched');
});
