'use strict';
// The private picture search rotates example searches, not the page's headings (12-16, Codex's UI note #1283: its
// placeholder read "Your matches appear here", the heading of the results area below).
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'views', 'tools.js'), 'utf8');
const m = /<form class="vi-tool-form" id="vi-find-form"[^>]*data-ov-trending-items='([^']+)'/.exec(src);
assert.ok(m, 'the find form carries its own examples');
const items = JSON.parse(m[1]);
assert.ok(items.includes('red bike by the pier') && items.length >= 4, `searches a reader can make: ${items}`);
assert.ok(!items.some((x) => /appear here/i.test(x)), 'never a heading');
console.log('find-search-examples: the find box rotates searches, not headings');
