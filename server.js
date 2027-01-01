'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { BUSINESS_PROFILE, buildSystemPrompt, normalizeConversation, enforceReplyPolicy } = require('./agent-core');
const {
  authenticateBearer, createIdempotencyStore, fingerprintVoiceLead, formatVoiceLead,
  validateServiceArea, validateVoiceLead,
} = require('./voice-intake');

const ROOT = __dirname;
const MAX_BODY_BYTES = 32 * 1024;
const MAX_VOICE_BODY_BYTES = 256 * 1024;
const ALLOWED_SERVICES = new Set([
  'general-repairs', 'fixtures-installations', 'painting-drywall',
  'furniture-assembly', 'tv-mounting', 'carpentry', 'plumbing-maintenance',
  'computer-tech-help', 'office-moving', 'emergency-repair', 'airbnb-setup',
  'home-office', 'ai-receptionist', 'office-it-support', 'workstation-setup',
  'office-wifi', 'remote-it-support', 'other',
]);
const ALLOWED_FORM_TYPES = new Set(['hero_form', 'contact_form', 'modal_form', 'chat_form']);
const CONSENT_VERSION = '2026-08-20';
// Default to OpenRouter's free-model router: the chat only classifies the
// visitor's intent (replies are canned in agent-core), so a free model is
// enough and the widget can never die on an empty credit balance again
// (2026-12-15: the paid default returned 402 Insufficient credits and every
// chat message failed). Set OPENROUTER_MODEL to a paid slug to upgrade.
const CHAT_MODEL = process.env.OPENROUTER_MODEL || 'openrouter/free';
const CHAT_SYSTEM_PROMPT = buildSystemPrompt('web');
const SERVICE_AREA_ZIPS = new Set(BUSINESS_PROFILE.serviceAreaZips);

const STATIC_FILES = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/privacy.html', 'privacy.html'],
  ['/terms.html', 'terms.html'],
  ['/thank-you.html', 'thank-you.html'],
  ['/404.html', '404.html'],
  ['/computer-help.html', 'computer-help.html'],
  ['/office-moving.html', 'office-moving.html'],
  ['/office-it-support.html', 'office-it-support.html'],
  ['/workstation-setup.html', 'workstation-setup.html'],
  ['/office-wifi.html', 'office-wifi.html'],
  ['/remote-it-support.html', 'remote-it-support.html'],
  ['/emergency-tech-repair.html', 'emergency-tech-repair.html'],
  ['/airbnb-tech-setup.html', 'airbnb-tech-setup.html'],
  ['/home-office-setup.html', 'home-office-setup.html'],
  ['/ai-receptionist-setup.html', 'ai-receptionist-setup.html'],
  ['/wifi-mesh.html', 'wifi-mesh.html'],
  ['/ai-at-home.html', 'ai-at-home.html'],
  ['/smart-home.html', 'smart-home.html'],
  ['/furniture-assembly.html', 'furniture-assembly.html'],
  ['/styles.css', 'styles.css'],
  ['/script.js', 'script.js'],
  ['/robots.txt', 'robots.txt'],
  ['/sitemap.xml', 'sitemap.xml'],
  ['/llms.txt', 'llms.txt'],
  ['/services-feed.json', 'services-feed.json'],
  ['/tracking.config.js', 'tracking.config.js'],
  ['/tracking.loader.js', 'tracking.loader.js'],
  ['/chat-widget.css', 'chat-widget.css'],
  ['/chat-widget.js', 'chat-widget.js'],
  ['/thank-you.js', 'thank-you.js'],
]);
const IMAGE_TYPES = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'], ['.svg', 'image/svg+xml'],
]);
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function escapeHtml(value = '') {
  return String(value)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#039;');
}

function clean(value, max = 1000) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function normalizeSpamText(value) {
  const lookalikes = new Map([
    ['а', 'a'], ['е', 'e'], ['о', 'o'], ['р', 'p'], ['с', 'c'], ['х', 'x'],
    ['у', 'y'], ['і', 'i'], ['ј', 'j'], ['ѕ', 's'], ['ο', 'o'],
  ]);
  let text = clean(value, 2000).normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase();
  text = [...text].map(char => lookalikes.get(char) || char).join('');
  text = text
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, '')
    .replace(/hxxps?:\/\//g, 'https://')
    .replace(/[‐‑‒–—−_-]+/g, ' ')
    .replace(/\bs\s*[. ]\s*e\s*[. ]\s*o\b/g, 'seo')
    .replace(/\bweb\s+sites?\b/g, 'website')
    .replace(/\bwebsites\b/g, 'website')
    .replace(/\bdigital\s*marketing\b/g, 'digital marketing')
    .replace(/\blead\s*gen(?:eration)?\b/g, 'lead generation')
    .replace(/\bbooking\s*system\b/g, 'booking system')
    .replace(/\bonline\s*booking\b/g, 'online booking')
    .replace(/\s+/g, ' ')
    .trim();
  return text;
}

function assessSpam(input) {
  const raw = String(input?.message ?? '');
  if (raw.length <= 2000) return assessSpamWindow(input);
  // Long text: assess overlapping windows so a pitch cannot hide past
  // the classifier's 2000-char analysis cap inside a single field
  // (Terra, round 3). Reasons are unioned; any blocked window blocks.
  const reasons = new Set();
  let blocked = false;
  for (let start = 0; start < raw.length && start <= 200000; start += 1500) {
    const part = assessSpamWindow({ ...input, message: raw.slice(start, start + 2000) });
    part.reasons.forEach(r => reasons.add(r));
    if (part.blocked) blocked = true;
  }
  return { blocked, reasons: [...reasons] };
}

