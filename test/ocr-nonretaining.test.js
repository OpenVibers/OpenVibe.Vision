'use strict';
/**
 * Non-retaining OCR for periodic sampling (Live #1650): retain:false stores no vision_answers row (no text,
 * words or image metadata), publishes no result event, returns an ephemeral result with retained:false, and a
 * clean local pass with no text is a confirmed 201 blank; the default retained read still saves its row and
 * keeps its existing blank 502. Real OCR errors and a missing engine stay 502/503. Non-retaining OCR is
 * local-only: fallback+retain=false is refused (400 signed-in/service, 401 anonymous) before OCR, AI, store or
 * events; fallback with retained/default reads still runs AI and stores its row. /api/v1/ping advertises
 * capabilities.non_retaining_ocr.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { VisionError } = require('../server/vision/service');

const AI_CHAT = '/v1/chat/completions';

(async () => {
    const published = { result: [], alert: [] };
    const t = await boot({ eventPublisher: {
        result: async (req, out) => published.result.push({ path: req.path, id: out && out.id }),
        alert: async (req, out) => published.alert.push({ path: req.path, id: out && out.id }),
    } });
    const user = t.network.addUser('sampler');
    const png = await t.textImage('HELLO VISION');
    const jsonImage = `data:image/png;base64,${png.toString('base64')}`;
    const blank = await t.textImage('');
    const blankJson = `data:image/png;base64,${blank.toString('base64')}`;
    const countRows = async () => Number(await t.ctx.s.db.value('SELECT count(*) FROM vision_answers'));
    const aiChatCalls = () => t.aiServer.requests.filter((x) => x.path === AI_CHAT).length;
    const events = () => ({ result: published.result.length, alert: published.alert.length });
    // A non-Live service token keeps ordinary OCR coverage; svc:live is scoped to the ephemeral socket only.
    const service = t.network.serviceToken({ sub: 'svc:design', cap: ['vision.text.read'] });
    const callerMatrix = () => [
        { name: 'user', opts: { as: user }, reject: 400, rejectCode: 'vision.invalid_request' },
        { name: 'service', opts: { bearer: service }, reject: 400, rejectCode: 'vision.invalid_request' },
        { name: 'anonymous', opts: {}, reject: 401, rejectCode: 'token.required' },
    ];
    const directImage = { buffer: png, source: 'upload', sourceUrl: null, sha256: 'a'.repeat(64), mime: 'image/png', bytes: png.length };

    // Spy on the local reader so rejection-before-OCR and fallback decisions are deterministic.
    const realRecognize = t.ctx.ocr.recognize.bind(t.ctx.ocr);
    let outcome = 'real';
    let ocrCalls = 0;
    t.ctx.ocr.recognize = async (buffer, opts) => {
        ocrCalls += 1;
        if (outcome === 'text') return { ok: true, text: 'HELLO VISION', confidence: 92, words: [{ text: 'HELLO', conf: 92, x: 0, y: 0, w: 10, h: 10 }, { text: 'VISION', conf: 92, x: 12, y: 0, w: 10, h: 10 }], version: 'tesseract 5' };
        if (outcome === 'blank') return { ok: true, text: '', confidence: 0, words: [], version: 'tesseract 5' };
        if (outcome === 'failure') return { ok: false, code: 'vision.ocr_failed', detail: 'the local OCR engine could not read that image' };
        if (outcome === 'timeout') return { ok: false, code: 'vision.ocr_timeout', detail: 'the local OCR engine ran past its time limit' };
        return realRecognize(buffer, opts);
    };
    async function withOutcome(next, fn) {
        const prev = outcome;
        outcome = next;
        try { return await fn(); } finally { outcome = prev; }
    }

    try {
        await check('/api/v1/ping advertises non-retaining OCR while keeping ok and service', async () => {
            const r = await t.get('/api/v1/ping');
            assert.strictEqual(r.status, 200, r.text);
            const b = r.json();
            assert.strictEqual(b.ok, true);
            assert.strictEqual(b.service, t.config.service);
            assert.strictEqual(b.capabilities.non_retaining_ocr, true);
        });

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
            assert.strictEqual(t.aiServer.requests.filter((x) => x.path === AI_CHAT).length, 0);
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

        await check('fallback with retain:false is refused before OCR, AI, writes or events for user, service and anonymous callers', async () => {
            const callers = callerMatrix();
            const rowsBefore = await countRows();
            const eventsBefore = events();
            const aiBefore = aiChatCalls();
            const ocrBefore = ocrCalls;
            await withOutcome('text', async () => {
                for (const caller of callers) {
                    for (const state of ['text', 'blank', 'failure', 'timeout']) {
                        outcome = state;
                        const r = await t.get('/api/v1/ocr', { ...caller.opts, json: { image: jsonImage, fallback: true, retain: false } });
                        assert.strictEqual(r.status, caller.reject, `${caller.name} ${state}: ${r.text}`);
                        assert.match(r.headers.get('content-type') || '', /application\/problem\+json/);
                        const b = r.json();
                        assert.strictEqual(b.code, caller.rejectCode, `${caller.name} ${state}: ${b.code}`);
                        if (caller.reject === 400) {
                            assert.match(b.detail, /retain=false/);
                            assert.match(b.detail, /fallback/);
                            assert.match(b.detail, /stores/);
                        }
                    }
                }
            });
            for (const fallback of [true, '1', 'true']) {
                for (const retain of [false, 'false', 0, '0']) {
                    const r = await t.get('/api/v1/ocr', { as: user, json: { image: jsonImage, fallback, retain } });
                    assert.strictEqual(r.status, 400, `${String(fallback)}/${String(retain)}: ${r.text}`);
                    assert.strictEqual(r.json().code, 'vision.invalid_request');
                }
            }
            const mpUser = await t.get('/api/v1/ocr', { as: user, multipart: { fields: { fallback: '1', retain: 'false' }, image: png } });
            assert.strictEqual(mpUser.status, 400, mpUser.text);
            assert.strictEqual(mpUser.json().code, 'vision.invalid_request');
            const mpService = await t.get('/api/v1/ocr', { bearer: service, multipart: { fields: { fallback: 'true', retain: '0' }, image: png } });
            assert.strictEqual(mpService.status, 400, mpService.text);
            assert.strictEqual(mpService.json().code, 'vision.invalid_request');
            const mpAnon = await t.get('/api/v1/ocr', { multipart: { fields: { fallback: '1', retain: 'false' }, image: png } });
            assert.strictEqual(mpAnon.status, 401, mpAnon.text);
            assert.strictEqual(mpAnon.json().code, 'token.required');
            for (const [fallback, retain] of [[true, false], ['1', '0'], ['true', 'false']]) {
                await assert.rejects(
                    () => t.ctx.vision.ocr({ requester: `user:${user.subject}`, subject: user.subject, image: directImage, fallback, retain }),
                    (err) => err instanceof VisionError && err.status === 400 && err.code === 'vision.invalid_request' && /retain=false/.test(err.detail) && /fallback/.test(err.detail),
                );
            }
            assert.strictEqual(await countRows(), rowsBefore, 'no row was written');
            assert.deepStrictEqual(events(), eventsBefore, 'no result or alert event was published');
            assert.strictEqual(aiChatCalls(), aiBefore, 'no AI call was made');
            assert.strictEqual(ocrCalls, ocrBefore, 'local OCR did not run');
        });

        await check('local retain:false without fallback works for user, service and anonymous callers on text and blank', async () => {
            for (const caller of callerMatrix()) {
                for (const fallback of [false, undefined]) {
                    const rowsBefore = await countRows();
                    const eventsBefore = events();
                    const aiBefore = aiChatCalls();
                    const ocrBefore = ocrCalls;
                    const json = { image: jsonImage, retain: false };
                    if (fallback !== undefined) json.fallback = fallback;
                    const r = await t.get('/api/v1/ocr', { ...caller.opts, json });
                    assert.strictEqual(r.status, 201, `${caller.name} text ${String(fallback)}: ${r.text}`);
                    const b = r.json();
                    assert.match(b.text, /HELLO VISION/);
                    assert.strictEqual(b.retained, false);
                    assert.strictEqual(b.id, null);
                    assert.strictEqual(b.engine, 'local');
                    assert.strictEqual(b.model, 'tesseract');
                    assert.ok(Array.isArray(b.answer.words) && b.answer.words.some((w) => w.text === 'HELLO'));
                    assert.strictEqual(await countRows(), rowsBefore);
                    assert.deepStrictEqual(events(), eventsBefore);
                    assert.strictEqual(aiChatCalls(), aiBefore);
                    assert.strictEqual(ocrCalls, ocrBefore + 1);
                    const blankRowsBefore = await countRows();
                    const blankEvents = events();
                    const blankAiBefore = aiChatCalls();
                    const blankJsonBody = { image: blankJson, retain: false };
                    if (fallback !== undefined) blankJsonBody.fallback = fallback;
                    const blankR = await t.get('/api/v1/ocr', { ...caller.opts, json: blankJsonBody });
                    assert.strictEqual(blankR.status, 201, `${caller.name} blank ${String(fallback)}: ${blankR.text}`);
                    const bb = blankR.json();
                    assert.strictEqual(bb.text, '');
                    assert.strictEqual(bb.blank, true);
                    assert.strictEqual(bb.empty, true);
                    assert.strictEqual(bb.retained, false);
                    assert.strictEqual(bb.id, null);
                    assert.strictEqual(bb.engine, 'local');
                    assert.strictEqual(bb.confidence, 0);
                    assert.strictEqual(await countRows(), blankRowsBefore);
                    assert.deepStrictEqual(events(), blankEvents);
                    assert.strictEqual(aiChatCalls(), blankAiBefore);
                }
            }
        });

        await check('fallback with retain default/true keeps retained local and AI behavior; anonymous fallback still 401', async () => {
            for (const caller of callerMatrix().slice(0, 2)) {
                for (const retain of [undefined, true]) {
                    const rowsBefore = await countRows();
                    const aiBefore = aiChatCalls();
                    const resultsBefore = published.result.length;
                    const json = { image: jsonImage, fallback: '1' };
                    if (retain !== undefined) json.retain = retain;
                    const r = await t.get('/api/v1/ocr', { ...caller.opts, json });
                    assert.strictEqual(r.status, 201, `${caller.name} text retain=${String(retain)}: ${r.text}`);
                    const b = r.json();
                    assert.match(b.text, /HELLO VISION/);
                    assert.strictEqual(b.engine, 'local');
                    assert.notStrictEqual(b.retained, false);
                    assert.ok(typeof b.id === 'string' && b.id.startsWith('vis_'));
                    assert.strictEqual(await countRows(), rowsBefore + 1);
                    assert.strictEqual(aiChatCalls(), aiBefore, 'local text with fallback on does not call AI');
                    assert.strictEqual(published.result.length, resultsBefore + 1);
                }
            }
            for (const caller of callerMatrix().slice(0, 2)) {
                for (const retain of [undefined, true]) {
                    const rowsBefore = await countRows();
                    const aiBefore = aiChatCalls();
                    const resultsBefore = published.result.length;
                    const json = { image: blankJson, fallback: true };
                    if (retain !== undefined) json.retain = retain;
                    const r = await t.get('/api/v1/ocr', { ...caller.opts, json });
                    assert.strictEqual(r.status, 201, `${caller.name} blank retain=${String(retain)}: ${r.text}`);
                    const b = r.json();
                    assert.match(b.text, /HELLO VISION/);
                    assert.strictEqual(b.engine, 'ai');
                    assert.notStrictEqual(b.retained, false);
                    assert.ok(typeof b.id === 'string' && b.id.startsWith('vis_'));
                    assert.strictEqual(await countRows(), rowsBefore + 1);
                    assert.strictEqual(aiChatCalls(), aiBefore + 1);
                    assert.strictEqual(published.result.length, resultsBefore + 1);
                    const row = await t.ctx.s.db.maybe('SELECT subject, requester, text, model, provider FROM vision_answers WHERE id = $1', [b.id]);
                    assert.ok(row);
                    assert.match(row.text, /HELLO VISION/);
                    assert.strictEqual(row.model, 'mock-vision-one');
                    assert.strictEqual(row.provider, 'mock');
                    if (caller.name === 'user') assert.strictEqual(row.subject, user.subject);
                    else assert.strictEqual(row.subject, null);
                }
            }
            for (const retain of [undefined, true]) {
                const rowsBefore = await countRows();
                const eventsBefore = events();
                const aiBefore = aiChatCalls();
                const ocrBefore = ocrCalls;
                const json = { image: blankJson, fallback: true };
                if (retain !== undefined) json.retain = retain;
                const r = await t.get('/api/v1/ocr', { json });
                assert.strictEqual(r.status, 401, r.text);
                assert.strictEqual(r.json().code, 'token.required');
                assert.strictEqual(await countRows(), rowsBefore);
                assert.deepStrictEqual(events(), eventsBefore);
                assert.strictEqual(aiChatCalls(), aiBefore);
                assert.strictEqual(ocrCalls, ocrBefore);
            }
        });

        await check('fallback off with default retain keeps stored local text and blank 502 for all callers', async () => {
            for (const caller of callerMatrix()) {
                if (caller.name !== 'user') {
                    const rowsBefore = await countRows();
                    const resultsBefore = published.result.length;
                    const aiBefore = aiChatCalls();
                    const r = await t.get('/api/v1/ocr', { ...caller.opts, json: { image: jsonImage } });
                    assert.strictEqual(r.status, 201, `${caller.name} text: ${r.text}`);
                    const b = r.json();
                    assert.match(b.text, /HELLO VISION/);
                    assert.notStrictEqual(b.retained, false);
                    assert.ok(typeof b.id === 'string' && b.id.startsWith('vis_'));
                    assert.strictEqual(await countRows(), rowsBefore + 1);
                    assert.strictEqual(aiChatCalls(), aiBefore);
                    assert.strictEqual(published.result.length, resultsBefore + 1);
                }
                const rowsBefore = await countRows();
                const eventsBefore = events();
                const aiBefore = aiChatCalls();
                const blankR = await t.get('/api/v1/ocr', { ...caller.opts, json: { image: blankJson } });
                assert.strictEqual(blankR.status, 502, `${caller.name} blank: ${blankR.text}`);
                const bb = blankR.json();
                assert.strictEqual(bb.code, 'vision.ocr_failed');
                assert.match(bb.detail, /no local OCR text was found/i);
                assert.strictEqual(await countRows(), rowsBefore);
                assert.deepStrictEqual(events(), eventsBefore);
                assert.strictEqual(aiChatCalls(), aiBefore);
            }
        });
    } finally {
        outcome = 'real';
        await t.close();
    }

    const missing = await boot({ ocr: { recognize: async () => ({ ok: false, code: 'vision.ocr_unavailable', detail: 'the local OCR engine (tesseract) is not installed on this host' }), available: async () => null } });
    const missingUser = missing.network.addUser('missing-reader');
    const missingService = missing.network.serviceToken({ sub: 'svc:design', cap: ['vision.text.read'] });
    try {
        await check('a missing local engine with retain:false (no fallback) still answers 503; refused fallback wins first', async () => {
            const blank = await missing.textImage('X');
            const json = { image: `data:image/png;base64,${blank.toString('base64')}`, retain: false };
            for (const opts of [{ as: missingUser }, { bearer: missingService }, {}]) {
                const r = await missing.get('/api/v1/ocr', { ...opts, json });
                assert.strictEqual(r.status, 503, r.text);
                assert.strictEqual(r.json().code, 'vision.ocr_unavailable');
            }
            assert.strictEqual(Number(await missing.ctx.s.db.value('SELECT count(*) FROM vision_answers')), 0);
            assert.strictEqual(missing.aiServer.requests.filter((x) => x.path === AI_CHAT).length, 0);
            const refused = await missing.get('/api/v1/ocr', { as: missingUser, json: { ...json, fallback: true } });
            assert.strictEqual(refused.status, 400, refused.text);
            assert.strictEqual(refused.json().code, 'vision.invalid_request');
            assert.strictEqual(missing.aiServer.requests.filter((x) => x.path === AI_CHAT).length, 0);
        });
    } finally {
        await missing.close();
    }

    let failure = { code: 'vision.ocr_failed', detail: 'the local OCR engine could not read that image' };
    let failOcrCalls = 0;
    const failedPublished = { result: [], alert: [] };
    const failOcr = {
        recognize: async () => { failOcrCalls += 1; return { ok: false, ...failure }; },
        available: async () => 'tesseract',
    };
    const failed = await boot({ ocr: failOcr, eventPublisher: {
        result: async (req, out) => failedPublished.result.push({ path: req.path, id: out && out.id }),
        alert: async (req, out) => failedPublished.alert.push({ path: req.path, id: out && out.id }),
    } });
    const failedUser = failed.network.addUser('failed-reader');
    const failedService = failed.network.serviceToken({ sub: 'svc:design', cap: ['vision.text.read'] });
    const failedRows = async () => Number(await failed.ctx.s.db.value('SELECT count(*) FROM vision_answers'));
    const failedAiChats = () => failed.aiServer.requests.filter((x) => x.path === AI_CHAT).length;
    try {
        await check('OCR failure and timeout honor fallback on/off, retain false/default and caller rules; retained AI fallback stores its row', async () => {
            const png = await failed.textImage('X');
            const jsonImage = `data:image/png;base64,${png.toString('base64')}`;
            const callers = [
                { name: 'user', opts: { as: failedUser }, fallbackReject: 400, fallbackCode: 'vision.invalid_request' },
                { name: 'service', opts: { bearer: failedService }, fallbackReject: 400, fallbackCode: 'vision.invalid_request' },
                { name: 'anonymous', opts: {}, fallbackReject: 401, fallbackCode: 'token.required' },
            ];
            for (const mode of [
                { name: 'failure', result: { code: 'vision.ocr_failed', detail: 'the local OCR engine could not read that image' } },
                { name: 'timeout', result: { code: 'vision.ocr_timeout', detail: 'the local OCR engine ran past its time limit' } },
            ]) {
                failure = mode.result;
                for (const caller of callers) {
                    for (const retain of [false, true, undefined]) {
                        const rowsBefore = await failedRows();
                        const eventsBefore = { result: failedPublished.result.length, alert: failedPublished.alert.length };
                        const aiBefore = failedAiChats();
                        const ocrBefore = failOcrCalls;
                        const json = { image: jsonImage };
                        if (retain !== undefined) json.retain = retain;
                        const r = await failed.get('/api/v1/ocr', { ...caller.opts, json });
                        assert.strictEqual(r.status, 502, `${mode.name} ${caller.name} retain=${String(retain)}: ${r.text}`);
                        assert.strictEqual(r.json().code, mode.result.code);
                        assert.strictEqual(r.json().detail, mode.result.detail);
                        assert.strictEqual(await failedRows(), rowsBefore);
                        assert.deepStrictEqual({ result: failedPublished.result.length, alert: failedPublished.alert.length }, eventsBefore);
                        assert.strictEqual(failedAiChats(), aiBefore, 'no AI call without fallback');
                        assert.strictEqual(failOcrCalls, ocrBefore + 1, 'local OCR ran');
                    }
                    for (const retain of [false, 'false', 0]) {
                        const rowsBefore = await failedRows();
                        const eventsBefore = { result: failedPublished.result.length, alert: failedPublished.alert.length };
                        const aiBefore = failedAiChats();
                        const ocrBefore = failOcrCalls;
                        const r = await failed.get('/api/v1/ocr', { ...caller.opts, json: { image: jsonImage, fallback: true, retain } });
                        assert.strictEqual(r.status, caller.fallbackReject, `${mode.name} ${caller.name} fallback+${String(retain)}: ${r.text}`);
                        assert.strictEqual(r.json().code, caller.fallbackCode);
                        assert.strictEqual(await failedRows(), rowsBefore);
                        assert.deepStrictEqual({ result: failedPublished.result.length, alert: failedPublished.alert.length }, eventsBefore);
                        assert.strictEqual(failedAiChats(), aiBefore);
                        assert.strictEqual(failOcrCalls, ocrBefore, 'refused before local OCR');
                    }
                    for (const retain of [undefined, true]) {
                        const rowsBefore = await failedRows();
                        const eventsBefore = { result: failedPublished.result.length, alert: failedPublished.alert.length };
                        const aiBefore = failedAiChats();
                        const ocrBefore = failOcrCalls;
                        const json = { image: jsonImage, fallback: true };
                        if (retain !== undefined) json.retain = retain;
                        const r = await failed.get('/api/v1/ocr', { ...caller.opts, json });
                        if (caller.name === 'anonymous') {
                            assert.strictEqual(r.status, 401, `${mode.name} anonymous fallback: ${r.text}`);
                            assert.strictEqual(r.json().code, 'token.required');
                            assert.strictEqual(await failedRows(), rowsBefore);
                            assert.deepStrictEqual({ result: failedPublished.result.length, alert: failedPublished.alert.length }, eventsBefore);
                            assert.strictEqual(failedAiChats(), aiBefore);
                            assert.strictEqual(failOcrCalls, ocrBefore);
                        } else {
                            assert.strictEqual(r.status, 201, `${mode.name} ${caller.name} fallback retain=${String(retain)}: ${r.text}`);
                            const b = r.json();
                            assert.strictEqual(b.engine, 'ai');
                            assert.match(b.text, /HELLO VISION/);
                            assert.notStrictEqual(b.retained, false);
                            assert.ok(typeof b.id === 'string' && b.id.startsWith('vis_'));
                            assert.strictEqual(await failedRows(), rowsBefore + 1);
                            assert.strictEqual(failedAiChats(), aiBefore + 1);
                            assert.strictEqual(failOcrCalls, ocrBefore + 1);
                            assert.strictEqual(failedPublished.result.length, eventsBefore.result + 1);
                            const row = await failed.ctx.s.db.maybe('SELECT text, subject FROM vision_answers WHERE id = $1', [b.id]);
                            assert.ok(row);
                            assert.match(row.text, /HELLO VISION/);
                            assert.strictEqual(row.subject, caller.name === 'user' ? failedUser.subject : null);
                        }
                    }
                }
            }
        });
    } finally {
        await failed.close();
    }
    done();
})();
