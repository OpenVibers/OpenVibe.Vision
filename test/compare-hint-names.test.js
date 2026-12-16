'use strict';
// Compare models says what each AI hint is (12-16, UI note #1334: the boxes read "shared:" and "stub:", no model at all,
// which is what OpenVibe.AI offered Vision that day): a model by its name, a provider that lets OpenVibe pick by saying
// so, and the test provider (stub) never; the values sent to AI stay as they were.
const assert = require('assert');
const views = require('../server/views/index');

const html = views.compare({ signedIn: true, ai: true, models: [{ provider: 'shared', model: null }, { provider: 'stub', model: null }, { provider: 'openai', model: 'gpt-5-nano' }, { provider: 'ai', model: 'llama-3.2-1b' }] });
const boxes = [...html.matchAll(/<input type="checkbox" name="models" value="([^"]*)" checked><span>([^<]*)<\/span>/g)].map((m) => [m[1], m[2]]);
assert.deepStrictEqual(boxes, [
    ['shared:', 'Shared models (OpenVibe picks one)'],
    ['openai:gpt-5-nano', 'gpt-5-nano (Openai)'],
    ['llama-3.2-1b', 'llama-3.2-1b'],
], JSON.stringify(boxes));
assert.ok(!/stub/.test(html), 'the test provider is never offered');
assert.ok(!/<span>[a-z]+:<\/span>/.test(html), 'no bare "provider:" label');

const none = views.compare({ signedIn: true, ai: true, models: [{ provider: 'stub', model: null }] });
assert.match(none, /value="openvibe" checked><span>OpenVibe \(picks the model\)<\/span>/, 'only the stub: OpenVibe picks');
console.log('compare-hint-names: each hint says what it is; stub is never offered');