// The object of a modal send/provide decides who is talking
// (Terra, rounds 4–8): a pitch sends leads, customers, bookings,
// marketing, or its own sales collateral (a proposal, a bare report,
// examples of OUR work). A customer sends photos, access, the job
// address, a report OF THE DAMAGE, or the business's own proposal
// back. Word-presence and word-position rules both failed on
// customer senses of report/proposal/customer; the first content
// word after the verb, with three explicit customer exceptions,
// is the discriminator that holds.
function modalTailIsPitch(rawTail) {
  // Only the modal's OWN clause counts: an exception phrase in the
  // NEXT sentence ("...leads for contractors. Customer address is
  // required.") must not suppress this modal (Terra, round 10).
  // The clause is fully normalized — every run of punctuation
  // becomes one space — so "report, of the damage", "the customer,
  // address" and "leads/photos" tokenize exactly like their plain
  // forms for BOTH the exception phrases and the object scan
  // (Terra, round 12).
  const tail = (rawTail.split(/[.!?;]/)[0] ?? '').replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
  const words = tail
    .split(/\s+/)
    .filter((w) => w && !/^(?:you|us|a|an|the|our|your|my|more|some|free)$/.test(w));
  // Object roles (Terra, rounds 14–18). A STRONG seller good
  // (leads, marketing, sales, clients...) counts in exactly two
  // positions: as the clause's FIRST object, or as a coordinated
  // later object ("provide photos and qualified leads"). A strong
  // word buried in a customer object's own phrase ("photos of the
  // sales floor", "the water that leads into the basement") is
  // that object's modifier, not a second offer — and any strong
  // word directly after "of" belongs to such a phrase. WEAK
  // dual-use objects (report, proposal, examples) count only as
  // first object and yield to the customer exceptions.
  const strongRe = /^(?:leads?|customers?|clients?|bookings?|sales|marketing|seo)$/;
  const weakRe = /^(?:proposals?|portfolio|brochure|flyer|audit|examples?|report)$/;
  const customerRe = /^(?:photos?|pictures?|videos?|access|keys?|entry|entrance|parking|address|details|information)$/;
  const exceptionNounRe = /^(?:address|property|home|house|location)$/;
  let firstWeakIdx = -1;
  let firstObjectPos = -1;
  let firstObjectIsCustomer = false;
  let cursor = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i] ?? "";
    const at = tail.indexOf(w, cursor);
    if (at >= 0) cursor = at + w.length;
    const isCustomerWord = w === "customer" || w === "customers";
    const headsException = isCustomerWord && exceptionNounRe.test(words[i + 1] ?? "");
    if (headsException) continue;
    // Neighbours are read from the raw tail because the filtered
    // word stream drops possessives and articles.
    const beforeMatch = tail.slice(0, at).match(/([a-z]+)\s*$/);
    const before = beforeMatch?.[1] ?? "";
    const afterMatch = tail.slice(at + w.length).match(/^\s*([a-z]+)?(?:\s+([a-z]+))?/);
    const after1 = afterMatch?.[1] ?? "";
    // Role guards: a candidate in a non-seller role is not a
    // candidate at all.
    let candidate = strongRe.test(w) || isCustomerWord;
    if (candidate && (words[i - 1] ?? "") === "of") candidate = false;
    // Object position: the clause's first object, or a later
    // object coordinated with it ("and" / "plus" / "as well as").
    // The leads-verb guard applies only OUTSIDE object positions:
    // in object position "send leads to plumbers" is always the
    // good (trades are an open set too), while a verb-leads lives
    // in a subordinate phrase after the real object, where it is
    // ignored anyway (Terra, round 19).
    const coordinated = firstObjectPos >= 0 && /(?:\band\b|\bor\b|\bplus\b|as well as|along with|together with)/.test(tail.slice(firstObjectPos, at));
    const isObjectPosition = firstObjectPos < 0 || coordinated;
    // "the pipe that leads to the basement": a strong word right
    // after a relative pronoun is that clause's verb, never a
    // coordinated object (Terra, round 20).
    if (w === "leads" || w === "lead") {
      const relMatch = tail.slice(0, at).match(/(?:that|which|who)((?:\s+[a-z]+){0,4})\s*$/);
      // The guard fails only when a lexical send-verb inside the
      // filler makes this word its object ("that we can send
      // leads"); a bare modal keeps it a verb ("which can lead").
      if (relMatch && !/\b(?:send|provide|offer|give|supply|deliver)\b/.test(relMatch[1] ?? "")) candidate = false;
    }
    if (candidate && !isObjectPosition && (w === "leads" || w === "lead")) {
      // Verb-leads runs along a preposition to a concrete noun;
      // it is the seller good only when the destination is a
      // pitch audience or outcome (contractors, customers, sales,
      // growth...) — places are an open set (basement, pool,
      // shed...), audiences are the closed one (Terra, r15–r18).
      if (/^(?:into|from|through|down|up|in|on|toward|towards|to)$/.test(after1)) {
        const destWords = tail.slice(at + w.length).trim().split(/\s+/).slice(1);
        let decisive = "";
        let seen = 0;
        for (const dw of destWords) {
          if (/^(?:the|a|an|our|my|your|his|her|their|its|this|that)$/.test(dw)) continue;
          seen++;
          if (seen > 3) break;
          if (/^(?:contractors?|customers?|clients?|businesses|companies|owners?|prospects?|buyers?|homeowners?|residents?|tenants?|people|users?|members?|subscribers?|business|sales|growth|revenue|profits?|jobs?|calls?|bookings?|appointments?|conversions?|traffic|signups?|registrations?)$/.test(dw)) { decisive = "pitch"; break; }
        }
        if (decisive !== "pitch") candidate = false;
      }
    }
    if (candidate && (w === "clients" || w === "client") && /^(?:our|your|their|my)$/.test(before)) {
      candidate = false;
    }
    if (candidate) {
      const isStrongTier = strongRe.test(w);
      if (firstObjectPos < 0) {
        if (isStrongTier) return true;
        firstWeakIdx = at;
        firstObjectPos = at;
      } else if (isStrongTier && coordinated) {
        // A coordinated candidate counts only when its phrase
        // head is a seller good or the candidate is itself the
        // head: "photos of the kitchen and sales floor/warehouse/
        // suite" stays premises whatever the room is called —
        // place names are open, good heads are the closed set —
        // while "photos and marketing services" is a pitch
        // (Terra, rounds 19–20).
        // Phrase-head resolution (Terra, rounds 19–24): the LAST
        // noun before the phrase boundary is the head. A good head
        // (services, advice, expertise...) makes the pitch; any
        // other head — place or unknown ("conference hall") —
        // keeps it premises. One exception: a good phrase closed
        // by "and" before a new premises phrase still counts
        // ("marketing services and office space" sells both).
        const PLACE_HEAD_RE = /^(?:floors?|offices?|rooms?|showrooms?|departments?|dept|areas?|counters?|centers?|centres?|walls?|ceilings?|doors?|kitchens?|bathrooms?|basements?|attics?|garages?|yards?|pools?|decks?|patios?|porches?|entrances?|lobbies|hallways?|closets?|pantries|laundries|warehouses?|suites?|stores?|shops?|buildings?|houses?|homes?|units?|spaces?|studios?|facilities|facility|premises|halls?|ballrooms?|cafeterias?|gyms?|gymnasiums?|libraries|classrooms?|chapels?|auditoriums?|theaters?|theatres?|salons?|spas?|clinics?|hospitals?|schools?|churches|restaurants?|bakeries|breweries|wineries|barns?|sheds?|greenhouses?|boathouses?|clubhouses?|firehouses?)$/;
        const HEAD_GOOD_RE = /^(?:services|service|leads|customers|clients|bookings|campaigns|campaign|strategy|solutions|packages|package|materials|content|ads|advertising|design|development|management|consulting|training|growth|automation|software|systems|appointments|funnel|pipeline|operations|advice|audits|audit|analytics|branding|expertise)$/;
        const STANDALONE_GOOD_RE = /^(?:services|service|leads|customers|clients|bookings|campaigns|campaign|solutions|packages|package|materials|content|ads|advice|expertise|appointments|audits|audit|systems|software|strategy)$/;
        const ACTIVITY_GOOD_RE = /^(?:consulting|training|management|development|design|advertising|growth|automation|operations|analytics|branding)$/;
        let lastNounGood = false;
        let lastNounStandalone = false;
        let nounSeen = false;
        let andAfterGood = false;
        let closedBeforePlace = false;
        let audienceOrGoodAfterPlace = false;
        let isPitchPhrase = false;
        for (let k = i + 1; k <= words.length; k++) {
          const wk = words[k] ?? "";
          if (k === words.length || /^(?:for|to|with|in|of|on|at|that|which|who)$/.test(wk)) {
            if (closedBeforePlace) {
              // The audience sits past the boundary preposition
              // ("office space for contractors"): its first
              // noun-ish word counts whatever it is called —
              // audiences are an open class — UNLESS a relative
              // clause follows it, which makes the segment a
              // description of the premises instead ("for the
              // contractors who work here") (Terra, round 31).
              if (!audienceOrGoodAfterPlace && (wk === "for" || wk === "to")) {
                // Resolve the segment head as its LAST content
                // word before a relative pronoun or a new
                // boundary — adjectives are open, the head is
                // positional ("for the major renovation"). A
                // place or work/project head is a purpose. Any
                // other head is the audience: bare, or under a
                // relative clause that does not anchor it to the
                // premises — an anchor is a place-bound verb
                // right before here/there ("who work here"),
                // while "who need more work here" still names
                // the audience (Terra, rounds 31-33).
                let head = "";
                let headAt = -1;
                let fallbackHead = "";
                let fallbackAt = -1;
                let relClause = false;
                let locativeClause = false;
                let audiencePredicate = false;
                const segWords = [];
                for (let j = k + 1; j < words.length; j++) {
                  const wj = words[j] ?? "";
                  if (/^(?:who|that|which)$/.test(wj)) { relClause = true; continue; }
                  if (relClause) { segWords.push(wj); continue; }
                  if (/^(?:for|to|with|in|of|on|at)$/.test(wj)) break;
                  // Place and work heads first: "building" is a
                  // noun despite its -ing ending.
                  if (PLACE_HEAD_RE.test(wj) || /^(?:renovations?|remodel|remodeling|construction|projects?|work|jobs?|repairs?|installation|install|renovation|upgrades?|replacement|maintenance|inspection|estimates?|appointments?|visit|session|consultation|checkup|damage|fault|faults|issue|issues|problem|problems|leak|leaks|breakdown|failure|outage|emergency|pipe|pipes|crack|cracks|faucet|faucets|toilet|toilets|sink|sinks|drain|drains|heater|heaters|furnace|boiler|pump|pumps|valve|valves|roof|roofs|panel|panels|shower|showers|window|windows|gutter|gutters|tile|tiles)$/.test(wj)) { head = wj; headAt = j; continue; }
                  if (/^(?:the|a|an|your|our|my|their|its|this|these|those)$/.test(wj) || /ly$/.test(wj)) continue;
                  if (/(?:ed|ing)$/.test(wj)) { fallbackHead = wj; fallbackAt = j; continue; }
                  head = wj; headAt = j;
                }
                // Locative anchor: the clause's MAIN verb is
                // place-bound and takes here/there ("who work
                // here", "who are based here"). A place word
                // later in the clause is an object, not the
                // anchor ("who need more work here").
                {
                  let v = 0;
                  while (v < segWords.length && /^(?:are|is|was|were|be|been|do|does|did|have|has|had|very|also|just|really)$/.test(segWords[v])) v++;
                  const mainVerb = segWords[v] ?? "";
                  if (/^(?:work|works|working|based|located|operate|operates|operating|live|lives|living|sit|sits|headquartered|stationed)$/.test(mainVerb)) {
                    for (let j = v + 1; j < segWords.length; j++) {
                      const sw = segWords[j] ?? "";
                      // A second, non-place predicate anywhere
                      // in the clause makes it an audience
                      // description after all ("work here or
                      // need more work") — the anchor only holds
                      // for a purely place-bound clause.
                      if (/^(?:need|needs|needed|want|wants|wanted|seek|seeks|seeking|require|requires|required|hope|hopes|hoped|plan|plans|planned|rent|rents|renting|lease|leases|buy|buys|hire|hires)$/.test(sw)) { audiencePredicate = true; break; }
                      if (/^(?:but|and|or|yet|nor|so)$/.test(sw)) {
                        // A conjunction starts an audience
                        // predicate only when a VERB follows: a
                        // coordinated noun phrase ("and the
                        // warehouse") keeps the clause local, and
                        // an auxiliary of a place-bound verb
                        // ("and are based there") does too.
                        let nx = "";
                        let nx2 = "";
                        for (let q = j + 1; q < segWords.length; q++) { const t = segWords[q] ?? ""; if (/^(?:the|a|an|very|also|just|really)$/.test(t)) continue; if (!nx) { nx = t; continue; } nx2 = t; break; }
                        if (/^(?:work|works|working|based|located|operate|operates|operating|live|lives|living|sit|sits|headquartered|stationed)$/.test(nx)) continue;
                        if (/^(?:are|is|was|were|be|been)$/.test(nx) && /^(?:based|located|headquartered|stationed|working|operating|living|sitting)$/.test(nx2)) continue;
                        // A coordinated noun phrase keeps the
                        // clause local: adjectives and adverbs
                        // before a place noun are a phrase, not
                        // a predicate ("and newly renovated
                        // offices", "and modern offices") —
                        // unless the clause's own predicate is
                        // progressive, where a shared auxiliary
                        // makes a following -ing form a second
                        // predicate ("are working here and
                        // selling offices").
                        {
                          const toks = [];
                          for (let q = j + 1; q < segWords.length && toks.length < 10; q++) { const t = segWords[q] ?? ""; if (/^(?:the|a|an)$/.test(t)) continue; toks.push(t); }
                          let progressive = false;
                          for (let q = 0; q + 1 < j; q++) { if (/^(?:are|is|was|were|be|been|am)$/.test(segWords[q] ?? "") && /ing$/.test(segWords[q + 1] ?? "")) progressive = true; }
                          // The predicate candidate is the first
                          // non-adverb token ("and actively
                          // selling offices"); known place
                          // adjectives are not predicates even in
                          // a progressive clause ("and adjoining
                          // offices").
                          let vc = "";
                          for (const t of toks) { if (/ly$/.test(t ?? "") || /^(?:very|so|too|quite|rather|pretty|really|just|also|extremely|highly|further|furthermore|moreover|additionally)$/.test(t ?? "")) continue; vc = t ?? ""; break; }
                          // In a progressive clause a coordinated
                          // -ing form is a second predicate when
                          // it is an action verb or takes a
                          // non-place object; a stative -ing form
                          // directly before a place noun is its
                          // adjective, an open class ("outlying /
                          // connecting / surviving offices").
                          if (progressive && /ing$/.test(vc)) {
                            const vcAt = toks.indexOf(vc);
                            const placeFollows = toks.slice(vcAt + 1, vcAt + 3).some((t) => PLACE_HEAD_RE.test(t ?? ""));
                            const actionVerb = /^(?:sell|offer|open|rent|buy|leas|generat|market|promot|launch|build|develop|operat|manag|provid|deliver|supply|recruit|hir)/.test(vc);
                            // Verb-use signals override the
                            // adjective reading: an adverb before
                            // the form ("actively expanding
                            // offices") or a possessive object
                            // after it ("expanding their offices").
                            // An article before the adverb
                            // anchors a noun phrase instead
                            // ("the rapidly expanding offices").
                            // Articles never reach segWords (the
                            // tokenizer drops them), so article
                            // signals are read on the normalized
                            // tail text itself: an article (plus
                            // an optional adverb) right before the
                            // form anchors a noun phrase.
                            // Both checks are scoped to the
                            // window between THIS conjunction and
                            // the form: the tail-wide search let
                            // another group's article speak for
                            // this one (Terra, round 50).
                            let conjN = 0;
                            for (let q = 0; q <= j; q++) { if (/^(?:but|and|or|yet|nor|so)$/.test(segWords[q] ?? "")) conjN++; }
                            let clauseText = tail.slice(Math.max(0, tail.indexOf(head)));
                            let winStart = 0;
                            { let seen = 0; const re = / (?:but|and|or|yet|nor|so) /g; let mm; while ((mm = re.exec(clauseText)) !== null) { seen++; if (seen === conjN) { winStart = mm.index + mm[0].length; break; } } }
                            const winText = clauseText.slice(winStart);
                            const vcIdx = winText.search(new RegExp("\\b" + vc + "\\b"));
                            const beforeVc = vcIdx >= 0 ? winText.slice(0, vcIdx).trimEnd() : "";
                            const articleAnchored = /\b(?:the|a|an|our|your|his|her|its|their|my)(?: \w+){0,5}$/.test(beforeVc);
                            const adverbBefore = !articleAnchored && vcAt > 0;
                            // Object markers are read on the RAW
                            // segment (toks drops articles): a
                            // possessive, article or quantifier
                            // right after the form introduces its
                            // object ("expanding their offices",
                            // "expanding the offices", "expanding
                            // several offices").
                            let vcRaw = -1;
                            for (let q = j + 1; q < segWords.length; q++) { if ((segWords[q] ?? "") === vc) { vcRaw = q; break; } }
                            const afterVc = vcRaw >= 0 ? (segWords[vcRaw + 1] ?? "") : "";
                            const possessiveAfter = /^(?:their|our|your|his|her|its)$/.test(afterVc);
                            const afterVcText = vcIdx >= 0 ? (winText.slice(vcIdx + vc.length).trimStart().split(/\s+/)[0] ?? "") : "";
                            const strongMarkerAfter = /^(?:several|any|many|few|all|both|each|two|three|four|five)$/.test(afterVc) || /^(?:the|a|an|these|those|this|that|some|multiple|several|any|many|few|all|both|each|numerous|additional|extra|further|countless|more|our|your|his|her|its|their|my|two|three|four|five|one|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)$/.test(afterVcText) || /^\d+$/.test(afterVcText);
                            // Adjective-class markers (new, other,
                            // larger) count only when the phrase
                            // is not already anchored as a noun
                            // phrase by a determiner before the
                            // modifiers ("our rapidly expanding
                            // new offices").
                            const secondAfterVc = (winText.slice(vcIdx + vc.length).trimStart().split(/\s+/)[1] ?? "");
                            const weakMarkerAfter = /^(?:new|old|other|another|larger|bigger|smaller|greater|newer|fresh|modern|spacious|existing|current|present|large|small|huge|vast)$/.test(afterVcText) || /ed$/.test(afterVcText) || PLACE_HEAD_RE.test(secondAfterVc);
                            const objectMarkerAfter = !articleAnchored && (strongMarkerAfter || weakMarkerAfter);
                            if (!articleAnchored && (actionVerb || !placeFollows || adverbBefore || possessiveAfter || objectMarkerAfter)) { audiencePredicate = true; break; }
                          }
                          let phrase = false;
                          for (let q = 0; q < toks.length; q++) { const t = toks[q] ?? ""; if (PLACE_HEAD_RE.test(t)) { phrase = true; break; } if (/^(?:need|needs|want|wants|seek|seeks|rent|rents|lease|buy|buys|hire|hires|require|requires|hope|hopes|plan|plans|own|owns|run|runs|open|opens|sell|sells|offer|offers|generate|generates)$/.test(t)) break; }
                          if (phrase) continue;
                        }
                        if (/^(?:are|is|was|were|be|been|will|would|can|could|shall|should|may|might|do|does|did|have|has|had)$/.test(nx) || /(?:ing|ed)$/.test(nx) || /^(?:need|needs|want|wants|seek|seeks|rent|rents|lease|buy|buys|hire|hires|require|requires|hope|hopes|plan|plans|own|owns|run|runs|open|opens)$/.test(nx) || (!PLACE_HEAD_RE.test(nx) && !/^(?:sales|marketing|seo|services?|offices?|space|spaces|team|staff|support|customers?|clients?|contractors?|business|businesses|companies|company|people|owners?|residents?|tenants?|workers?|leads|jobs?|work|revenue|operations|facilities|premises|headquarters)$/.test(nx) && !/(?:tion|sion|ness|ment|ity)$/.test(nx))) { audiencePredicate = true; break; }
                        continue;
                      }
                      if (/(?:ing|ed)$/.test(sw) && !PLACE_HEAD_RE.test(sw)) {
                        // A participle directly before a place noun
                        // is its adjective ("the renovated building
                        // here"), not a new predicate; a place
                        // participle is the local predicate itself
                        // ("and are based there").
                        if (/^(?:based|located|headquartered|stationed)$/.test(sw)) continue;
                        {
                          // Participle adjectives inside a place
                          // phrase ("in the existing building"):
                          // a place noun follows within the
                          // phrase. -ing forms count only after
                          // the phrase's preposition.
                          // A participle directly modifying a
                          // following place noun is an adjective
                          // ("adjoining offices", "the existing
                          // building") — unless an auxiliary
                          // before it makes it a progressive
                          // predicate ("are opening offices").
                          let prevContent = "";
                          for (let q = j - 1; q > v; q--) { const t = segWords[q] ?? ""; if (!/^(?:the|a|an|very|also|just|really)$/.test(t)) { prevContent = t; break; } }
                          const progressive = /^(?:are|is|was|were|be|been|am)$/.test(prevContent);
                          if (/ed$/.test(sw) || !progressive) {
                            let adj = false;
                            for (let q = j + 1; q < Math.min(j + 4, segWords.length); q++) { const qw = segWords[q] ?? ""; if (PLACE_HEAD_RE.test(qw)) { adj = true; break; } if (/^(?:but|and|or|yet|nor|so|here|there)$/.test(qw)) break; }
                            if (adj) continue;
                          }
                        }
                        audiencePredicate = true; break;
                      }
                      if (/^(?:here|there)$/.test(sw)) locativeClause = true;
                      // A place phrase anchors the same way
                      // ("who work in the renovated building"):
                      // scan past articles, adverbs and
                      // participles to the phrase's noun.
                      if (/^(?:in|at|on)$/.test(sw)) {
                        for (let q = j + 1; q < Math.min(j + 7, segWords.length); q++) {
                          const qw = segWords[q] ?? "";
                          if (PLACE_HEAD_RE.test(qw)) { locativeClause = true; break; }
                          // Step over everything that is not a
                          // content noun: articles, adverbs,
                          // participles and plain adjectives are
                          // open classes ("the newly renovated
                          // historic building").
                          if (/^(?:contractors?|clients?|customers?|businesses|companies|people|owners?|residents?|tenants?|workers?|staff|teams?|leads|jobs?|work)$/.test(qw)) break;
                          continue;
                        }
                      }
                    }
                  }
                }
                if (audiencePredicate) locativeClause = false;
                if (fallbackAt > headAt) head = fallbackHead;
                if (head && !PLACE_HEAD_RE.test(head) && !/ing$/.test(head) && !/^(?:renovations?|remodel|remodeling|construction|projects?|work|jobs?|repairs?|installation|install|renovation|upgrades?|replacement|maintenance|inspection|estimates?|appointments?|visit|session|consultation|checkup|damage|fault|faults|issue|issues|problem|problems|leak|leaks|breakdown|failure|outage|emergency|pipe|pipes|crack|cracks|faucet|faucets|toilet|toilets|sink|sinks|drain|drains|heater|heaters|furnace|boiler|pump|pumps|valve|valves|roof|roofs|panel|panels|shower|showers|window|windows|gutter|gutters|tile|tiles)$/.test(head)) {
                  if (!relClause || !locativeClause) audienceOrGoodAfterPlace = true;
                }
              }
              isPitchPhrase = audienceOrGoodAfterPlace || lastNounGood;
            } else {
              isPitchPhrase = andAfterGood || lastNounGood || !nounSeen;
            }
            break;
          }
          // Coordination: and/plus, comitative pairs
          // (together/along with) and "as well as". The phrase
          // closes here only when its last noun is a STANDALONE
          // good — a complete offer that stands on its own
          // (services, advice, solutions...): "marketing
          // services and sales office" sells the services
          // whatever follows. Activity and modifier goods
          // (training, consulting, support, sales...) do not
          // close: they may all modify one coming place head —
          // "consulting and training room" (Terra, r24-r29).
          let connLen = 0;
          if (/^(?:and|or|plus)$/.test(wk)) connLen = 1;
          else if (wk === "as" && (words[k + 1] ?? "") === "well" && (words[k + 2] ?? "") === "as") connLen = 3;
          else if ((wk === "together" || wk === "along") && (words[k + 1] ?? "") === "with") connLen = 2;
          if (connLen > 0) {
            if (lastNounStandalone) andAfterGood = true;
            k += connLen - 1;
            continue;
          }
          if (closedBeforePlace && (STANDALONE_GOOD_RE.test(wk) || ACTIVITY_GOOD_RE.test(wk) || /^(?:support|sales|marketing|seo|team|experts|specialists|professionals|agency|contractors?|business|businesses|companies|owners?|prospects?|firms?)$/.test(wk))) audienceOrGoodAfterPlace = true;
          if (PLACE_HEAD_RE.test(wk)) {
            // A closed standalone phrase before a place head is
            // not decided yet: with an audience or another good
            // after the place it stays a pitch ("marketing
            // services and sales office space for contractors");
            // bare, it reads as premises ("...and sales office.")
            // (Terra, rounds 29-30).
            if (closedBeforePlace) continue;
            if (andAfterGood) {
              closedBeforePlace = true;
              lastNounGood = false;
              lastNounStandalone = false;
              nounSeen = true;
              continue;
            }
            isPitchPhrase = false;
            break;
          }
          if (STANDALONE_GOOD_RE.test(wk)) {
            lastNounGood = true;
            lastNounStandalone = true;
            nounSeen = true;
            continue;
          }
          if (ACTIVITY_GOOD_RE.test(wk)) {
            lastNounGood = true;
            lastNounStandalone = false;
            nounSeen = true;
            continue;
          }
          if (/^(?:support|sales|marketing|seo|team|experts|specialists|professionals|agency)$/.test(wk)) {
            lastNounGood = true;
            lastNounStandalone = false;
            nounSeen = true;
            continue;
          }
          // Verb forms (tailored, designed, located...) never
          // become the phrase head (Terra, round 25).
          if (/(?:ed|ing)$/.test(wk)) continue;
          if (/ly$/.test(wk) || /^(?:very|also|just|really|now|then|here|there|all|more|much|many|such|other|another|same|new|local|professional|high|top|best|great|full|complete|custom|digital|online|social|strategic|creative|integrated|dedicated|experienced|certified|licensed|insured|trusted|reliable|affordable|exclusive|premium|qualified|selected|carefully|will|would|can|could|should|may|might|is|are|was|were|be|been|has|have|had|do|does|did)$/.test(wk)) continue;
          // Any other word is a noun-ish head candidate: it
          // becomes the current head until a later noun replaces
          // it ("support conference room" — room decides).
          lastNounGood = false;
          lastNounStandalone = false;
          nounSeen = true;
        }
        if (isPitchPhrase) return true;
      }
      continue;
    }
    if (firstObjectPos < 0) {
      if (weakRe.test(w)) {
        firstWeakIdx = at;
        firstObjectPos = at;
      } else if (customerRe.test(w)) {
        firstObjectIsCustomer = true;
        firstObjectPos = at;
      }
    }
  }
  if (firstWeakIdx < 0 || firstObjectIsCustomer) return false;
  // A customer exception rescues the modal only when the exception
  // phrase starts at or before the pitch object ("report of the
  // water damage", "your proposal back", "customer address"); an
  // exception trailing a real pitch object ("leads ..., with
  // customer address") does not suppress it (Terra, rounds 11–14).
  const exc = tail.match(/\byour proposal back\b|\bcustomer (?:address|property|home|house|location)\b|\breport of the (?:[a-z]+ ){0,2}?(?:damage|problem|issue|work|leak)\b|\bexamples? of (?:the|my)\b/);
  if (exc && exc.index !== undefined && exc.index <= firstWeakIdx) return false;
  return true;
}

