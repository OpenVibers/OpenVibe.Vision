'use strict';
// Consent-aware local vision search for one Media object (media brain item 163, Vision slice):
// GET/POST /api/v1/find and the vision.* MCP tools accept an optional `object` (med_…) and
// search only the owner's indexed rows for that object (item ids `med_…` or `med_…:…`).
// The verified owner token is the consent; another person's rows and a service token never
// match, and a malformed object id is refused before any index read.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const A = 'med_01K9WC28KB3AXPVD0C9W3E7Y6F';
const B = 'med_01K9WC28KB3AXPVD0C9W3E7Y6G';

(async () => {
    const clip = { async image() { return [1, 0]; }, async text(q) { return /bike|goal/.test(q) ? [1, 0] : [0, 1]; } };
    const detector = { async detect() { return []; } };
    const ocr = { async recognize() { return { ok: true, text: 'x', confidence: 90 }; }, async available() { return 'fake-tesseract'; } };
    const t = await boot({ clip, detector, ocr });
    const owner = t.network.addUser('find-owner');
    const other = t.network.addUser('find-other');
    const png = await t.textImage('a frame');
    const image = `data:image/png;base64,${png.toString('base64')}`;
    const ids = (r) => (r.json().answer ? r.json().answer.results.map((x) => x.item_id) : []);
    try {
        await check('owner indexes frames under a Media object id and searches only that object', async () => {
            for (const item_id of [`${A}:frame-1`, `${A}:frame-2`, `${B}:frame-1`, 'photo-1', A]) {
                const r = await t.get('/api/v1/index', { as: owner, json: { item_id, image } });
                assert.strictEqual(r.status, 201, `${item_id}: ${r.text}`);
            }
            const all = await t.get('/api/v1/find?q=bike', { as: owner });
            assert.strictEqual(all.status, 200, all.text);
            assert.deepStrictEqual(ids(all).sort(), [A, `${A}:frame-1`, `${A}:frame-2`, `${B}:frame-1`, 'photo-1'].sort(), 'unscoped find sees every owned row');

            const scopedA = await t.get(`/api/v1/find?q=bike&object=${A}`, { as: owner });
            assert.strictEqual(scopedA.status, 200, scopedA.text);
            assert.deepStrictEqual(ids(scopedA).sort(), [A, `${A}:frame-1`, `${A}:frame-2`].sort(), 'only object A rows (prefix and exact id)');
            assert.strictEqual(scopedA.json().answer.object_id, A);

            const scopedB = await t.get(`/api/v1/find?q=bike&media=${B}`, { as: owner });
            assert.deepStrictEqual(ids(scopedB).sort(), [`${B}:frame-1`], 'the media alias works and only B:frame-1 matches');

            const none = await t.get('/api/v1/find?q=goal&object=med_01K9WC28KB3AXPVD0C9W3E7Y6H', { as: owner });
            assert.strictEqual(none.status, 200, none.text);
            assert.deepStrictEqual(ids(none), [], 'an object with no indexed rows matches nothing');

            const theirs = await t.get(`/api/v1/find?q=bike&object=${A}`, { as: other });
            assert.strictEqual(theirs.status, 200, theirs.text);
            assert.deepStrictEqual(ids(theirs), [], 'another person never sees the owner\'s rows');

            const svc = t.network.serviceToken({ sub: 'svc:media', cap: ['vision.media.find'] });
            assert.strictEqual((await t.get(`/api/v1/find?q=bike&object=${A}`, { bearer: svc })).status, 403, 'a service token is not the owner\'s consent');
        });

        await check('malformed object ids are refused, by GET, POST and MCP', async () => {
            for (const bad of ['notamed', 'med_short', 'med_01K9WC28KB3AXPVD0C9W3E7Y6', `${A}/x`]) {
                const r = await t.get(`/api/v1/find?q=bike&object=${encodeURIComponent(bad)}`, { as: owner });
                assert.strictEqual(r.status, 400, `${bad}: ${r.status}`);
            }
            const byImage = await t.get('/api/v1/find', { as: owner, json: { image, object: A } });
            assert.strictEqual(byImage.status, 200, byImage.text);
            assert.deepStrictEqual(ids(byImage).sort(), [A, `${A}:frame-1`, `${A}:frame-2`].sort(), 'POST image find honours object');
            const byImageBad = await t.get('/api/v1/find', { as: owner, json: { image, object: 'nope' } });
            assert.strictEqual(byImageBad.status, 400, byImageBad.text);
        });

        await check('MCP vision.search_my_media and vision.find_similar accept object', async () => {
            const call = (name, args) => t.get('/mcp', { bearer: t.network.userToken(owner), json: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
            const words = await call('vision.search_my_media', { query: 'bike', object: A });
            assert.strictEqual(words.status, 200, words.text);
            const wordIds = words.json().result.structuredContent.answer.results.map((x) => x.item_id).sort();
            assert.deepStrictEqual(wordIds, [A, `${A}:frame-1`, `${A}:frame-2`].sort());
            const img = await call('vision.find_similar', { image, object: B });
            assert.strictEqual(img.status, 200, img.text);
            assert.deepStrictEqual(img.json().result.structuredContent.answer.results.map((x) => x.item_id), [`${B}:frame-1`]);
            const bad = await call('vision.search_my_media', { query: 'bike', object: 'bad' });
            assert.ok(bad.json().result.isError, 'invalid object is an MCP tool error');
        });

        await check('removing a row removes it from the scoped search; tools/list advertises object', async () => {
            const list = await t.get('/mcp', { json: { jsonrpc: '2.0', id: 2, method: 'tools/list' } });
            for (const name of ['vision.search_my_media', 'vision.find_similar']) {
                const tool = list.json().result.tools.find((x) => x.name === name);
                assert.ok(tool.inputSchema.properties.object, `${name} advertises object`);
            }
            const gone = await t.get(`/api/v1/index/${encodeURIComponent(`${A}:frame-1`)}`, { as: owner, method: 'DELETE' });
            assert.strictEqual(gone.status, 200, gone.text);
            assert.strictEqual(gone.json().answer.removed, true);
            const scoped = await t.get(`/api/v1/find?q=bike&object=${A}`, { as: owner });
            assert.deepStrictEqual(ids(scoped).sort(), [A, `${A}:frame-2`].sort());
        });

    } finally {
        await t.close();
    }
    console.log('find-media-object: owner-only object-scoped find (GET/POST/MCP), exact+prefix item ids, other user empty, service 403, malformed object 400, removal reflected');
    done();
})();
