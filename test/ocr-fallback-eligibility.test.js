'use strict';
/**
 * Plan card 89 (PRODUCT-04): on /read and /ocr, who can use the AI fallback is said before its box, not after it.
 * A guest sees the reason and a sign-in link back to the same page, then a greyed-out box. The same goes for anyone
 * while AI is off on this host. A signed-in person gets the working box. Nobody gets more access: a guest's
 * hand-made fallback request still makes no AI call.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const views = require('../server/views/index');
const toolViews = require('../server/views/tools');

const BOX = /<input type="checkbox" name="fallback"[^>]*>/;

function order(html, noteId) {
    const note = html.indexOf(`id="${noteId}"`);
    const box = html.search(BOX);
    assert.ok(note >= 0, `${noteId} is on the page`);
    assert.ok(box >= 0, 'the fallback box is on the page');
    assert.ok(note < box, `${noteId} comes before the fallback box`);
    return html.match(BOX)[0];
}

(async () => {
    const t = await boot();
    const alice = t.network.addUser('alice');
    const png = await t.textImage('');
    // The local reader finds nothing, so only the fallback choice decides whether AI is asked.
    t.ctx.ocr.recognize = async () => ({ ok: true, text: '', confidence: 0, words: [], version: 'tesseract 5' });
    const aiCalls = () => t.aiServer.requests.filter((r) => r.path === '/v1/chat/completions').length;
    try {
        for (const path of ['/read', '/ocr']) {
            await check(`${path}: a guest reads why before a greyed-out box, with a sign-in back to ${path}`, async () => {
                const r = await t.get(path);
                assert.strictEqual(r.status, 200);
                const box = order(r.text, 'vi-fallback-signin');
                assert.match(box, / disabled/);
                assert.match(box, /aria-describedby="vi-fallback-signin"/);
                assert.ok(r.text.includes(`href="/auth/login?next=${encodeURIComponent(path)}"`), 'sign-in returns to the same page');
                assert.ok(!r.text.includes('(needs a sign-in)'), 'the reason is not tucked after the box');
            });

            await check(`${path}: a signed-in person gets the working box and no sign-in note`, async () => {
                const r = await t.get(path, { as: alice });
                assert.strictEqual(r.status, 200);
                assert.ok(!r.text.includes('id="vi-fallback-signin"'));
                assert.ok(!r.text.includes('id="vi-fallback-off"'));
                assert.doesNotMatch(r.text.match(BOX)[0], /disabled/);
            });
        }

        await check('sign-in from the note keeps the page as a local return', async () => {
            const r = await t.get('/auth/login?next=%2Fread');
            assert.strictEqual(r.status, 302);
            assert.match(String(r.headers.get('set-cookie')), /ov_oauth_next=[^;]*%2Fread/);
        });

        await check('AI off on the host: the reason comes first and the box is greyed out, signed in or not', async () => {
            for (const html of [views.ocr({ signedIn: true, ai: false }), views.ocr({ signedIn: false, ai: false }), toolViews.readView({ signedIn: true, ai: false }), toolViews.readView({ signedIn: false, ai: false })]) {
                assert.match(order(html, 'vi-fallback-off'), / disabled/);
                assert.ok(!html.includes('id="vi-fallback-signin"'), 'no sign-in offer when signing in would not help');
            }
        });

        await check('no access is added: a guest who sends fallback=1 anyway makes no AI call', async () => {
            const before = aiCalls();
            const ocr = await t.get('/ocr', { multipart: { fields: { fallback: '1' }, image: png } });
            assert.strictEqual(ocr.status, 401);
            const read = await t.get('/read', { multipart: { fields: { fallback: '1' }, image: png } });
            // /read runs the local reader only and says it found nothing, as it did before this change.
            assert.ok(read.text.includes('no local OCR text was found'), 'the local reader answered alone');
            assert.strictEqual(aiCalls(), before);
        });

        await check('control: a signed-in person who ticks the box does reach AI', async () => {
            const before = aiCalls();
            const r = await t.get('/read', { as: alice, multipart: { fields: { fallback: '1' }, image: png } });
            assert.strictEqual(r.status, 200, r.text);
            assert.ok(aiCalls() > before, 'the fallback asked OpenVibe.AI');
        });
    } finally {
        await t.close();
    }
    done();
})();
