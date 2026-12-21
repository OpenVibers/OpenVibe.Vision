'use strict';
/**
 * Live's vision.text.read grant is scoped to the private non-retaining OCR socket. Ordinary REST POST /api/v1/ocr
 * (retaining by default, retain=false, or paid AI fallback) and MCP vision.read_text refuse svc:live before image
 * load, OCR, AI, store or events, while other services, people and anonymous local OCR keep their existing behavior
 * and Live's vision.image.review capability stays unchanged. Also checks no /ask or MCP alias bypass and that
 * wrong-audience/missing/malformed auth behaves as before.
 */
const assert = require('assert');

const imagesModule = require('../server/vision/images');
const realLoadImage = imagesModule.loadImage;
let loadImageCalls = 0;
imagesModule.loadImage = async (opts) => {
    loadImageCalls += 1;
    return realLoadImage(opts);
};

const { boot, check, done } = require('./helpers/boot');

const AI_CHAT = '/v1/chat/completions';
const rpc = (method, params = {}, id = 1) => ({ jsonrpc: '2.0', id, method, params });

(async () => {
    const published = { result: [], alert: [] };
    const t = await boot({ eventPublisher: {
        result: async (req, out) => published.result.push({ path: req.path, id: out && out.id }),
        alert: async (req, out) => published.alert.push({ path: req.path, id: out && out.id }),
    } });

    const user = t.network.addUser('reader');
    const png = await t.textImage('HELLO VISION');
    const blank = await t.textImage('');
    const jsonImage = `data:image/png;base64,${png.toString('base64')}`;
    const blankJson = `data:image/png;base64,${blank.toString('base64')}`;
    const liveOcr = t.network.serviceToken({ sub: 'svc:live', cap: ['vision.text.read'] });
    const liveBoth = t.network.serviceToken({ sub: 'svc:live', cap: ['vision.image.review', 'vision.text.read'] });
    const liveReview = t.network.serviceToken({ sub: 'svc:live', cap: ['vision.image.review'] });
    const designOcr = t.network.serviceToken({ sub: 'svc:design', cap: ['vision.text.read'] });
    const communityOcr = t.network.serviceToken({ sub: 'svc:community', cap: ['vision.text.read'] });
    const wrongAudience = t.network.serviceToken({ sub: 'svc:live', cap: ['vision.text.read'], audience: 'openvibe.ai' });

    let ocrOutcome = 'text';
    const realRecognize = t.ctx.ocr.recognize.bind(t.ctx.ocr);
    let ocrCalls = 0;
    t.ctx.ocr.recognize = async (buffer, opts) => {
        ocrCalls += 1;
        if (ocrOutcome === 'text') return { ok: true, text: 'HELLO VISION', confidence: 92, words: [{ text: 'HELLO', conf: 92, x: 0, y: 0, w: 10, h: 10 }], version: 'tesseract 5' };
        if (ocrOutcome === 'blank') return { ok: true, text: '', confidence: 0, words: [], version: 'tesseract 5' };
        return realRecognize(buffer, opts);
    };

    const realVisionOcr = t.ctx.vision.ocr.bind(t.ctx.vision);
    let visionOcrCalls = 0;
    t.ctx.vision.ocr = async (args) => {
        visionOcrCalls += 1;
        return realVisionOcr(args);
    };

    const countRows = async () => Number(await t.ctx.s.db.value('SELECT count(*) FROM vision_answers'));
    const aiChats = () => t.aiServer.requests.filter((x) => x.path === AI_CHAT).length;
    const snapshot = async () => ({
        rows: await countRows(),
        resultEvents: published.result.length,
        alertEvents: published.alert.length,
        ocrCalls, visionOcrCalls, aiChats: aiChats(), loadImageCalls,
    });
    const assertUnchanged = async (before, label) => {
        const after = await snapshot();
        assert.deepStrictEqual(after, before, `${label}: no store row, result/alert event, OCR, vision.ocr, AI call or image load`);
    };

    try {
        await check('svc:live with vision.text.read is refused ordinary OCR REST before image load, OCR, AI, store or event', async () => {
            const before = await snapshot();
            ocrOutcome = 'text';
            const requests = [
                ['JSON retained default', liveOcr, { json: { image: jsonImage } }],
                ['JSON retain:false', liveOcr, { json: { image: jsonImage, retain: false } }],
                ['JSON URL retained', liveOcr, { json: { image_url: `${t.images.url}/image.png` } }],
                ['multipart retained default', liveOcr, { multipart: { image: png } }],
                ['multipart retain:false', liveOcr, { multipart: { fields: { retain: 'false' }, image: png } }],
                ['combined Live token JSON retained', liveBoth, { json: { image: jsonImage } }],
                ['combined Live token multipart', liveBoth, { multipart: { image: png } }],
            ];
            for (const [label, bearer, opts] of requests) {
                const attemptBefore = await snapshot();
                const r = await t.get('/api/v1/ocr', { bearer, ...opts });
                assert.strictEqual(r.status, 403, `${label}: ${r.text}`);
                assert.match(r.headers.get('content-type') || '', /application\/problem\+json/, label);
                const b = r.json();
                assert.strictEqual(b.code, 'capability.denied', label);
                assert.match(b.detail, /non-retaining OCR socket/, label);
                assert.match(b.detail, /svc:live/, label);
                await assertUnchanged(attemptBefore, label);
            }
            ocrOutcome = 'blank';
            for (const [label, bearer, opts] of [
                ['JSON fallback:true paid path', liveOcr, { json: { image: blankJson, fallback: true } }],
                ['JSON fallback:true retain:false', liveOcr, { json: { image: blankJson, fallback: true, retain: false } }],
                ['multipart fallback:true paid path', liveOcr, { multipart: { fields: { fallback: 'true' }, image: blank } }],
                ['combined Live token fallback:true', liveBoth, { json: { image: blankJson, fallback: true } }],
            ]) {
                const attemptBefore = await snapshot();
                const r = await t.get('/api/v1/ocr', { bearer, ...opts });
                assert.strictEqual(r.status, 403, `${label}: ${r.text}`);
                assert.strictEqual(r.json().code, 'capability.denied', label);
                assert.match(r.json().detail, /non-retaining OCR socket/, label);
                await assertUnchanged(attemptBefore, label);
            }
            await assertUnchanged(before, 'Live ordinary OCR denial');

            const noCap = t.network.serviceToken({ sub: 'svc:live', cap: ['vision.image.review'] });
            const noCapBefore = await snapshot();
            const denied = await t.get('/api/v1/ocr', { bearer: noCap, json: { image: jsonImage } });
            assert.strictEqual(denied.status, 403, denied.text);
            assert.strictEqual(denied.json().code, 'capability.denied');
            assert.match(denied.json().detail, /vision\.text\.read not granted/);
            await assertUnchanged(noCapBefore, 'Live without vision.text.read');
            await assertUnchanged(before, 'Live ordinary OCR denial');
            ocrOutcome = 'text';
        });

        await check('svc:live with vision.text.read is refused MCP vision.read_text without loading the image or calling vision.ocr', async () => {
            const before = await snapshot();
            for (const [label, bearer] of [['Live ocr', liveOcr], ['Live image-review+ocr', liveBoth]]) {
                const attemptBefore = await snapshot();
                const r = await t.get('/mcp', { bearer, json: rpc('tools/call', { name: 'vision.read_text', arguments: { image: jsonImage } }) });
                assert.strictEqual(r.status, 200, `${label}: ${r.text}`);
                const result = r.json().result;
                assert.strictEqual(result.isError, true, label);
                assert.match(result.content[0].text, /non-retaining OCR socket/, label);
                assert.match(result.content[0].text, /svc:live/, label);
                assert.strictEqual(result.structuredContent, undefined, label);
                await assertUnchanged(attemptBefore, label);
            }
            await assertUnchanged(before, 'Live MCP vision.read_text denial');

            const askBefore = await snapshot();
            const ask = await t.get('/mcp', { bearer: liveOcr, json: rpc('tools/call', { name: 'vision.ask_image', arguments: { question: 'What does it say?', image: jsonImage } }) });
            assert.strictEqual(ask.status, 200, ask.text);
            assert.strictEqual(ask.json().result.isError, true);
            assert.match(ask.json().result.content[0].text, /vision\.image\.ask not granted/);
            await assertUnchanged(askBefore, 'Live MCP ask_image alias');
            await assertUnchanged(before, 'Live MCP denial');
        });

        await check('other services with vision.text.read keep ordinary OCR REST and MCP vision.read_text', async () => {
            for (const [label, bearer] of [['design', designOcr], ['community', communityOcr]]) {
                ocrOutcome = 'text';
                let rowsBefore = await countRows();
                let resultsBefore = published.result.length;
                let before = await snapshot();
                let r = await t.get('/api/v1/ocr', { bearer, json: { image: jsonImage } });
                assert.strictEqual(r.status, 201, `${label} REST: ${r.text}`);
                assert.match(r.json().text, /HELLO VISION/);
                assert.ok(typeof r.json().id === 'string' && r.json().id.startsWith('vis_'));
                assert.deepStrictEqual({
                    rows: await countRows() - rowsBefore, results: published.result.length - resultsBefore,
                    ocrCalls: ocrCalls - before.ocrCalls, visionOcrCalls: visionOcrCalls - before.visionOcrCalls,
                    aiChats: aiChats() - before.aiChats, loadImageCalls: loadImageCalls - before.loadImageCalls,
                }, { rows: 1, results: 1, ocrCalls: 1, visionOcrCalls: 1, aiChats: 0, loadImageCalls: 1 }, label);

                rowsBefore = await countRows();
                resultsBefore = published.result.length;
                before = await snapshot();
                r = await t.get('/mcp', { bearer, json: rpc('tools/call', { name: 'vision.read_text', arguments: { image: jsonImage } }) });
                assert.strictEqual(r.status, 200, `${label} MCP: ${r.text}`);
                assert.strictEqual(r.json().result.isError, false, `${label} MCP: ${r.text}`);
                assert.match(r.json().result.content[0].text, /HELLO VISION/);
                assert.deepStrictEqual({
                    rows: await countRows() - rowsBefore, results: published.result.length - resultsBefore,
                    ocrCalls: ocrCalls - before.ocrCalls, visionOcrCalls: visionOcrCalls - before.visionOcrCalls,
                    aiChats: aiChats() - before.aiChats, loadImageCalls: loadImageCalls - before.loadImageCalls,
                }, { rows: 1, results: 1, ocrCalls: 1, visionOcrCalls: 1, aiChats: 0, loadImageCalls: 1 }, `${label} MCP`);
            }

            ocrOutcome = 'text';
            let rowsBefore = await countRows();
            let eventsBefore = published.result.length + published.alert.length;
            let before = await snapshot();
            let r = await t.get('/api/v1/ocr', { bearer: designOcr, multipart: { fields: { retain: 'false' }, image: png } });
            assert.strictEqual(r.status, 201, r.text);
            assert.deepStrictEqual([r.json().retained, r.json().id], [false, null]);
            assert.strictEqual(await countRows(), rowsBefore);
            assert.strictEqual(published.result.length + published.alert.length, eventsBefore);
            assert.strictEqual(ocrCalls, before.ocrCalls + 1);

            ocrOutcome = 'blank';
            rowsBefore = await countRows();
            const resultsBefore = published.result.length;
            const alertsBefore = published.alert.length;
            before = await snapshot();
            r = await t.get('/api/v1/ocr', { bearer: designOcr, json: { image: blankJson, fallback: true } });
            assert.strictEqual(r.status, 201, r.text);
            assert.strictEqual(r.json().engine, 'ai');
            assert.match(r.json().text, /HELLO VISION/);
            assert.strictEqual(await countRows(), rowsBefore + 1);
            assert.strictEqual(published.result.length, resultsBefore + 1);
            assert.strictEqual(published.alert.length, alertsBefore + 1);
            assert.strictEqual(aiChats(), before.aiChats + 1);
            ocrOutcome = 'text';
        });

        await check('people, sessions, anonymous callers and Live image review stay unchanged', async () => {
            ocrOutcome = 'text';
            let rowsBefore = await countRows();
            let resultsBefore = published.result.length;
            let r = await t.get('/api/v1/ocr', { json: { image: jsonImage } });
            assert.strictEqual(r.status, 201, r.text);
            assert.match(r.json().text, /HELLO VISION/);
            assert.strictEqual(await countRows(), rowsBefore + 1);
            assert.strictEqual(published.result.length, resultsBefore + 1);
            const anonRow = await t.ctx.s.db.maybe('SELECT subject, requester FROM vision_answers WHERE id = $1', [r.json().id]);
            assert.deepStrictEqual([anonRow.subject, anonRow.requester], [null, 'anonymous']);

            rowsBefore = await countRows();
            r = await t.get('/api/v1/ocr', { as: user, json: { image: jsonImage } });
            assert.strictEqual(r.status, 201, r.text);
            assert.strictEqual(await countRows(), rowsBefore + 1);
            const sessionRow = await t.ctx.s.db.maybe('SELECT subject, requester FROM vision_answers WHERE id = $1', [r.json().id]);
            assert.deepStrictEqual([sessionRow.subject, sessionRow.requester], [user.subject, `user:${user.subject}`]);

            ocrOutcome = 'blank';
            let aiBefore = aiChats();
            rowsBefore = await countRows();
            r = await t.get('/api/v1/ocr', { bearer: t.network.userToken(user), json: { image: blankJson, fallback: true } });
            assert.strictEqual(r.status, 201, r.text);
            assert.strictEqual(r.json().engine, 'ai');
            assert.strictEqual(await countRows(), rowsBefore + 1);
            assert.strictEqual(aiChats(), aiBefore + 1);

            ocrOutcome = 'text';
            aiBefore = aiChats();
            const before = await snapshot();
            r = await t.get('/api/v1/ocr', { json: { image: blankJson, fallback: true } });
            assert.strictEqual(r.status, 401, r.text);
            assert.strictEqual(r.json().code, 'token.required');
            assert.strictEqual(aiChats(), aiBefore);
            await assertUnchanged(before, 'anonymous fallback refusal');
            ocrOutcome = 'text';

            r = await t.get('/api/v1/review', { bearer: liveReview, json: { text: 'A harmless grocery receipt.', object_type: 'live.clip', object_id: 'live-scope-check' } });
            assert.strictEqual(r.status, 201, r.text);
            assert.strictEqual(r.json().category, 'fine');
            r = await t.get('/api/v1/review', { bearer: liveBoth, json: { text: 'A harmless grocery receipt.', object_type: 'live.clip', object_id: 'live-scope-check-2' } });
            assert.strictEqual(r.status, 201, r.text);
            assert.strictEqual(r.json().category, 'fine');

            r = await t.get('/mcp', { json: rpc('tools/call', { name: 'vision.read_text', arguments: { image: jsonImage } }) });
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json().result.isError, false, r.text);
            assert.match(r.json().result.content[0].text, /HELLO VISION/);
        });

        await check('no /ask or /describe alias bypass and wrong-audience/malformed/missing auth stay as before', async () => {
            const before = await snapshot();
            for (const path of ['/api/v1/ask', '/api/v1/describe']) {
                const r = await t.get(path, { bearer: liveOcr, json: { question: 'What does it say?', image: jsonImage } });
                assert.strictEqual(r.status, 403, `${path}: ${r.text}`);
                assert.strictEqual(r.json().code, 'capability.denied', path);
                assert.match(r.json().detail, /vision\.image\.ask not granted/, path);
            }
            await assertUnchanged(before, 'Live /ask and /describe aliases');

            const wrongAudResult = await t.get('/api/v1/ocr', { bearer: wrongAudience, json: { image: jsonImage } });
            assert.strictEqual(wrongAudResult.status, 401, wrongAudResult.text);
            assert.match(wrongAudResult.json().code || '', /^token\./);
            const malformed = await t.get('/api/v1/ocr', { bearer: 'not-a-token', json: { image: jsonImage } });
            assert.strictEqual(malformed.status, 401, malformed.text);
            assert.match(malformed.json().code || '', /^token\./);
            const missing = await t.get('/api/v1/ocr', { json: { image: jsonImage, fallback: true } });
            assert.strictEqual(missing.status, 401, missing.text);
            assert.strictEqual(missing.json().code, 'token.required');
            await assertUnchanged(before, 'wrong-audience/malformed/missing auth');
        });
    } finally {
        ocrOutcome = 'real';
        await t.close();
    }
    done();
})();
