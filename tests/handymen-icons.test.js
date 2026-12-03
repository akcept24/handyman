'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {resolve} = require('node:path');
const {createApp} = require('../server');
const load = p => readFileSync(resolve(__dirname,'..',p),'utf8');
const spritePath = '/images/handymen-icons-v1.svg';
const sprite = load(spritePath.slice(1));
const iconNames = new Set([...sprite.matchAll(/<symbol id="([\w-]+)" viewBox="0 0 24 24">/g)].map(x=>x[1]));
const publicPages = [...load('sitemap.xml').matchAll(/<loc>[^<]+\/([^/<]*)<\/loc>/g)].map(m=>m[1]||'index.html');
test('every first-party icon on published pages resolves to a licensed local symbol', () => {
  assert.equal(publicPages.length,17);
  assert.ok(iconNames.size > 60);
  assert.match(sprite,/Permission to use, copy, modify/);
  assert.doesNotMatch(sprite,/<script\b|<foreignObject\b|\bhref=/i);
  let refs=0;
  for(const p of [...publicPages, 'thank-you.html', 'script.js','chat-widget.js']){
    const src=load(p);
    if (p === 'index.html') {
      // Protect the unchanged homepage voice integration. Its original icon
      // element names resolve via CSS SVG masks instead of the webfont.
      const classes=[...src.matchAll(/<i\b[^>]*class="fas fa-([\w-]+)/g)].map(m=>m[1]);
      assert.ok(classes.length>20);
      const css=load('styles.css');
      for(const name of classes) assert.ok(css.includes('i.fas.fa-'+name+' { --handymen-home-mask:'), name);
    } else assert.doesNotMatch(src,/font-awesome|\bfas fa-|\bfar fa-/i,p);
    for(const [,name] of src.matchAll(/\/images\/handymen-icons-v1\.svg#([\w-]+)/g)){
      assert.ok(iconNames.has(name),p+' → '+name);
      refs++;
    }
  }
  assert.ok(refs > 600);
  for(const name of ['wrench','sofa','wifi','bot','map-pin','phone','message-circle-more','loader-circle','x','send']){
    assert.ok(iconNames.has(name),name);
  }
});
test('the packaged image server serves the SVG with a valid media type', async (t) => {
  const app = createApp({telegramToken:'',chatId:'',openRouterKey:'',leadStorePath:null});
  await new Promise(resolve => app.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => app.close(resolve)));
  const response=await fetch('http://127.0.0.1:'+app.address().port+spritePath);
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-type'),/^image\/svg\+xml/);
  assert.equal(await response.text(),sprite);
  assert.match(load('Dockerfile'),/^COPY images \.\/images$/m);
});