function assessSpamWindow(input) {
  const message = normalizeSpamText(input?.message);
  const compact = message.replace(/[^a-z0-9]+/g, '');
  const digits = clean(input?.phone, 30).replace(/\D/g, '');
  const reasons = [];

  const physicalObject = /\b(?:door|gate|fence|shel(?:f|ves|ving)|cabinet|wall|ceiling|drywall|furniture|desk|table|chair|bed|fan|garbage disposal|disposal|tv|monitor|tablet|display|kiosk|bracket|faucet|sink|toilet|trim|baseboard|window|curtain|rod|sign|fixture|light|lock|hinge|closer|outlet cover|room|office|studio|garage|home|apartment|damage|washing machine|dryer|dishwasher|refrigerator|fridge|oven|stove|water heater|air conditioner|furnace|pipes?|drain|leak|deep cleaning|house cleaning|home cleaning|lawn|gutters|yard)\b/;
  const strongPhysicalObject = /\b(?:door|gate|fence|shel(?:f|ves|ving)|cabinet|wall|ceiling|drywall|furniture|desk|table|chair|bed|fan|garbage disposal|disposal|tv|monitor|tablet|display|kiosk|bracket|faucet|sink|toilet|trim|baseboard|window|curtain|rod|sign|fixture|light|lock|hinge|closer|outlet cover|damage|washing machine|dryer|dishwasher|refrigerator|fridge|oven|stove|water heater|air conditioner|furnace|pipes?|drain|leak|deep cleaning|house cleaning|home cleaning|lawn|gutters|yard)\b/;
  const physicalAction = /\b(?:repair(?:s|ed|ing)?|fix(?:es|ed|ing)?|install(?:ation|ations|ed|ing)?|mount(?:ed|ing)?|assembl(?:y|ies|e|ed|ing)|paint(?:ed|ing)?|patch(?:ed|ing)?|anchor(?:ed|ing)?|replac(?:ement|ements|e|ed|ing)|hang|hung|adjust(?:ed|ing)?|remount(?:ed|ing)?|build|built|add|adding|set up|clean(?:s|ed|ing)?|leak(?:s|ed|ing)|mow(?:s|ed|ing)?)\b/;
  const digitalOnlyInstallation = /\b(?:build|create|design|redesign|improve|optimize)\s+(?:your\s+)?websites?\b|\b(?:install|add)\b.{0,40}\b(?:software|booking system|online booking)\b/.test(message)
    && !strongPhysicalObject.test(message);
  const repairIntent = physicalObject.test(message) && physicalAction.test(message) && !digitalOnlyInstallation;

  const marketingTopic = /\b(?:booking (?:system|platform|software)|online booking|online scheduler|scheduling (?:system|software)|appointment (?:scheduling|automation)|seo|search engine optimization|web design|website (?:audit|redesign)|digital marketing|marketing|social media marketing|social ads|advertising|marketing campaigns?|marketing packages?|lead generation|lead packages?|leads|local search|search visibility|google ranks?|google rankings?|rank higher|higher rankings?|backlinks?|found on google|google business profile|page one (?:of google|rankings?)|online presence|customer acquisition|customer base|more (?:customers|leads|bookings)|qualified leads|book more jobs|sales (?:to|for|and|support|growth|training|enablement|consulting|strategy|automation|operations))\b/;
  const websiteService = /\b(?:build|create|design|redesign|improve|optimize)\s+(?:your\s+)?websites?\b|\bwebsite (?:design|redesign|services?)\b/;
  const directRankingPitch = /\b(?:rank your\b.{0,50}\bon google|get page one rankings?)\b/;
  // Seller voice: a direct seller verb ("we offer", "I help"), or a
  // modal ("we can / could / would like to / want to") followed by a
  // seller ACTION — a bare modal is not a pitch: a customer says "we
  // can discuss the booking" too (Terra, round 3).
  const sellerVoice = /\b(?:i|we|our agency|our company|our team|a specialist|our specialists?)\s+(?:(?:offer|provide|sell|build|create|design|redesign|improve|optimize|generate|guarantee|specializes?|help|noticed|handle|add)\b|(?:can|could|would like to|want to)\s+(?:\w+ly\s+)?(?:add|build|create|design|redesign|improve|optimize|generate|guarantee|specialize|help|offer|provide|sell|handle|send|get|rank|boost|manage|grow)\b)/;
  const sellerDirect = /\b(?:i|we|our agency|our company|our team|a specialist|our specialists?)\s+(?:offer|provide|sell|build|create|design|redesign|improve|optimize|generate|guarantee|specializes?|help|noticed|handle|add)\b/;
  // "We can provide access / keys / entry to the property" is a
  // customer arranging the visit, not a seller offering a service: a
  // modal whose only seller verb is "provide" with a visit-logistics
  // object does not count as seller voice (Terra, round 4).
  // "We can provide access to the property" / "We can send photos of
  // the lawn" is a customer arranging the visit, not a seller: a modal
  // whose only seller verb is send/provide counts as seller voice
  // only when its object is a pitch object (modalTailIsPitch).
  // EVERY modal match is evaluated (Terra, round 9): a customer modal
  // early in the text ("we can send photos") must not suppress a real
  // pitch modal later ("we can provide marketing services"). A modal
  // counts as seller voice when its verb is a seller action, or when
  // it is send/provide with a pitch object (modalTailIsPitch).
  const sellerModalRe = /\b(?:i|we|our agency|our company|our team|a specialist|our specialists?)\s+(?:can|could|would like to|want to)\s+(?:\w+ly\s+)?(add|build|create|design|redesign|improve|optimize|generate|guarantee|specialize|help|offer|provide|sell|handle|send|get|rank|boost|manage|grow)\b/g;
  let anySellerModal = false;
  for (const m of message.matchAll(sellerModalRe)) {
    const verb = m[1];
    if (verb === 'send' || verb === 'provide') {
      const tail = message.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 240);
      if (modalTailIsPitch(tail)) {
        anySellerModal = true;
        break;
      }
    } else {
      anySellerModal = true;
      break;
    }
  }
  const directSellerOffer = /\b(?:i|we|our agency|our company|our team)\s+(?:sell|provide|offer)\b/;
  const salesCta = /\b(?:would you be interested|are you interested|interested\??|can i send|may i send|contact us|learn more|email me(?: for (?:details|pricing))?|reply(?: for| if)?|send (?:you )?(?:a )?(?:proposal|pricing|examples|details)|book a quick call|quick call|free (?:website )?(?:audit|report)|complimentary (?:audit|analysis)|proposal|pricing|pay per lead|guarantee|let us|get more customers|more customers|grow(?:ing)? your (?:business|customer base)|miss out on|lost jobs|loses jobs|costs you customers|competitors rank|convert more visitors|discuss more customers)\b/;
  const b2bTarget = /\b(?:for (?:your|the) (?:business|company|website|site|handyman|contractor)|for contractors|for handymen|service businesses|home service companies)\b/;
  const salesUrl = /(?:https?:\/\/|www\.|\b(?:calendly|growth)\.[a-z]{2,})/;
  const referenceUrl = strongPhysicalObject.test(message)
    && /\b(?:photos?|pictures?|reference|purchased|bought|product|damage)\b.{0,120}(?:https?:\/\/|www\.)/.test(message);
  const promotionalUrl = salesUrl.test(message) && !referenceUrl;
  const spacedBookingPitch = compact.includes('nothavingonlinebooking') && /(?:lostjobs|losesjobs|missout|customers)/.test(compact);
  const businessNeedsMarketing = /\byour business (?:needs|could use) (?:a )?(?:better )?(?:website|web design|marketing|seo)\b/.test(message);
  const compactMarketing = /(?:bookingsystem|onlinebooking|onlinescheduler|appointmentscheduling|appointmentautomation|seo|searchengineoptimization|webdesign|websiteredesign|digitalmarketing|socialmediamarketing|socialads|advertising|marketingcampaign|marketingpackage|leadgeneration|leadpackage|localsearch|searchvisibility|googleranking|googlebusinessprofile|pageoneofgoogle|onlinepresence|customeracquisition|morecustomers|moreleads|qualifiedleads|salesto|salesfor|salesand|salessupport|salesgrowth|salestraining|salesenablement|salesconsulting|salesstrategy)/;
  const compactSeller = /(?:ican|wecan|icould|wecould|iwouldliketo|wewouldliketo|ouragency|ourcompany)(?:add|build|create|design|redesign|improve|optimize|generate|offer|help|handle|specialize)/;
  const compactSalesCta = /(?:wouldyoubeinterested|areyouinterested|canisend|mayisend|replyfor|sendproposal|sendpricing|sendexamples|senddetails|quickcall|freeaudit|freewebsiteaudit|freereport|complimentaryanalysis|payperlead|growyourbusiness|missouton|lostjobs|losesjobs|costsyoucustomers|convertmorevisitors)/;
  const topicDetected = marketingTopic.test(message) || compactMarketing.test(compact)
    || websiteService.test(message) || directRankingPitch.test(message);
  const sellerDetected = sellerDirect.test(message) || anySellerModal || compactSeller.test(compact);
  const ctaDetected = salesCta.test(message) || compactSalesCta.test(compact);
  // Offer-side CTAs: phrases where the SENDER offers something to the
  // business (a proposal, a free audit, a call, more customers). The
  // buyer-side "send pricing / send details" is deliberately NOT here:
  // a customer asking for a quote uses the same words, and that request
  // alone must never act as the seller signal (Terra rounds 1–2).
  const offerCta = /\b(?:contact us|learn more|email me(?: for (?:details|pricing))?|reply(?: for| if)|send (?:you )?(?:a )?proposal|book a quick call|quick call|free (?:website )?(?:audit|report)|complimentary (?:audit|analysis)|pay per lead|guarantee|let us\b(?!\s+know)|get more customers|more customers|grow(?:ing)? your (?:business|customer base)|miss out on|lost jobs|loses jobs|costs you customers|competitors rank|convert more visitors|discuss more customers)\b/;
  const compactOfferCta = /(?:replyfor|sendproposal|examplesofour|quickcall|freeaudit|freewebsiteaudit|freereport|complimentaryanalysis|payperlead|growyourbusiness|missouton|lostjobs|losesjobs|costsyoucustomers|convertmorevisitors|getmorecustomers|morecustomers)/;
  // "Send examples of OUR work" is a pitch; "send examples of the
  // landscaping I want" is a customer showing the desired result —
  // examples count only when they are the sender's own (Terra, r5).
  const sendOffer = /\bsend\s+(?:you\s+)?(?:a\s+)?(?:proposal|examples?\s+of\s+our|our\s+examples?)\b/.test(message);
  // "Can I send..." is an offer only when what is sent is a pitch
  // object (proposal, report, examples, marketing material) — a
  // customer sending photos or videos of the job is not pitching
  // (Terra, round 4).
  const canSendMatch = message.match(/\b(?:can i send|may i send)\b/);
  let canSendOffer = false;
  if (canSendMatch && canSendMatch.index !== undefined) {
    const after = message
      .slice(canSendMatch.index, canSendMatch.index + 60)
      .replace(/\breport[\s,]+of[\s,]+the[\s,]+(?:[a-z]+[\s,]+){0,2}?(?:damage|problem|issue|work|leak)\b/g, '');
    canSendOffer = (/\b(?:proposal|report|audit|portfolio|brochure|flyer|marketing|seo|lead)/.test(after)
        || /\bexamples?\s+of\s+our\b/.test(after) || /\bour\s+examples?\b/.test(after))
      && !/\b(?:photos?|pictures?|videos?|access|keys?|address|information|details of)/.test(after);
  }
  const compactCanSendIdx = compact.search(/(?:canisend|mayisend)/);
  let compactCanSendOffer = false;
  if (compactCanSendIdx >= 0) {
    const tail = compact
      .slice(compactCanSendIdx, compactCanSendIdx + 60)
      .replace(/reportofthe(?:[a-z]+)?(?:damage|problem|issue|work|leak)/g, '');
    compactCanSendOffer = (/(?:proposal|report|audit|portfolio|brochure|flyer|marketing|seo|lead|examplesofour|ourexamples)/.test(tail))
      && !/(?:photos|pictures|videos|access|keys|address|information)/.test(tail);
  }
  const offerDetected = offerCta.test(message) || compactOfferCta.test(compact) || canSendOffer || compactCanSendOffer || sendOffer;
  // Interest phrases ("are you interested") are seller signals ONLY
  // when the thing offered is not a service need: a customer asks "are
  // you interested in cleaning my gutters?" too. So an interest phrase
  // counts when a marketing topic is present AND no physical object or
  // action follows it within the next 60 chars (Terra, round 3).
  const interestMatch = message.match(/\b(?:would you be interested|are you interested|interested\??)\b/);
  let interestDetected = false;
  if (interestMatch && interestMatch.index !== undefined) {
    const after = message.slice(
      interestMatch.index + interestMatch[0].length,
      interestMatch.index + interestMatch[0].length + 60,
    );
    interestDetected = !(physicalObject.test(after) || physicalAction.test(after));
  }
  // Compact-space interest gets the same service-need guard,
  // approximated with compact service vocabulary in the tail.
  const compactInterestIdx = compact.search(/(?:wouldyoubeinterested|areyouinterested)/);
  let compactInterestDetected = false;
  if (compactInterestIdx >= 0 && topicDetected) {
    const tail = compact.slice(compactInterestIdx, compactInterestIdx + 60);
    compactInterestDetected = !/(?:clean|repair|fix|install|mount|paint|leak|drain|pipe|sink|toilet|door|wall|fence|gate|shelf|cabinet|furniture|gutter|lawn|yard|roof|floor|tile|drywall|washer|dryer|fridge|oven|plumb|electric|mow|tree|pool|garage|ceiling|window|curtain|lock|fan|light)/.test(tail);
  }
  const standaloneSalesClause = message.split(/[.!?;\n]+/).some(clause => {
    const clauseCompact = clause.replace(/[^a-z0-9]+/g, '');
    const clauseTopic = marketingTopic.test(clause) || compactMarketing.test(clauseCompact);
    const clauseSeller = sellerVoice.test(clause) || compactSeller.test(clauseCompact);
    const clauseRepair = strongPhysicalObject.test(clause) && physicalAction.test(clause);
    return clauseTopic && clauseSeller && !clauseRepair;
  });
  const shortPitch = message.split(/\s+/).length <= 12
    && /\b(?:seo services|booking software|website redesign|lead generation|marketing partnership)\b/.test(message)
    && /\b(?:contractors?|handymen|business|company|interested|reply|pricing|call)\b/.test(message);
  const promotionalArtifact = /\b(?:complimentary\b.{0,40}\b(?:analysis|audit)|see our (?:lead|marketing) packages?|customer acquisition services?|lead packages?|pay per lead)\b/.test(message);
  // Directory / catalogue listing pitches (observed live 2026-12-18: a
  // "travel catalogue" offering to "add your business" through the lead
  // form). The explicit phrases are unambiguous — a customer never asks to
  // add/list the business itself — so they score on their own; the softer
  // catalogue mentions need a seller voice or a sales CTA alongside.
  // A negated listing phrase is a customer talking ABOUT directories,
  // not a pitch ("please do not add your business to any directory — I
  // need my faucet fixed"), so an explicit phrase immediately preceded
  // by a negation does not decide on its own (Terra finding, 2026-12-20,
  // first caught on the Beckloop booking port of this classifier).
  // EVERY occurrence is checked: a negated first mention must not
  // shield a real pitch later in the same text (Terra, round 2).
  let listingPitchExplicit = false;
  for (const m of message.matchAll(/\b(?:add|list) your (?:business|company)\b|\bclaim your (?:free )?(?:business )?listing\b|\bfree (?:business )?listing\b/g)) {
    const before = message.slice(Math.max(0, (m.index ?? 0) - 30), m.index ?? 0);
    if (!/\b(?:do not|don't|never|not)\s+(?:\w+\s+){0,2}$/.test(before)) {
      listingPitchExplicit = true;
      break;
    }
  }
  const listingPitchSoft = /\bwe run\b.{0,80}\b(?:catalogue|catalog|directory|guide|portal)\b/.test(message)
    || /\bour\s+(?:travel\s+)?(?:catalogue|catalog|directory|guide|portal)\b/.test(message)
    || /\bno commission\b/.test(message);
  let score = 0;
  if (topicDetected) score += 2;
  if (sellerDetected && !repairIntent) score += 3;
  if (ctaDetected) score += 3;
  if (b2bTarget.test(message)) score += 1;
  if (promotionalUrl && topicDetected) score += 3;
  if (promotionalArtifact && topicDetected) score += 3;
  if (spacedBookingPitch || businessNeedsMarketing || shortPitch || directRankingPitch.test(message)
      || (listingPitchSoft && (sellerDetected || ctaDetected))
      || (standaloneSalesClause && (ctaDetected || directSellerOffer.test(message)))) score += 6;
  if (repairIntent) score -= 3;
  // Explicit listing phrases decide on their own: a customer never asks to
  // add/list the business itself, and the pitch can borrow repair
  // vocabulary ("add ... home services directory") that would otherwise
  // earn the repair-intent discount and stay under the threshold.
  // A bare topic+CTA accumulation is NOT enough on its own: a customer
  // who "found you on Google" and asks to "send pricing" for a service
  // the dictionaries do not cover (lawn mowing, pest control, HVAC,
  // moving...) reaches the same score as a pitch. Blocking requires a
  // seller-side signal — a seller voice, a promotional URL or artifact
  // with a topic, a short-pitch shape — or one of the standalone pitch
  // patterns (Terra, round 2, 2026-12-20).
  const strongSignal = sellerDetected
    || offerDetected
    || (interestDetected && topicDetected)
    || compactInterestDetected
    || (promotionalUrl && topicDetected)
    || (promotionalArtifact && topicDetected)
    || shortPitch;
  const commercialSolicitation = listingPitchExplicit
    || spacedBookingPitch || businessNeedsMarketing || directRankingPitch.test(message)
    || (score >= 5 && strongSignal);

  if (commercialSolicitation) reasons.push('commercial-solicitation');
  // NANP fictional-use range: any area code + 555 exchange + 0100–0199
  // (e.g. (201) 555-0123), plus the legacy bare-555 form. Flag only — a
  // genuine repair text with a mistyped/fake number still goes to a human.
  const tenDigits = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  const fictionalPhone = /^(?:1)?555/.test(digits)
    || (tenDigits.length === 10 && tenDigits.slice(3, 6) === '555'
      && Number(tenDigits.slice(6)) >= 100 && Number(tenDigits.slice(6)) <= 199);
  if (fictionalPhone) reasons.push('fictional-phone');
  if (promotionalUrl && commercialSolicitation) reasons.push('promotional-link');

  return { blocked: commercialSolicitation, reasons };
}

