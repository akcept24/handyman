'use strict';
// QA live-walk 2026-12-29 residuals (guest role, California Handymen):
// 1. Ask Alex answers scrolled to the END of the reply: after "typing"
//    the guest saw only the tail of a long answer, its beginning pushed
//    above the visible area of the panel. Bot/status messages now land
//    on the START of the new message; only the visitor's own messages
//    still scroll to the bottom.
// 2. The form error summary ("Please complete the highlighted fields
//    before sending.") sat BELOW the submit button, outside the initial
//    viewport, while focus landed on the first field at the top of the
//    form. The .form-status element is now the first element inside
//    every form, next to where the visitor lands.
// 3. computer-help's full price table dropped the "From" that the
//    service cards carry for the same jobs ($179 setup, $109 tune-up).
// 4. The homepage card read "Computer help from $95" with no context:
//    $95 is the visit & estimate fee (credited toward the work), while
//    computer work itself starts at $109.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

test('chat bot replies scroll to the start of the new message', () => {
  const js = read('chat-widget.js');
  const addMessage = js.slice(js.indexOf('function addMessage'), js.indexOf('function showBooking'));
  assert.match(addMessage, /type === 'user'/);
  // Reworked 2027-01-01: the offsetTop same-tick measurement did not
  // hold in a real browser; bot/status messages now go through the
  // rect-based, post-layout scroll helper.
  assert.match(addMessage, /scrollToMessageStart\(node\)/);
  assert.doesNotMatch(addMessage, /offsetTop/);
  // The old unconditional scroll-to-bottom must not come back.
  const scrolls = addMessage.match(/scrollTop = messagesNode\.scrollHeight/g) || [];
  assert.equal(scrolls.length, 1, 'only the user-message branch scrolls to the bottom');
});

test('form status summary is the first element inside every form', () => {
  const pages = fs.readdirSync(root).filter((name) => name.endsWith('.html'));
  let formsChecked = 0;
  for (const page of pages) {
    const html = read(page);
    const forms = html.match(/<form\b[^>]*>[\s\S]*?<\/form>/g) || [];
    for (const form of forms) {
      if (!form.includes('form-status')) continue;
      formsChecked += 1;
      const afterOpen = form.slice(form.indexOf('>') + 1).trimStart();
      assert.match(afterOpen, /^<p class="form-status"/, `${page}: form-status must open the form`);
      const statusAt = form.indexOf('form-status');
      const buttonAt = form.indexOf('type="submit"');
      assert.ok(buttonAt === -1 || statusAt < buttonAt, `${page}: form-status must precede the submit button`);
    }
  }
  assert.ok(formsChecked >= 50, `expected 50+ forms with a status element, saw ${formsChecked}`);
});

test('computer-help price table keeps the From of the service cards', () => {
  const html = read('computer-help.html');
  assert.match(html, /New computer setup &amp; data transfer \(up to 200 GB\)<\/th><td>From \$179<\/td>/);
  assert.match(html, /Computer tune-up<\/th><td>From \$109<\/td>/);
});

test('homepage explains the $95 as the credited visit & estimate fee', () => {
  const html = read('index.html');
  assert.doesNotMatch(html, /Computer help from \$95/);
  assert.match(html, /Computer help from \$109/);
  assert.match(html, /\$95 visit &amp; estimate, credited toward the work/);
});
