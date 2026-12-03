'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {resolve} = require('node:path');
const root = resolve(__dirname, '..');
const read = (p) => readFileSync(resolve(root, p), 'utf8');
const pages = [...read('sitemap.xml').matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
const parseForms = (html) => [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)];
const serviceForms = (html) => parseForms(html).filter((m) => /\bid="(?:hero|contact|modal)-form"/.test(m[1]));

test('all published forms explicitly submit their service safely without a GET fallback', () => {
  assert.equal(pages.length, 17);
  let count = 0;
  for (const url of pages) {
    const html = read(url === '/' ? 'index.html' : url.slice(1));
    for (const [, tag, body] of serviceForms(html)) {
      count++;
      assert.match(tag, /\bmethod="post"/i, url);
      assert.match(tag, /\baction="\/api\/submit-quote"/i, url);
      assert.match(body, /<(?:input|select)\b[^>]*\bname="service"/i, url);
      assert.match(body, /<button\b[^>]*\btype="submit"[^>]*\bdisabled\b[^>]*\bdata-js-submit\b/i, url);
      assert.match(body, /\bname="contact_consent"/i, url);
    }
  }
  assert.ok(count >= 35, 'service forms exist across the site');
});

test('coverage checks only ask for ZIP, without contact data', () => {
  let count = 0;
  for (const url of pages) {
    const html = read(url === '/' ? 'index.html' : url.slice(1));
    for (const [, tag, body] of parseForms(html).filter((m) => /\bid="zip-coverage-form"/.test(m[1]))) {
      count++;
      assert.match(tag, /\bmethod="post"/i, url);
      assert.match(tag, /\baction="\/api\/service-area"/i, url);
      assert.match(body, /\bname="zip"/, url);
      assert.doesNotMatch(body, /\bname="(?:email|phone|name|contact_consent)"/, url);
    }
  }
  assert.equal(count, 14);
});