const LEAD_STRING_FIELDS = ['name', 'phone', 'email', 'zip', 'service', 'message', 'form_type', 'consent_version', 'fax_number', 'website'];
const LEAD_FIELDS = new Set([...LEAD_STRING_FIELDS, 'contact_consent', 'urgent']);

function hasValidLeadFieldTypes(input) {
  return Boolean(input && typeof input === 'object' && !Array.isArray(input)
    && Object.keys(input).every(field => LEAD_FIELDS.has(field))
    && LEAD_STRING_FIELDS.every(field => input[field] == null || typeof input[field] === 'string')
    && (input.contact_consent == null || typeof input.contact_consent === 'boolean' || input.contact_consent === 'on')
    && (input.urgent == null || typeof input.urgent === 'boolean' || input.urgent === 'on' || input.urgent === 'true'));
}

function validateLead(input) {
  if (!hasValidLeadFieldTypes(input)) {
    return { valid: false, errors: ['Invalid field type.'], lead: {} };
  }

  const lead = {
    name: clean(input?.name, 100),
    phone: clean(input?.phone, 30),
    email: clean(input?.email, 160),
    service: clean(input?.service, 80),
    zip: clean(input?.zip, 10),
    message: clean(input?.message, 2000),
    form_type: clean(input?.form_type, 40),
    urgent: input?.urgent === true || input?.urgent === 'on' || input?.urgent === 'true',
    contact_consent: input?.contact_consent === true || input?.contact_consent === 'on',
    consent_version: clean(input?.consent_version, 30),
    fax_number: clean(input?.fax_number, 200),
  };
  const errors = [];
  if (lead.name.length < 2) errors.push('Please enter your name.');
  const phoneDigits = lead.phone.replace(/\D/g, '');
  const nationalPhone = phoneDigits.length === 11 && phoneDigits.startsWith('1') ? phoneDigits.slice(1) : phoneDigits;
  if (!/^[+\d().\s-]+$/.test(lead.phone) || !/^[2-9]\d{2}[2-9]\d{6}$/.test(nationalPhone)
      || /^(\d)\1{9}$/.test(nationalPhone) || /0000$/.test(nationalPhone)) {
    errors.push('Please enter a valid phone number.');
  }
  if (!ALLOWED_SERVICES.has(lead.service)) errors.push('Please select a valid service.');
  if (!ALLOWED_FORM_TYPES.has(lead.form_type)) errors.push('Invalid form source.');
  if (lead.consent_version !== CONSENT_VERSION) errors.push('Please review and accept the current contact terms.');
  if (!/^\d{5}(?:-\d{4})?$/.test(lead.zip)) {
    errors.push('Please enter a valid ZIP code.');
  }
  // Out-of-area leads are accepted and flagged for human review (same policy
  // as the voice intake path) instead of being silently discarded.
  lead.service_area_eligible = /^\d{5}/.test(lead.zip)
    ? SERVICE_AREA_ZIPS.has(lead.zip.slice(0, 5))
    : false;
  if (lead.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lead.email)) errors.push('Please enter a valid email.');
  if (!lead.contact_consent) errors.push('Please agree to the contact and website terms.');
  return { valid: errors.length === 0, errors, lead };
}

