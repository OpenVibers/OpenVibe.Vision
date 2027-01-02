'use strict';
// The consent switch has one thumb: openvibe-shared's (ov-forms.css, a ::before), in this room's colour. vision.css
// draws no thumb of its own, and every page links ov-forms.css, so the switch is styled before any script runs.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { renderPage } = require('../server/render/layout');
const { people } = require('../server/views/people');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'vision.css'), 'utf8');
const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }));
const switchRules = rules.filter((r) => /role=["']?switch/.test(r.sel));

// 1. No second thumb: no local ::before/::after on the switch, and vision.css does not redraw its track.
for (const r of switchRules) {
    assert.ok(!/::?(after|before)/.test(r.sel), `vision.css draws its own switch thumb: ${r.sel}`);
    if (/>\s*input\[role=switch\]/.test(r.sel)) assert.ok(!/appearance\s*:/.test(r.body), `vision.css redraws the switch track: ${r.sel}`);
}
// The room's colour reaches the shared switch through --accent.
assert.ok(switchRules.some((r) => /^\.vi-check > input\[role=switch\]$/.test(r.sel) && /--accent\s*:\s*var\(--room-accent\)/.test(r.body)),
    'the switch takes the room colour: .vi-check > input[role=switch] { --accent: var(--room-accent) }');

// The switch on /people is the one those rules reach, off unless a consent is active.
const texts = { verify: { version: 'v1', text: 'Verify text' } };
const off = people({ signedIn: true, consents: [], texts });
assert.match(off, /<label class="vi-check"><input type="checkbox" role="switch" name="enabled" value="yes" >/);
assert.ok(!/role="switch"[^>]*checked/.test(off), 'a purpose without consent shows the switch off');

// 2. The shared form sheet is linked in the head, before vision.css, so it works with JavaScript off.
const html = renderPage({ config: { baseUrl: 'https://openvibe.vision', images: { maxMb: 10 } }, path: '/people', body: off });
const forms = html.search(/<link rel="stylesheet" href="\/shared\/ov-forms\.css\?v=[^"]+">/);
const own = html.search(/<link rel="stylesheet" href="[^"]*css\/vision\.css[^"]*">/);
assert.ok(forms > -1, 'the head links ov-forms.css');
assert.ok(own > forms, 'ov-forms.css comes before vision.css, so the room colour wins');
console.log('one-thumb: the consent switch is the shared one, in the room colour, styled without JavaScript');
