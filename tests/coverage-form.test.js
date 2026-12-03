'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server');
const { BUSINESS_PROFILE } = require('../agent-core');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');

test('local coverage lookup uses the existing area list and does not contact a provider', async t => {
  const providerCalls = [];
  const server = createApp({ fetchImpl: async (...args) => { providerCalls.push(args); throw new Error('unexpected delivery'); } });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/api/service-area`;
  const post = zip => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ zip }) });
  for (const [zip, covered] of [[BUSINESS_PROFILE.serviceAreaZips[0], true], ['10001', false]]) {
    const res = await post(zip);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { covered });
  }
  assert.equal((await post('913')).status, 400);
  assert.deepEqual(providerCalls, []);
});

function loadClient() {
  const makeElement = (value = '') => ({
    value, disabled: true, listeners: {},
    addEventListener(name, listener) { this.listeners[name] = listener; },
    classList: { add() {}, remove() {} }, setAttribute() {}, removeAttribute() {}, querySelector() {}, focus() {},
  });
  const select = makeElement('computer-tech-help');
  select.options = ['', 'computer-tech-help', 'office-moving'].map(value => ({ value }));
  const note = makeElement();
  const input = makeElement();
  const status = makeElement();
  const submit = makeElement();
  const zipForm = makeElement();
  zipForm.querySelector = selector => ({ '#coverage-zip': input, '[data-js-submit]': submit, '.form-status': status })[selector];
  const placeholder = makeElement();
  const elements = { 'modal-service': select, 'modal-message': note, 'booking-modal': placeholder, 'zip-coverage-form': zipForm };
  const calls = [];
  const win = { addEventListener() {}, dispatchEvent() {} };
  const document = {
    getElementById: id => elements[id] || placeholder,
    querySelectorAll: () => [], addEventListener() {}, body: placeholder, activeElement: placeholder,
  };
  let reply = true;
  const ctx = vm.createContext({
    document, window: win, AbortSignal, CustomEvent: class {},
    fetch: async (url, opts) => {
      calls.push({ url, method: opts.method, body: JSON.parse(opts.body) });
      if (reply === null) throw new Error('network offline');
      return { ok: true, json: async () => ({ covered: reply }) };
    },
  });
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../script.js'), 'utf8'), ctx);
  return { ctx, win, select, note, input, status, submit, zipForm, calls, setReply: answer => { reply = answer; } };
}

test('specialized modal page restores its default and preserves typed notes when changing cards', () => {
  const { win, select, note } = loadClient();
  win.openBookingModal('office-moving', 'Commercial moving');
  assert.equal(select.value, 'office-moving');
  assert.equal(note.value, 'Interested in: Commercial moving.');
  win.openBookingModal();
  assert.equal(select.value, 'computer-tech-help');
  assert.equal(note.value, '');
  note.value = 'User-provided detail';
  win.openBookingModal('office-moving', 'Commercial moving');
  assert.equal(note.value, 'User-provided detail');
});

test('US country prefix is normalized without truncating a pasted excess digit', () => {
  const { ctx } = loadClient();
  for (const [input, expected] of [['+1 (661) 259-0199', '(661) 259-0199'], ['661-259-01999', '661-259-01999']]) {
    ctx.field = { value: input };
    vm.runInContext('normalizePhone(field)', ctx);
    assert.equal(ctx.field.value, expected);
  }
});

test('ZIP form sends ZIP only and reports listed, not listed, and unavailable distinctly', async () => {
  const { input, status, submit, zipForm, calls, setReply } = loadClient();
  const submitForm = () => zipForm.listeners.submit({ preventDefault() {} });
  assert.equal(submit.disabled, false);
  input.value = '913';
  await submitForm();
  assert.match(status.textContent, /five-digit/);
  assert.equal(calls.length, 0);
  input.value = '91355';
  await submitForm();
  assert.deepEqual(calls, [{ url: '/api/service-area', method: 'POST', body: { zip: '91355' } }]);
  assert.match(status.textContent, /does not confirm appointment availability/);
  setReply(false);
  input.value = '10001';
  await submitForm();
  assert.match(status.textContent, /not listed/);
  setReply(null);
  await submitForm();
  assert.match(status.textContent, /could not check/);
  assert.equal(submit.disabled, false);
});