const SERVICE_LABELS_RU = {
  'general-repairs': 'Мелкий ремонт по дому',
  'furniture-assembly': 'Сборка мебели',
  'tv-mounting': 'Монтаж телевизора',
  'fixtures-installations': 'Светильники и фурнитура',
  'painting-drywall': 'Покраска и гипсокартон',
  'carpentry': 'Столярка',
  'plumbing-maintenance': 'Сантехника (мелкая)',
  'computer-tech-help': 'Компьютеры и техника',
  'office-moving': 'Переезд офиса',
  'emergency-repair': 'Срочная техпомощь',
  'airbnb-setup': 'Настройка для Airbnb',
  'home-office': 'Домашний офис',
  'ai-receptionist': 'AI-ресепшн (настройка)',
  'office-it-support': 'IT-поддержка офиса',
  'workstation-setup': 'Настройка рабочего места',
  'office-wifi': 'Офисный Wi-Fi',
  'remote-it-support': 'Удалённая IT-помощь',
  'other': 'Другое',
};

const RU_MONTHS_SHORT = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

// Human owner-facing timestamp: "25 ноя, 14:31" in Los Angeles time.
// Built from en-US parts + own month names so it does not depend on ICU locales.
function formatReceivedAt(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', day: 'numeric', month: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d);
  const get = (t) => parts.find((p) => p.type === t)?.value || '';
  return `${get('day')} ${RU_MONTHS_SHORT[Number(get('month')) - 1]}, ${get('hour')}:${get('minute')}`;
}

function formatLead(lead) {
  const furnitureRequest = lead.service === 'furniture-assembly';
  const techRequest = lead.service === 'computer-tech-help';
  const outOfArea = lead.service_area_eligible === false;
  const serviceLabel = SERVICE_LABELS_RU[lead.service] || lead.service;
  const received = lead.received_at ? formatReceivedAt(lead.received_at) : '';
  const rows = [
    '<b>🌐 Заявка с сайта</b>',
    `<b>Услуга:</b> ${escapeHtml(serviceLabel)}`,
    `<b>Клиент:</b> ${escapeHtml(lead.name)} · ${escapeHtml(lead.phone)}`,
    lead.email ? `<b>Email:</b> ${escapeHtml(lead.email)}` : '',
    `<b>ZIP:</b> ${escapeHtml(lead.zip)}`,
    lead.message ? `<b>Что нужно:</b> ${escapeHtml(lead.message)}` : '',
    received ? `<b>Пришла:</b> ${received}` : '',
    lead.urgent ? '<b>⚠️ СРОЧНО — клиент отметил срочность</b>' : '',
    outOfArea ? '<b>⚠️ Вне зоны обслуживания — не обещать, решить вручную</b>' : '',
    lead.review_flags?.length ? '<b>⚠️ Нужна ручная проверка заявки</b>' : '',
    furnitureRequest
      ? '<b>Что дальше:</b> Подтверди список мебели, фото и доступ — потом сроки и цена.'
      : techRequest
        ? '<b>Что дальше:</b> Подтверди устройство и проблему, есть ли бэкап. Пароли у клиента не спрашивать.'
        : '<b>Что дальше:</b> Подтверди объём работ и доступ — потом сроки и цена.',
  ];
  return rows.filter(Boolean).join('\n');
}

