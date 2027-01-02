'use strict';
// Post-storm offer 2027-01-02: after-storm check banner for the dry
// window (rain returns Jan 3-4), marked "REMOVE after Jan 6, 2027".
// Pin the offer, the from-$119 price, the form-first CTA, and the
// SB 1263 boundary (hazardous post-disaster debris cleanup is
// licensed-contractor work only - we do not take it on).
// Also pin the llms.txt pricing wording: published starting prices
// plus the two honest flat-rate exceptions.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

const OFFER_PAGES = ['index.html', 'furniture-assembly.html'];
const IT_PAGES = ['computer-help.html', 'wifi-mesh.html', 'remote-it-support.html'];

test('post-storm offer with SB 1263 boundary on index and furniture pages', () => {
  for (const page of OFFER_PAGES) {
    const html = read(page);
    assert.match(html, /POST-STORM OFFER Jan 2027/, page);
    assert.match(html, /REMOVE after Jan 6, 2027/, page);
    assert.match(html, /class="storm-notice"/, page);
    assert.match(html, /After the storm:/, page);
    assert.match(html, /gutters and downspouts, fence and gate repairs, leak checks/, page);
    assert.match(html, /from \$119/, page);
    assert.match(html, /cleanup of hazardous debris after flooding or fire is work for licensed contractors only/, page);
    assert.match(html, /we don&rsquo;t take it on/, page);
    // Form-first CTA, phone second.
    const formCta = html.indexOf('href="#hero-form">Send the request form</a>');
    const phoneCta = html.indexOf('(661) 485-3595</a>', formCta);
    assert.ok(formCta > -1 && phoneCta > formCta, page);
  }
});

test('post-storm offer stays off the IT pages', () => {
  for (const page of IT_PAGES) {
    assert.doesNotMatch(read(page), /storm-notice|After the storm:/, page);
  }
});

test('storm-notice styles exist in styles.css', () => {
  assert.match(read('styles.css'), /\.storm-notice \{/);
});

test('llms.txt describes starting prices plus the two flat-rate exceptions', () => {
  const llms = read('llms.txt');
  assert.doesNotMatch(llms, /Flat published prices/);
  assert.match(llms, /Published starting prices on every service page/);
  assert.match(llms, /office remote support is \$79 per session/);
  assert.match(llms, /workstation setup is \$149 per workstation \(\$119 per workstation for 5\+ seats\)/);
});
