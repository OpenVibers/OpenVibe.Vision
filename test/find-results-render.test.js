'use strict';
// Find's results render (12-11, UI note #486, the day Find started working through CLIP on the shared node): the page
// showed its own template ("${rows.length ? …") and linked "Open this picture" to "/${esc(m.result_url)}": the body was
// written with escaped backticks inside the outer template. Each match is a list item with its rank, its link and score.
const assert = require('assert');
const { find } = require('../server/views/tools');

const html = find({ signedIn: true, q: 'red car', result: { results: [
    { item_id: 'med_01', result_url: 'https://openvibe.media/o/med_01', score: 0.31 },
    { item_id: 'med_02', score: 0.28 },
], receipt: { took_ms: 216, retention: 'Only your own indexed pictures are searched.' } } });
assert.ok(!/\$\{/.test(html), 'no template code on the page');
assert.strictEqual((html.match(/<li class="vi-match">/g) || []).length, 2, 'two matches');
assert.match(html, /<a href="https:\/\/openvibe\.media\/o\/med_01" rel="noopener">Open this picture<\/a>/);
assert.match(html, /<b>Picture med_02<\/b>/);
assert.match(html, />31%</);
const none = find({ signedIn: true, q: 'x', result: { results: [], receipt: {} } });
assert.ok(!/\$\{/.test(none) && /Nothing in your pictures matches those words yet/.test(none), 'no matches: the sentence, not code');
const byPicture = find({ signedIn: true, byImage: true, result: { results: [], receipt: {} } });
assert.match(byPicture, /Nothing in your pictures looks like that one yet/, 'a picture search says picture, not words (UI note #487)');
assert.ok(!/those words/.test(byPicture));
console.log('find-results-render: matches render as a list, never as template code');