function renderRequestReceivedEmail(lead) {
  const firstName = escapeHtml(lead.name.split(/\s+/, 1)[0] || 'there');
  const isFurniture = lead.service === 'furniture-assembly';
  const isTech = lead.service === 'computer-tech-help';
  const isOfficeMove = lead.service === 'office-moving';
  const isEmergency = lead.service === 'emergency-repair';
  const nicheLabel = { 'airbnb-setup': 'Airbnb host tech setup', 'home-office': 'Home office setup', 'ai-receptionist': 'AI receptionist setup', 'tv-mounting': 'TV mounting' }[lead.service];
  const service = escapeHtml(isFurniture ? 'Furniture assembly' : isTech ? 'Computer & tech help' : isOfficeMove ? 'Office moving' : isEmergency ? 'Emergency tech repair' : nicheLabel || 'Home project');
  const projectHint = isFurniture
    ? 'Product links, assembly manuals, box counts, measurements, or a few room photos can help with review.'
    : isTech
      ? 'The device make and model, what the issue looks like, and any error messages or photos of the screen can help with review. Please never send passwords.'
      : isOfficeMove
        ? 'The number of workstations, your move date, both addresses, and any server, printer or conference-room equipment help us quote the move precisely.'
        : 'A few photos or any helpful project details can make the scope review easier.';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:0;background:#edf1f5;color:#172b44;font-family:Arial,Helvetica,sans-serif;-webkit-font-smoothing:antialiased"><div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">Your California Handymen request has been received. We typically follow up within 1 business day.</div><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#edf1f5"><tr><td align="center" style="padding:32px 12px 40px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:620px;margin:0 auto"><tr><td style="padding:0 0 12px 4px;color:#65758a;font-size:11px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase">Santa Clarita Valley · California</td></tr><tr><td style="overflow:hidden;border-radius:18px;background:#ffffff;box-shadow:0 14px 36px rgba(22,42,68,.14)"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr><td style="padding:30px 34px 27px;background:#102a43;background:linear-gradient(135deg,#102a43 0%,#1e4968 100%);color:#ffffff"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr><td style="vertical-align:middle"><div style="font-size:22px;line-height:1.1;font-weight:400;letter-spacing:-.4px">California <strong>Handymen</strong></div><div style="margin-top:9px;color:#c7d8e7;font-size:12px;line-height:1.4">Local project review, handled with care.</div></td><td align="right" style="vertical-align:middle"><div style="display:inline-block;border:1px solid rgba(255,255,255,.28);border-radius:999px;padding:8px 12px;color:#ffffff;font-size:11px;font-weight:700;letter-spacing:.6px;text-transform:uppercase">Request received</div></td></tr></table></td></tr><tr><td style="height:5px;background:#e88332;font-size:0;line-height:0">&nbsp;</td></tr><tr><td style="padding:34px 34px 12px"><div style="color:#e06f1c;font-size:11px;font-weight:800;letter-spacing:1.25px;text-transform:uppercase">You’re all set for review</div><h1 style="margin:10px 0 14px;color:#102a43;font-size:31px;line-height:1.13;letter-spacing:-.8px;font-weight:700">Thanks, ${firstName}.</h1><p style="margin:0;color:#42566b;font-size:16px;line-height:1.65">Your <strong style="color:#102a43">${service} request</strong> has been received. We’ll review your project details and confirm availability in your area. We typically follow up within <strong style="color:#102a43">1 business day</strong>.</p></td></tr><tr><td style="padding:18px 34px 12px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border:1px solid #dce5ec;border-radius:12px;background:#f8fafc"><tr><td style="padding:18px 19px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr><td style="width:37px;vertical-align:top"><div style="width:28px;height:28px;border-radius:50%;background:#fff0e4;color:#d96314;text-align:center;font-size:17px;line-height:28px;font-weight:700">1</div></td><td style="vertical-align:top"><div style="color:#102a43;font-size:14px;font-weight:700">What happens next</div><div style="margin-top:5px;color:#53677b;font-size:14px;line-height:1.55">We review the project details and confirm availability in your area, then follow up using the information you provided.</div></td></tr></table></td></tr></table></td></tr><tr><td style="padding:13px 34px 30px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr><td style="border-left:3px solid #e88332;padding:4px 0 4px 15px;color:#53677b;font-size:14px;line-height:1.58"><strong style="color:#102a43">Help us review it faster:</strong> Reply to this email with product links, photos, measurements, or assembly instructions. ${projectHint}</td></tr></table><p style="margin:22px 0 0;color:#6c7e90;font-size:12px;line-height:1.55">We appreciate the opportunity to help with your project.</p><p style="margin:12px 0 0;color:#6c7e90;font-size:12px;line-height:1.55">Nothing is scheduled or priced yet. Final scope, pricing, and availability will be confirmed with you before any appointment is booked.</p></td></tr><tr><td style="padding:22px 34px;background:#f4f7f9;border-top:1px solid #dce5ec;color:#718294;font-size:11px;line-height:1.6">California Handymen · Santa Clarita Valley<br>This message concerns a request you submitted. <a href="https://california-handymen.com/privacy.html" style="color:#476178;text-decoration:underline">Privacy</a> · <a href="https://california-handymen.com/terms.html" style="color:#476178;text-decoration:underline">Terms</a></td></tr></table></td></tr><tr><td align="center" style="padding:18px 10px 0;color:#8795a4;font-size:11px;line-height:1.45">Thoughtful local help for the projects waiting at home.</td></tr></table></td></tr></table></body></html>`;
}

