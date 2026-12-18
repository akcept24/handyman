'use strict';
// Gate pins for the owner's order of 2026-12-18 ("чтоб всякая шелупонь не
// заходила на наши сайты и не писала нам"), after the live incident: a
// "travel catalogue" listing pitch (Fiona Byrne, touristferry.com) came
// through the lead form, reached the owner and Beckloop, and got an
// outbound call to a fictional number.
// Policy: classifier-blocked solicitations are dropped at the gate
// (API-level behaviour is pinned in server.test.js); flag-only cases —
// genuine repair text with a fictional-range phone — still deliver to a
// human with review flags. The NANP fictional range is any area code +
// 555 exchange + line 0100–0199; the old check only caught bare 555-...
const test = require('node:test');
const assert = require('node:assert/strict');
const { assessSpam } = require('../server');

const FIONA = {
  name: 'Fiona Byrne', phone: '(201) 555-0123', email: 'fiona@touristferry.com',
  zip: '10000', service: 'general-repairs',
  message: 'Hi, We run Tourist, a travel catalogue, and would like to add your business. It is free and there is no commission. Just reply "yes" to fiona@touristferry.com and I\'ll add you myself. Or you can do it yourself here: touristferry.com Fiona',
};

test('the observed catalogue listing pitch is blocked as a solicitation', () => {
  const result = assessSpam(FIONA);
  assert.equal(result.blocked, true, result.reasons.join(', '));
  assert.ok(result.reasons.includes('commercial-solicitation'));
});

test('the fictional-phone flag catches the full NANP fictional range', () => {
  for (const phone of ['(201) 555-0123', '(661) 555-0100', '(999) 555-0199', '1 (818) 555-0155']) {
    const result = assessSpam({ phone, message: 'Our interior door sticks and needs to be repaired.' });
    assert.ok(result.reasons.includes('fictional-phone'), `${phone} not flagged`);
    assert.equal(result.blocked, false, `${phone}: genuine repair text must not be blocked`);
  }
});

test('numbers outside the fictional range are not flagged', () => {
  for (const phone of ['(201) 555-0200', '(661) 259-0123', '(818) 456-7890']) {
    const result = assessSpam({ phone, message: 'Our interior door sticks and needs to be repaired.' });
    assert.ok(!result.reasons.includes('fictional-phone'), `${phone} wrongly flagged`);
  }
});

test('directory-mentioning genuine leads stay deliverable', () => {
  for (const message of [
    'I found you in a local directory and my kitchen cabinet door fell off. Can you repair it?',
    'Please add my name to your schedule — the fence gate needs repair this week.',
  ]) {
    const result = assessSpam({ phone: '(661) 259-0123', message });
    assert.equal(result.blocked, false, `${message} -> ${result.reasons.join(', ')}`);
  }
});
