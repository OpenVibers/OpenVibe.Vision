'use strict';
/**
 * Non-retaining OCR for periodic sampling (Live #1650): retain:false stores no vision_answers row (no text,
 * words or image metadata), publishes no result event, returns an ephemeral result with retained:false, and a
 * clean local pass with no text is a confirmed 201 blank; the default retained read still saves its row and
 * keeps its existing blank 502. Real OCR errors and a missing engine stay 502/503.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const published = { result: [], alert: [] };
    const t = await boot({ eventPublisher: {
        result: async (req, out) => published.result.push({ path: req.path, id: out && out.id }),
        alert: async (req, out) => published.alert.push({ path: req.path, id: out && out.id }),
    } });
    const user = t.network.addUser('sampler');
    const png = await t.textImage('HELLO VISION');
    const jsonImage = `data:image/png;base64,${png.toString('base64')}`;
    const countRows = async () => Number(await t.ctx.s.db.value('SELECT count(*) FROM vision_answers'));

    try {
        await check('retain:false returns ephemeral local text and words, stores no row, and publishes no event', async () => {
            const before = await countRows();
            const eventsBefore = { result: published.result.length, alert: published.alert.length };
            const r = await t.get('/api/v1/ocr', { as: user, multipart: { fields: { retain: 'false' }, image: png } });
            assert.strictEqual(r.status, 201, r.text);
            const b = r.json();
            assert.match(b.text, /HELLO VISION/);
            assert.strictEqual(b.retained, false);
            assert.strictEqual(b.id, null);
            assert.strictEqual(b.engine, 'local');
            assert.strictEqual(b.model, 'tesseract');
            assert.strictEqual(b.answer.engine, 'local');
            assert.strictEqual(b.answer.model, 'tesseract');
            assert.ok(Array.isArray(b.answer.words));
            assert.ok(b.answer.words.some((w) => w.text === 'HELLO'));
            assert.strictEqual(Number(b.cost_usd), 0);
            assert.ok(Number.isFinite(Number(b.latency_ms)));
            assert.ok(typeof b.created_at === 'string' && b.created_at.length > 0);
            assert.strictEqual(await countRows(), before, 'no vision_answers row was added');
            assert.deepStrictEqual({ result: published.result.length, alert: published.alert.length }, eventsBefore, 'no result or alert event was published');
            assert.strictEqual(t.aiServer.requests.filter((x) => x.path === '/v1/chat/completions').length, 0);
        });

        await check('default retain still stores the OCR row and publishes its result event', async () => {
            const before = await countRows();
            const resultsBefore = published.result.length;
            const r = await t.get('/api/v1/ocr', { as: user, multipart: { image: png } });
            assert.strictEqual(r.status, 201, r.text);
            const b = r.json();
            assert.match(b.text, /HELLO VISION/);
            assert.notStrictEqual(b.retained, false);
            assert.ok(typeof b.id === 'string' && b.id.startsWith('vis_'));
            assert.strictEqual(await countRows(), before + 1);
            const row = await t.ctx.s.db.maybe('SELECT id, text FROM vision_answers WHERE id = $1', [b.id]);
            assert.ok(row, 'the retained OCR row exists');
            assert.match(row.text, /HELLO VISION/);
            assert.strictEqual(published.result.length, resultsBefore + 1);
            assert.deepStrictEqual(published.result[published.result.length - 1], { path: '/ocr', id: b.id });
        });

        await check('blank local read with retain:false is a confirmed 201 blank and stores no row', async () => {
            const blank = await t.textImage('');
            const before = await countRows();
            const resultsBefore = published.result.length;
            const r = await t.get('/api/v1/ocr', { as: user, multipart: { fields: { retain: 'false' }, image: blank } });
            assert.strictEqual(r.status, 201, r.text);
            const b = r.json();
            assert.strictEqual(b.text, '');
            assert.strictEqual(b.blank, true);
            assert.strictEqual(b.empty, true);
            assert.strictEqual(b.retained, false);
            assert.strictEqual(b.id, null);
            assert.strictEqual(b.engine, 'local');
            assert.strictEqual(b.model, 'tesseract');
            assert.strictEqual(b.confidence, 0);
            assert.strictEqual(b.answer.engine, 'local');
            assert.strictEqual(b.answer.model, 'tesseract');
            assert.strictEqual(b.answer.confidence, 0);
            assert.deepStrictEqual(b.answer.words, []);
            assert.match(b.answer.reason, /found no text/i);
            assert.strictEqual(Number(b.cost_usd), 0);
            assert.strictEqual(await countRows(), before, 'a blank non-retaining read stores no row');
            assert.strictEqual(published.result.length, resultsBefore);
        });

        await check('default retain keeps its existing 502 for a blank local read and stores no row', async () => {
            const blank = await t.textImage('');
            const before = await countRows();
            const r = await t.get('/api/v1/ocr', { as: user, multipart: { image: blank } });
            assert.strictEqual(r.status, 502, r.text);
            const b = r.json();
            assert.strictEqual(b.code, 'vision.ocr_failed');
            assert.match(b.detail, /no local OCR text was found/i);
            assert.strictEqual(await countRows(), before);
        });

        await check('retain false variants and defaults parse without changing stored rows wrongly', async () => {
            for (const retain of [false, 'false', '0', 0]) {
                const before = await countRows();
                const r = await t.get('/api/v1/ocr', { as: user, json: { image: jsonImage, retain } });
                assert.strictEqual(r.status, 201, `${String(retain)}: ${r.text}`);
                const b = r.json();
                assert.strictEqual(b.retained, false, `retain ${String(retain)} is non-retaining`);
                assert.strictEqual(b.id, null);
                assert.match(b.text, /HELLO VISION/);
                assert.strictEqual(await countRows(), before, `retain ${String(retain)} stores no row`);
            }
            for (const retain of [true, 'true', '1', 1, undefined]) {
                const before = await countRows();
                const json = { image: jsonImage };
                if (retain !== undefined) json.retain = retain;
                const r = await t.get('/api/v1/ocr', { as: user, json });
                assert.strictEqual(r.status, 201, `${String(retain)}: ${r.text}`);
                const b = r.json();
                assert.notStrictEqual(b.retained, false, `retain ${String(retain)} is retained`);
                assert.ok(typeof b.id === 'string' && b.id.startsWith('vis_'));
                assert.strictEqual(await countRows(), before + 1, `retain ${String(retain)} stores its row`);
            }
        });
    } finally {
        await t.close();
    }

    const missing = await boot({ ocr: { recognize: async () => ({ ok: false, code: 'vision.ocr_unavailable', detail: 'the local OCR engine (tesseract) is not installed on this host' }), available: async () => null } });
    try {
        await check('a missing local engine with retain:false still answers 503', async () => {
            const blank = await missing.textImage('X');
            const r = await missing.get('/api/v1/ocr', { json: { image: `data:image/png;base64,${blank.toString('base64')}`, retain: false } });
            assert.strictEqual(r.status, 503, r.text);
            assert.strictEqual(r.json().code, 'vision.ocr_unavailable');
            assert.strictEqual(Number(await missing.ctx.s.db.value('SELECT count(*) FROM vision_answers')), 0);
            assert.strictEqual(missing.aiServer.requests.filter((x) => x.path === '/v1/chat/completions').length, 0);
        });
    } finally {
        await missing.close();
    }

    let failure = { code: 'vision.ocr_failed', detail: 'the local OCR engine could not read that image' };
    const failOcr = {
        recognize: async () => ({ ok: false, ...failure }),
        available: async () => 'tesseract',
    };
    const failed = await boot({ ocr: failOcr });
    try {
        await check('real local OCR failure or timeout with retain:false stays 502', async () => {
            const png = await failed.textImage('X');
            const json = { image: `data:image/png;base64,${png.toString('base64')}`, retain: false };
            const broken = await failed.get('/api/v1/ocr', { json });
            assert.strictEqual(broken.status, 502, broken.text);
            assert.strictEqual(broken.json().code, 'vision.ocr_failed');
            assert.match(broken.json().detail, /could not read that image/i);
            failure = { code: 'vision.ocr_timeout', detail: 'the local OCR engine ran past its time limit' };
            const slow = await failed.get('/api/v1/ocr', { json });
            assert.strictEqual(slow.status, 502, slow.text);
            assert.strictEqual(slow.json().code, 'vision.ocr_timeout');
            assert.strictEqual(Number(await failed.ctx.s.db.value('SELECT count(*) FROM vision_answers')), 0);
        });
    } finally {
        await failed.close();
    }
    done();
})();