async function sendRequestReceivedEmail({ fetchImpl, resendApiKey, resendFromEmail, lead }) {
  if (!resendApiKey || !resendFromEmail || !lead.email) return { attempted: false };
  const response = await fetchImpl('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${resendApiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      from: resendFromEmail,
      to: [lead.email],
      subject: 'We received your California Handymen request',
      html: renderRequestReceivedEmail(lead),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const receipt = await readJsonResponseLimited(response, 16 * 1024).catch(() => ({}));
  if (!response.ok || !clean(receipt?.id, 200)) throw new Error('Resend request-received email failed');
  return { attempted: true, id: clean(receipt.id, 200) };
}

function saveLeadRecord(leadStorePath, record) {
  if (!leadStorePath) return false;
  fs.mkdirSync(path.dirname(leadStorePath), { recursive: true });
  fs.appendFileSync(leadStorePath, `${JSON.stringify(record)}\n`, 'utf8');
  return true;
}

async function sendOwnerAlertEmail({ fetchImpl, resendApiKey, resendFromEmail, ownerAlertEmail, lead, channel }) {
  if (!resendApiKey || !resendFromEmail || !ownerAlertEmail) return { attempted: false };
  const text = formatLead(lead).replaceAll('<b>', '').replaceAll('</b>', '');
  const response = await fetchImpl('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${resendApiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      from: resendFromEmail,
      to: [ownerAlertEmail],
      subject: `New California Handymen lead via fallback (${channel}) — ${clean(lead.zip, 10)}`,
      text: `Lead delivery fallback channel: ${channel}\n\n${text}`,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const receipt = await readJsonResponseLimited(response, 16 * 1024).catch(() => ({}));
  if (!response.ok || !clean(receipt?.id, 200)) throw new Error('Resend owner alert email failed');
  return { attempted: true, id: clean(receipt.id, 200) };
}

// Cabinet sync (Beckloop): every accepted website lead is also posted
// into the business cabinet as a job, so form leads live next to the
// AI-booked calls. Additive and non-blocking by design: when the env is
// unset this is a no-op, and any failure is logged, never thrown — the
// site's own Telegram/store/email delivery above stays authoritative.
async function postLeadToBeckloop({ fetchImpl, lead }) {
  const url = process.env.BECKLOOP_INTAKE_URL;
  const secret = process.env.BECKLOOP_INTAKE_SECRET;
  const tenantId = process.env.BECKLOOP_TENANT_ID;
  if (!url || !secret || !tenantId) return { attempted: false };
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-intake-secret': secret },
    body: JSON.stringify({
      tenantId,
      name: lead.name,
      phone: lead.phone,
      email: lead.email || undefined,
      service: lead.service,
      message: lead.message || undefined,
      zip: lead.zip,
      urgent: lead.urgent === true,
    }),
    // 12s, not 8s: the intake normally answers in well under a
    // second, but on a loaded host its owner-alert step can stall the
    // response past 8s — the job still lands in the cabinet, yet the
    // abort threw away the receipt and with it the client reference
    // (seen live 2027-01-01, first submission after the deploy).
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error(`Beckloop intake returned ${response.status}`);
  // The intake answers with the cabinet job it created; its order
  // number is the reference a client can quote on a call, so it rides
  // back to the form response and onto the thank-you page (QA
  // 2027-01-01). A body we cannot parse is not an error — the lead is
  // already durable in the cabinet, the page just falls back to
  // "give us the phone number from your form".
  const receipt = await readJsonResponseLimited(response, 16 * 1024).catch(() => ({}));
  const orderNumber = Number.isSafeInteger(receipt?.orderNumber) && receipt.orderNumber > 0
    ? receipt.orderNumber
    : null;
  return { attempted: true, orderNumber };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function readJson(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      req.resume();
      reject(Object.assign(new Error('Payload too large'), { status: 413 }));
      return;
    }

    let body = '';
    let bytes = 0;
    let settled = false;
    req.setEncoding('utf8');
    req.on('data', chunk => {
      if (settled) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxBytes) {
        settled = true;
        body = '';
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try { resolve(JSON.parse(body || '{}')); }
      catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', error => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function voiceToolArgs(input, expectedName) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.hasOwn(input, 'args')) return input;
  if (input.name !== expectedName || !input.args || typeof input.args !== 'object' || Array.isArray(input.args)) {
    throw Object.assign(new Error('Invalid Retell voice tool envelope'), { status: 400 });
  }
  const envelopeCallId = input.call?.call_id;
  const argsCallId = input.args.call_id;
  if (envelopeCallId != null && argsCallId != null && envelopeCallId !== argsCallId) {
    throw Object.assign(new Error('Retell call_id does not match voice lead call_id'), { status: 400 });
  }
  if (expectedName === 'submit_voice_lead' && envelopeCallId != null) {
    return { ...input.args, call_id: envelopeCallId };
  }
  return input.args;
}

function isPrivateAddress(value) {
  const address = String(value || '').replace(/^::ffff:/, '');
  return address === '::1' || address === '127.0.0.1'
    || /^10\./.test(address) || /^192\.168\./.test(address)
    || /^172\.(?:1[6-9]|2\d|3[01])\./.test(address)
    || /^(?:fc|fd)[0-9a-f]{2}:/i.test(address) || /^fe[89ab][0-9a-f]:/i.test(address);
}

function clientKey(req, trustedProxyHops = 0) {
  const remote = String(req.socket.remoteAddress || 'unknown');
  const chain = String(req.headers['x-forwarded-for'] || '')
    .split(',').map(value => value.trim()).filter(Boolean);
  const validChain = chain.length && chain.every(value => net.isIP(value) !== 0);
  const canTrustForwarding = Number.isSafeInteger(trustedProxyHops) && trustedProxyHops > 0
    && isPrivateAddress(remote) && validChain;
  const forwardedIndex = Math.max(0, chain.length - trustedProxyHops);
  const trustedForwarded = canTrustForwarding ? chain[forwardedIndex] : remote;
  return trustedForwarded.slice(0, 80) || 'unknown';
}

function createRateLimiter({ limit, windowMs, maxKeys = 1000, now = Date.now, trustedProxyHops = 0 }) {
  const entries = new Map();
  return req => {
    const key = clientKey(req, trustedProxyHops);
    const currentTime = now();
    const existing = entries.get(key);
    if (existing && currentTime - existing.startedAt < windowMs) {
      if (existing.count >= limit) return false;
      existing.count += 1;
      return true;
    }
    if (existing) entries.delete(key);
    if (entries.size >= maxKeys) {
      for (const [entryKey, entry] of entries) {
        if (currentTime - entry.startedAt >= windowMs) entries.delete(entryKey);
      }
    }
    if (entries.size >= maxKeys) entries.delete(entries.keys().next().value);
    entries.set(key, { startedAt: currentTime, count: 1 });
    return true;
  };
}

function createTenantRateLimiter({ limit, windowMs, now = Date.now }) {
  // Voice routes authenticate one provider/tenant. Their shared source IP is not a caller identity.
  const allow = createRateLimiter({ limit, windowMs, maxKeys: 1, now });
  const tenantRequest = { socket: { remoteAddress: 'authenticated-voice-tenant' }, headers: {} };
  return () => allow(tenantRequest);
}

function createDailyBudget(limit) {
  const safeLimit = Number.isSafeInteger(limit) && limit > 0 && limit <= 10_000 ? limit : 0;
  let state = { day: '', used: 0 };
  return {
    take() {
      const day = new Date().toISOString().slice(0, 10);
      if (state.day !== day) state = { day, used: 0 };
      if (state.used >= safeLimit) return false;
      state.used += 1;
      return true;
    },
  };
}

async function readJsonResponseLimited(response, maxBytes) {
  const announced = Number(response?.headers?.get?.('content-length'));
  if (Number.isFinite(announced) && announced > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error('Upstream response too large');
  }
  if (response?.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        total += chunk.length;
        if (total > maxBytes) {
          await reader.cancel('response limit exceeded').catch(() => {});
          throw new Error('Upstream response too large');
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
    try { return JSON.parse(Buffer.concat(chunks, total).toString('utf8')); }
    catch { return {}; }
  }
  // Test-adapter compatibility. Native Node fetch always uses the bounded stream path above.
  const payload = await response.json().catch(() => ({}));
  if (Buffer.byteLength(JSON.stringify(payload)) > maxBytes) throw new Error('Upstream response too large');
  return payload;
}

async function handleChat(req, res, fetchImpl, rateAllowed, concurrency, apiKey, dailyBudget) {
  if (!apiKey) {
    sendJson(res, 503, { success: false, message: 'Chat is temporarily unavailable. Please use the estimate form.' });
    return;
  }
  const input = await readJson(req);
  const safeMessages = normalizeConversation(input?.messages);
  if (!safeMessages.length || safeMessages[safeMessages.length - 1].role !== 'user') {
    sendJson(res, 400, { success: false, message: 'Please enter a message.' });
    return;
  }
  const rawMessages = Array.isArray(input?.messages) ? input.messages : [];
  const lastRawUser = [...rawMessages].reverse().find(item => (
    item && item.role === 'user' && typeof item.content === 'string'
  ));
  if (lastRawUser && lastRawUser.content.length > 1200) {
    sendJson(res, 400, { success: false, message: 'Please shorten your message.' });
    return;
  }
  if (!rateAllowed(req)) {
    sendJson(res, 429, { success: false, message: 'Please wait a moment before sending another message.' });
    return;
  }
  if (concurrency.active >= concurrency.max) {
    sendJson(res, 429, { success: false, message: 'Chat is busy. Please wait a moment and try again.' });
    return;
  }
  if (!dailyBudget.take()) {
    sendJson(res, 503, { success: false, message: 'Chat has reached today’s capacity. Please use the estimate form.' });
    return;
  }
  concurrency.active += 1;
  let response;
  let payload;
  try {
    response = await fetchImpl('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        'http-referer': 'https://california-handymen.com',
        'x-title': 'California Handymen website chat',
      },
      body: JSON.stringify({
        model: CHAT_MODEL,
        messages: [{ role: 'system', content: CHAT_SYSTEM_PROMPT }, ...safeMessages],
        max_tokens: 512,
        temperature: 0,
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(25_000),
    });
    payload = await readJsonResponseLimited(response, 32 * 1024);
  } finally {
    concurrency.active -= 1;
  }
  const providerReply = clean(payload?.choices?.[0]?.message?.content, 1600);
  if (!response.ok || !providerReply) {
    const choice = payload?.choices?.[0];
    const diagnostics = [
      `status=${response.status}`,
      `finish=${choice?.finish_reason || 'none'}`,
      `content_len=${(choice?.message?.content || '').length}`,
      `reasoning_len=${(choice?.message?.reasoning || '').length}`,
      `completion_tokens=${payload?.usage?.completion_tokens ?? 'unknown'}`,
      payload?.error ? `provider_error=${clean(payload.error.message || payload.error.code || 'yes', 120)}` : '',
    ].filter(Boolean).join(' ');
    throw new Error(`Chat provider failed (${diagnostics})`);
  }
  sendJson(res, 200, { success: true, reply: enforceReplyPolicy(providerReply, safeMessages[safeMessages.length - 1].content) });
}

function staticPath(urlPath) {
  if (STATIC_FILES.has(urlPath)) return STATIC_FILES.get(urlPath);
  if (!urlPath.startsWith('/images/')) return null;
  const segments = urlPath.slice(1).split('/');
  const safe = segments.every(segment => (
    segment && segment !== '.' && segment !== '..' && /^[a-zA-Z0-9._-]+$/.test(segment)
  ));
  return safe ? segments.join('/') : null;
}

function serveStatic(req, res, urlPath) {
  const relative = staticPath(urlPath);
  if (!relative) return false;
  const filePath = path.join(ROOT, relative);
  const extension = path.extname(filePath).toLowerCase();
  if (relative.startsWith('images/') && !IMAGE_TYPES.has(extension)) return false;
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  const contentType = CONTENT_TYPES[extension] || IMAGE_TYPES.get(extension) || 'application/octet-stream';
  const cache = ['.html', '.js', '.css'].includes(extension) ? 'no-cache' : 'public, max-age=86400';
  // Validators: without them, `no-cache` forces a full re-download of every
  // HTML/JS/CSS file on every repeat visit (a conditional request cannot be
  // answered 304). With ETag/Last-Modified, repeat visits revalidate cheaply.
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const lastModified = stat.mtime.toUTCString();
  const ifNoneMatch = req.headers['if-none-match'];
  const ifModifiedSince = req.headers['if-modified-since'];
  const notModified = ifNoneMatch
    ? ifNoneMatch.split(',').map(value => value.trim()).includes(etag)
    : ifModifiedSince
      ? Math.floor(stat.mtimeMs / 1000) <= Math.floor(Date.parse(ifModifiedSince) / 1000)
      : false;
  if (notModified) {
    res.writeHead(304, { 'cache-control': cache, etag, 'last-modified': lastModified });
    res.end();
    return true;
  }
  res.writeHead(200, {
    'content-type': contentType,
    'cache-control': cache,
    etag,
    'last-modified': lastModified,
    'content-length': stat.size,
  });
  fs.createReadStream(filePath).pipe(res);
  return true;
}

let notFoundPage = null;
function serveNotFound(req, res) {
  try {
    if (!notFoundPage) notFoundPage = fs.readFileSync(path.join(ROOT, '404.html'));
  } catch {
    sendJson(res, 404, { success: false, message: 'Not found.' });
    return;
  }
  res.writeHead(404, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache',
    'content-length': notFoundPage.length,
  });
  res.end(req.method === 'HEAD' ? undefined : notFoundPage);
}

function createApp(options = {}) {
  const telegramToken = options.telegramToken ?? process.env.TELEGRAM_BOT_TOKEN;
  const chatId = options.chatId ?? process.env.TELEGRAM_CHAT_ID;
  const openRouterKey = options.openRouterKey ?? process.env.OPENROUTER_API_KEY;
  const resendApiKey = options.resendApiKey ?? process.env.RESEND_API_KEY;
  const resendFromEmail = clean(options.resendFromEmail ?? process.env.RESEND_FROM_EMAIL, 320);
  const ownerAlertEmail = clean(options.ownerAlertEmail ?? process.env.OWNER_ALERT_EMAIL, 320);
  const leadStorePath = options.leadStorePath !== undefined
    ? options.leadStorePath
    : (process.env.LEAD_STORE_PATH || path.join(ROOT, 'data', 'leads.jsonl'));
  const voiceToolSecret = options.voiceToolSecret ?? process.env.VOICE_TOOL_SECRET;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const configuredDailyLimit = Number(options.chatDailyLimit ?? process.env.CHAT_DAILY_LIMIT ?? 200);
  const trustedProxyHops = Number(options.trustedProxyHops ?? process.env.TRUST_PROXY_HOPS ?? 0);
  const limiterProxyHops = Number.isSafeInteger(trustedProxyHops) && trustedProxyHops >= 0 ? trustedProxyHops : 0;
  const chatRateAllowed = createRateLimiter({ limit: options.chatRateLimit ?? 12, windowMs: 60_000, trustedProxyHops: limiterProxyHops });
  const leadRateAllowed = createRateLimiter({ limit: options.leadRateLimit ?? 8, windowMs: 5 * 60_000, trustedProxyHops: limiterProxyHops });
  const voiceRequestRateAllowed = createTenantRateLimiter({
    limit: options.voiceRequestRateLimit ?? 1000, windowMs: 5 * 60_000, now: options.now ?? Date.now,
  });
  const voiceLeadRateAllowed = createTenantRateLimiter({
    limit: options.voiceRateLimit ?? 100, windowMs: 5 * 60_000, now: options.now ?? Date.now,
  });
  const voiceAreaRateAllowed = createTenantRateLimiter({
    limit: options.voiceServiceAreaRateLimit ?? 300, windowMs: 60_000, now: options.now ?? Date.now,
  });
  const voiceIdempotency = createIdempotencyStore({
    ttlMs: options.voiceIdempotencyTtlMs ?? 24 * 60 * 60 * 1000,
    maxEntries: options.voiceIdempotencyMaxEntries ?? 1000,
    now: options.now ?? Date.now,
  });
  const chatDailyBudget = options.chatDailyBudget ?? createDailyBudget(configuredDailyLimit);
  const chatConcurrency = { active: 0, max: 4 };

  const server = http.createServer({ connectionsCheckingInterval: 1_000 }, async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'SAMEORIGIN');
    res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
    res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains');
    res.setHeader('content-security-policy', "default-src 'self'; img-src 'self' data: https://www.google-analytics.com https://www.googletagmanager.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com; font-src https://fonts.gstatic.com https://cdnjs.cloudflare.com; script-src 'self' https://www.googletagmanager.com https://connect.facebook.net; connect-src 'self' https://www.google-analytics.com https://analytics.google.com https://www.googletagmanager.com https://region1.google-analytics.com https://region1.analytics.google.com; base-uri 'self'; form-action 'self'; frame-ancestors 'self'");

    const url = new URL(req.url, 'http://localhost');
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/health') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/ready') {
      const ready = Boolean(telegramToken && chatId);
      sendJson(res, ready ? 200 : 503, { status: ready ? 'ready' : 'not_ready' });
      return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/ready/chat') {
      const ready = Boolean(openRouterKey && Number.isSafeInteger(configuredDailyLimit) && configuredDailyLimit > 0 && configuredDailyLimit <= 10_000);
      sendJson(res, ready ? 200 : 503, { status: ready ? 'ready' : 'not_ready' });
      return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/ready/voice') {
      const validVoiceSecret = authenticateBearer('', voiceToolSecret) !== 'unconfigured';
      const ready = Boolean(telegramToken && chatId && validVoiceSecret);
      sendJson(res, ready ? 200 : 503, { status: ready ? 'ready' : 'not_ready' });
      return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/ready/leads') {
      // Lead intake is ready when at least one owner delivery channel is
      // configured: Telegram or the owner alert email.
      const ready = Boolean((telegramToken && chatId) || ownerAlertEmail);
      sendJson(res, ready ? 200 : 503, { status: ready ? 'ready' : 'not_ready' });
      return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (serveStatic(req, res, url.pathname)) return;
      // Extensionless page URLs (…/office-moving) redirect to the real
      // .html page — links shared without the extension must not 404.
      if (!path.extname(url.pathname) && STATIC_FILES.has(`${url.pathname}.html`)) {
        res.writeHead(301, { location: `${url.pathname}.html${url.search}` });
        res.end();
        return;
      }
      // Same for the trailing-slash variant (…/computer-help/): strip the
      // slash and redirect to the real .html page instead of a bare 404.
      if (url.pathname.length > 1 && url.pathname.endsWith('/')) {
        const trimmed = url.pathname.slice(0, -1);
        if (!path.extname(trimmed) && STATIC_FILES.has(`${trimmed}.html`)) {
          res.writeHead(301, { location: `${trimmed}.html${url.search}` });
          res.end();
          return;
        }
      }
      if (url.pathname.startsWith('/api/')) {
        sendJson(res, 404, { success: false, message: 'Not found.' });
        return;
      }
      serveNotFound(req, res);
      return;
    }

    // Public coverage lookup only, isolated from intake and delivery. POST keeps
    // the ZIP out of URLs/access logs; the request body is never retained or logged.
    if (req.method === 'POST' && url.pathname === '/api/service-area') {
      const mediaType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
      if (mediaType !== 'application/json') {
        sendJson(res, 415, { message: 'Please submit a ZIP as JSON.' });
        return;
      }
      try {
        const input = await readJson(req, 128);
        if (!input || typeof input.zip !== 'string' || !/^\d{5}$/.test(input.zip) || Object.keys(input).length !== 1) {
          sendJson(res, 400, { message: 'Enter a five-digit ZIP code.' });
          return;
        }
        sendJson(res, 200, { covered: SERVICE_AREA_ZIPS.has(input.zip) });
      } catch (error) {
        sendJson(res, error.status || 400, { message: 'The ZIP could not be checked.' });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/chat') {
      const mediaType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
      if (mediaType !== 'application/json') {
        sendJson(res, 415, { success: false, message: 'Please submit the chat message as JSON.' });
        return;
      }
      try {
        await handleChat(req, res, fetchImpl, chatRateAllowed, chatConcurrency, openRouterKey, chatDailyBudget);
      } catch (error) {
        console.error('Chat request failed:', error.message);
        sendJson(res, error.status || 502, { success: false, message: 'Chat is temporarily unavailable. Please use the estimate form.' });
      }
      return;
    }

    if (req.method === 'POST' && (url.pathname === '/api/voice/service-area' || url.pathname === '/api/voice/lead')) {
      const authentication = authenticateBearer(req.headers.authorization, voiceToolSecret);
      if (authentication === 'unconfigured') {
        sendJson(res, 503, { success: false, message: 'Voice intake is not configured.' });
        return;
      }
      if (authentication !== 'authenticated') {
        sendJson(res, 401, { success: false, message: 'Unauthorized.' });
        return;
      }
      if (!voiceRequestRateAllowed()) {
        sendJson(res, 429, { success: false, delivered: false, message: 'Too many authenticated voice requests.' });
        return;
      }
      const mediaType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
      if (mediaType !== 'application/json') {
        sendJson(res, 415, { success: false, message: 'Voice tool requests must use application/json.' });
        return;
      }
      try {
        const rawInput = await readJson(req, MAX_VOICE_BODY_BYTES);
        const input = voiceToolArgs(rawInput,
          url.pathname === '/api/voice/service-area' ? 'check_service_area' : 'submit_voice_lead');
        if (url.pathname === '/api/voice/service-area') {
          const result = validateServiceArea(input);
          if (!result.valid) {
            sendJson(res, 400, { success: false, message: result.error });
            return;
          }
          if (!voiceAreaRateAllowed()) {
            sendJson(res, 429, { success: false, message: 'Too many voice tool requests.' });
            return;
          }
          sendJson(res, 200, { eligible: result.eligible, zip: result.zip });
          return;
        }

        const result = validateVoiceLead(input);
        if (!result.valid) {
          sendJson(res, 400, { success: false, delivered: false, message: result.errors[0] });
          return;
        }
        const fingerprint = fingerprintVoiceLead(result.lead);
        const receipt = await voiceIdempotency.run(result.lead.call_id, fingerprint, async () => {
          if (!voiceLeadRateAllowed()) throw Object.assign(new Error('Too many voice tool requests.'), { status: 429 });
          if (!telegramToken || !chatId) throw Object.assign(new Error('Voice lead delivery is not configured.'), { status: 503 });
          let response;
          try {
            response = await fetchImpl(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ chat_id: chatId, text: formatVoiceLead(result.lead), parse_mode: 'HTML' }),
              signal: AbortSignal.timeout(10_000),
            });
          } catch (cause) {
            throw Object.assign(new Error('Voice lead delivery is indeterminate after a network failure.', { cause }), {
              status: 503, code: 'DELIVERY_INDETERMINATE', cacheIdempotency: true,
            });
          }
          if (!response.ok) {
            await readJsonResponseLimited(response, 16 * 1024).catch(() => ({}));
            throw Object.assign(new Error('Telegram rejected voice lead delivery.'), { status: 502 });
          }
          let delivery;
          try {
            delivery = await readJsonResponseLimited(response, 16 * 1024);
          } catch (cause) {
            throw Object.assign(new Error('Voice lead delivery receipt is indeterminate.', { cause }), {
              status: 502, code: 'DELIVERY_INDETERMINATE', cacheIdempotency: true,
            });
          }
          if (delivery.ok === false) {
            throw Object.assign(new Error('Telegram rejected voice lead delivery.'), { status: 502 });
          }
          if (delivery.ok !== true || !Number.isSafeInteger(delivery?.result?.message_id)) {
            throw Object.assign(new Error('Voice lead delivery receipt is indeterminate.'), {
              status: 502, code: 'DELIVERY_INDETERMINATE', cacheIdempotency: true,
            });
          }
          return { success: true, delivered: true, call_id: result.lead.call_id };
        });
        sendJson(res, 200, receipt);
      } catch (error) {
        console.error('Voice intake request failed:', error.message);
        const status = error.status || 502;
        const messages = {
          400: 'Voice tool request was not valid JSON.',
          409: 'This call_id was already used with different lead details.',
          413: 'Voice tool request is too large.',
          429: 'Too many voice tool requests.',
          503: 'Voice lead delivery is not configured.',
        };
        const message = error.code === 'DELIVERY_INDETERMINATE'
          ? 'Delivery was not confirmed; this exact request was not resent to avoid a duplicate.'
          : error.code === 'IDEMPOTENCY_CAPACITY'
            ? 'Voice intake is busy with in-flight requests; retry later.'
            : messages[status] || 'Voice lead delivery failed.';
        sendJson(res, status, {
          success: false, delivered: false,
          message,
          ...(error.code ? { code: error.code } : {}),
        });
      }
      return;
    }

    if (req.method !== 'POST' || url.pathname !== '/api/submit-quote') {
      sendJson(res, 405, { success: false, message: 'Method not allowed.' });
      return;
    }

    const mediaType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
      sendJson(res, 415, { success: false, message: 'Please submit the form as JSON.' });
      return;
    }

    try {
      const input = await readJson(req);
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        sendJson(res, 400, { success: false, message: 'Invalid request data.' });
        return;
      }
      if ((input.fax_number != null && clean(input.fax_number, 200))
          || (input.website != null && clean(input.website, 200))) {
        sendJson(res, 200, { success: false, delivered: false, message: 'The request could not be confirmed.' });
        return;
      }
      if (!hasValidLeadFieldTypes(input)) {
        sendJson(res, 400, { success: false, message: 'Invalid request data.' });
        return;
      }
      // Name is assessed separately as well: a pitch smuggled into the
      // name field must not slip past an empty message, and a long
      // message must not push it out of the analysis window (Terra,
      // 2026-12-20, from the Beckloop booking port review).
      const spamAssessments = [
        assessSpam(input),
        assessSpam({ ...input, message: input.name }),
        assessSpam({ ...input, message: [input.name, input.message].filter(Boolean).join('\n') }),
      ];
      const spamAssessment = spamAssessments.find(a => a.blocked) || spamAssessments[0];
      const result = validateLead(input);
      if (!result.valid) {
        sendJson(res, 400, { success: false, message: result.errors[0], errors: result.errors });
        return;
      }

      // Hard gate (owner's order 2026-12-18): a lead the classifier blocks
      // as a commercial solicitation is delivered NOWHERE — no owner alert,
      // no store record, no Beckloop sync, no outbound call. The submitter
      // gets the same generic failure as the honeypot path, so the gate
      // cannot be probed. Flag-only assessments (fictional phone on an
      // otherwise genuine repair text, out-of-area ZIP) still deliver with
      // review_flags below — a human decides those, a pitch never arrives.
      if (spamAssessment.blocked) {
        console.log(`Lead blocked at gate (${spamAssessment.reasons.join(', ')}) for ZIP ${result.lead.zip}`);
        sendJson(res, 200, { success: false, delivered: false, message: 'The request could not be confirmed.' });
        return;
      }

      if (!leadRateAllowed(req)) {
        sendJson(res, 429, { success: false, message: 'Too many requests. Please wait a few minutes and try again.' });
        return;
      }

      if (!(telegramToken && chatId) && !ownerAlertEmail) {
        sendJson(res, 503, { success: false, message: 'Online requests are temporarily unavailable. Please try again later.' });
        return;
      }

      result.lead.received_at = new Date().toISOString();
      result.lead.review_flags = [
        ...spamAssessment.reasons,
        ...(result.lead.service_area_eligible === false ? ['out-of-area'] : []),
      ];

      // Primary channel: Telegram (one retry on a thrown network error only;
      // an explicit Telegram rejection is not retried, to avoid duplicates).
      let telegramDelivered = false;
      if (telegramToken && chatId) {
        for (let attempt = 0; attempt < 2 && !telegramDelivered; attempt += 1) {
          let response;
          try {
            response = await fetchImpl(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ chat_id: chatId, text: formatLead(result.lead), parse_mode: 'HTML' }),
              signal: AbortSignal.timeout(10000),
            });
          } catch (networkError) {
            if (attempt === 1) console.error('Telegram lead delivery failed after retry:', networkError.message);
            continue;
          }
          const delivery = await readJsonResponseLimited(response, 16 * 1024).catch(() => ({}));
          telegramDelivered = Boolean(response.ok && delivery.ok === true && Number.isSafeInteger(delivery?.result?.message_id));
          break;
        }
      }

      // Fallback 1: durable on-disk lead store, so a Telegram outage can
      // never silently discard a valid lead.
      let stored = false;
      try {
        stored = saveLeadRecord(leadStorePath, {
          received_at: result.lead.received_at,
          channel: telegramDelivered ? 'telegram' : 'fallback-pending',
          lead: result.lead,
        });
      } catch (storeError) {
        console.error('Lead store write failed:', storeError.message);
      }

      // Fallback 2: owner alert email when Telegram did not confirm.
      let ownerEmailed = false;
      if (!telegramDelivered) {
        try {
          const alert = await sendOwnerAlertEmail({
            fetchImpl, resendApiKey, resendFromEmail, ownerAlertEmail,
            lead: result.lead, channel: stored ? 'store' : 'email',
          });
          ownerEmailed = Boolean(alert.attempted);
        } catch (emailError) {
          console.error('Owner alert email failed:', emailError.message);
        }
      }

      if (!telegramDelivered && !ownerEmailed && !stored) {
        throw new Error('Lead delivery failed on every configured channel');
      }
      const channel = telegramDelivered ? 'telegram' : ownerEmailed ? 'email' : 'store';
      if (!telegramDelivered) {
        console.error(`Lead accepted via fallback channel (${channel}) for ZIP ${result.lead.zip}`);
      }
      // The client confirmation email stays optional and non-blocking; it is
      // only sent after an owner channel has accepted the lead.
      if (telegramDelivered) {
        try {
          await sendRequestReceivedEmail({ fetchImpl, resendApiKey, resendFromEmail, lead: result.lead });
        } catch (emailError) {
          console.error('Request-received email failed after Telegram receipt:', emailError.message);
        }
      }
      // Cabinet sync: the lead also lands in Beckloop as a job. Runs for
      // every accepted lead regardless of which owner channel delivered;
      // failures are logged only (the form result never depends on it).
      let reference = null;
      try {
        const sync = await postLeadToBeckloop({ fetchImpl, lead: result.lead });
        if (sync.attempted) console.log(`Lead synced to Beckloop cabinet for ZIP ${result.lead.zip}`);
        if (sync.orderNumber) reference = String(sync.orderNumber);
      } catch (syncError) {
        console.error('Beckloop cabinet sync failed:', syncError.message);
      }
      sendJson(res, 200, {
        success: true,
        delivered: true,
        channel,
        ...(reference ? { reference } : {}),
        message: 'Your request was sent successfully.',
      });
    } catch (error) {
      console.error('Lead request failed:', error.message);
      const status = error.status || 502;
      const messages = {
        400: 'The request data was not valid JSON.',
        413: 'The request is too large. Please shorten the project details.',
      };
      sendJson(res, status, { success: false, message: messages[status] || 'We could not send your request. Please try again in a few minutes.' });
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  server.maxRequestsPerSocket = 100;
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  createApp().listen(port, '0.0.0.0', () => console.log(`Handyman site listening on port ${port}`));
}

module.exports = { createApp, validateLead, formatLead, assessSpam, createRateLimiter, createDailyBudget, renderRequestReceivedEmail, sendRequestReceivedEmail, postLeadToBeckloop };
