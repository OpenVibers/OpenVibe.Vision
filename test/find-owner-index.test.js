'use strict';
// The owner's own Find (12-23, plan 385): a private Pics upload never reached Find, the page had no way to add a
// picture, and its empty copy sent people to Media's public front page. Now the owner adds and removes their own
// picture on /find, and a match links only to a host Vision already trusts, on every path, old rows too.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
(async () => {
    const clip = { async image() { return [1, 0]; }, async text(q) { return /bike/.test(q) ? [1, 0] : [0, 1]; } };
    const t = await boot({ clip });
    const owner = t.network.addUser('owner');
    const other = t.network.addUser('other');
    const png = await t.textImage('red bike');
    const ownerSub = async () => (await t.ctx.s.db.many('SELECT DISTINCT owner FROM vision_private_index')).map((r) => r.owner);
    const count = async () => Number((await t.ctx.s.db.many('SELECT count(*)::int AS n FROM vision_private_index'))[0].n);
    try {
        await check('signed out or from another site: nothing is added', async () => {
            const anon = await t.get('/find/add', { multipart: { image: png } });
            assert.strictEqual(anon.status, 401);
            const cross = await t.get('/find/add', { as: owner, origin: 'https://evil.example', multipart: { image: png } });
            assert.strictEqual(cross.status, 403);
            assert.strictEqual(await count(), 0);
        });

        await check('a link off OpenVibe is refused on the page and the API, and nothing is stored', async () => {
            const page = await t.get('/find/add', { as: owner, multipart: { image: png, fields: { link: 'https://evil.example/p.png' } } });
            assert.strictEqual(page.status, 400, page.text);
            assert.match(page.text, /OpenVibe\.Media|openvibe\.media/);
            assert.ok(!/Added to your Find/.test(page.text));
            const api = await t.get('/api/v1/index', { as: owner, json: { item_id: 'x1', result_url: 'https://openvibe.media.evil.example/o/1', image: `data:image/png;base64,${png.toString('base64')}` } });
            assert.strictEqual(api.status, 400, api.text);
            assert.strictEqual(await count(), 0);
        });

        await check('a picture URL is refused on the page as on the API: nothing is fetched or stored', async () => {
            const url = `${t.images.url}/image.png`;
            const page = await t.get('/find/add', { as: owner, form: { image_url: url } });
            assert.strictEqual(page.status, 400, page.text);
            assert.ok(!/Added to your Find/.test(page.text));
            const api = await t.get('/api/v1/index', { as: owner, json: { item_id: 'u1', image_url: url } });
            assert.strictEqual(api.status, 400, api.text);
            assert.strictEqual(await count(), 0);
        });

        await check('no picture or not a picture is the sender\'s to fix (400), not a server fault', async () => {
            const none = await t.get('/find/add', { as: owner, form: { link: '' } });
            assert.strictEqual(none.status, 400, none.text);
            assert.match(none.text, /Choose a picture to add\. Nothing was stored\./);
            const bad = await t.get('/find/add', { as: owner, multipart: { image: Buffer.from('not an image'), imageType: 'text/plain' } });
            assert.strictEqual(bad.status, 400, bad.text);
            assert.match(bad.text, /not a supported image\. Nothing was stored\./);
            assert.strictEqual(await count(), 0);
        });

        await check('the owner adds a picture; sent twice it is still one picture', async () => {
            const first = await t.get('/find/add', { as: owner, multipart: { image: png, fields: { link: 'https://openvibe.media/o/med_01' } } });
            assert.strictEqual(first.status, 303, first.text);
            assert.strictEqual(first.headers.get('location'), '/find?done=added');
            const again = await t.get('/find/add', { as: owner, multipart: { image: png, fields: { link: 'https://openvibe.media/o/med_01' } } });
            assert.strictEqual(again.status, 303);
            assert.strictEqual(await count(), 1, 'one row, not two');
            const both = await Promise.all([1, 2].map(() => t.get('/find/add', { as: owner, multipart: { image: png, fields: { link: 'https://openvibe.media/o/med_01' } } })));
            assert.deepStrictEqual(both.map((r) => r.status), [303, 303]);
            assert.strictEqual(await count(), 1, 'two at once: still one row');
            const note = await t.get('/find?done=added', { as: owner });
            assert.match(note.text, /Added to your Find/);
        });

        await check('only the owner finds it, with its link and a Remove button', async () => {
            const mine = await t.get('/find?q=red%20bike', { as: owner });
            assert.match(mine.text, /<a href="https:\/\/openvibe\.media\/o\/med_01" rel="noopener">Open this picture<\/a>/);
            assert.match(mine.text, /action="\/find\/remove"/);
            const theirs = await t.get('/find?q=red%20bike', { as: other });
            assert.match(theirs.text, /No matches yet/);
            assert.ok(!/med_01/.test(theirs.text));
        });

        await check('a row born before the host rule answers with no link, on the API and the page', async () => {
            const [ownerId] = await ownerSub();
            await t.ctx.s.db.query(`INSERT INTO vision_private_index (owner, item_id, result_url, image_sha256, embedding) VALUES ($1,'old-1','https://evil.example/o/1','x','[1,0]'::jsonb)`, [ownerId]);
            const api = await t.get('/api/v1/find?q=bike', { as: owner });
            const old = api.json().answer.results.find((r) => r.item_id === 'old-1');
            assert.ok(old, api.text);
            assert.strictEqual(old.result_url, null);
            const page = await t.get('/find?q=bike', { as: owner });
            assert.ok(!/evil\.example/.test(page.text));
            assert.match(page.text, /<b>Picture old-1<\/b>/);
        });

        await check('another account cannot remove it; the owner can, and a second remove says it was already out', async () => {
            const id = (await t.ctx.s.db.many("SELECT item_id FROM vision_private_index WHERE item_id LIKE 'own-%'"))[0].item_id;
            const notTheirs = await t.get('/find/remove', { as: other, form: { item_id: id } });
            assert.strictEqual(notTheirs.headers.get('location'), '/find?done=gone');
            assert.strictEqual(await count(), 2, 'still there');
            const cross = await t.get('/find/remove', { as: owner, origin: 'https://evil.example', form: { item_id: id } });
            assert.strictEqual(cross.status, 403);
            const gone = await t.get('/find/remove', { as: owner, form: { item_id: id } });
            assert.strictEqual(gone.status, 303);
            assert.strictEqual(gone.headers.get('location'), '/find?done=removed');
            const twice = await t.get('/find/remove', { as: owner, form: { item_id: id } });
            assert.strictEqual(twice.headers.get('location'), '/find?done=gone');
            assert.strictEqual(await count(), 1);
        });

        await check('an engine that fails is an error, not "Added"', async () => {
            const original = t.ctx.models.clip;
            t.ctx.models.clip = async () => { const { VisionError } = require('../server/vision/service'); throw new VisionError(503, 'vision.clip_unavailable', 'down'); };
            try {
                const r = await t.get('/find/add', { as: other, multipart: { image: png } });
                assert.strictEqual(r.status, 503);
                assert.ok(!/Added to your Find/.test(r.text));
            } finally { t.ctx.models.clip = original; }
            assert.strictEqual(await count(), 1);
        });

        await check('no matches: the add form is open, not a link to Media\'s front page', async () => {
            const r = await t.get('/find?q=sunset', { as: other });
            assert.match(r.text, /<details class="vi-disclose" id="vi-find-add" open>/);
            assert.match(r.text, /href="#vi-find-add"/);
            assert.ok(!/href="https:\/\/openvibe\.media"/.test(r.text));
        });
    } finally { await t.close(); }
    done();
})();
