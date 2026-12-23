'use strict';
/**
 * A compare's task and its stored samples agree (plan 233, "typed vision operations and their storage must agree").
 * vision.compare-request@1 names six compare tasks and vision_compare_samples accepts only those. A task outside the
 * contract (meal, plant, …) is refused before any engine runs, so no AI run is spent; it is never saved under "ask",
 * and samples an older release saved under "ask" for such a compare stay out of the ask benchmark.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const contracts = require('openvibe-contracts');

(async () => {
    const t = await boot();
    const user = t.network.addUser('ana');
    const png = await t.textImage('TOTAL 5.50');
    const db = t.ctx.s.db;
    const aiRuns = () => t.aiServer.requests.filter((x) => x.path === '/v1/chat/completions').length;
    const rows = async () => Number((await db.one('SELECT COUNT(*)::int AS n FROM vision_compare_samples')).n)
        + Number((await db.one('SELECT COUNT(*)::int AS n FROM vision_answers')).n);
    try {
        await check('the API refuses a compare task outside the contract before any AI run, and saves nothing', async () => {
            const before = aiRuns(); const saved = await rows();
            const r = await t.get('/api/v1/compare', { as: user, multipart: { fields: { task: 'meal', models: ['mock:one'] }, image: png } });
            assert.strictEqual(r.status, 400, r.text);
            assert.strictEqual(r.json().code, 'vision.invalid_task');
            assert.strictEqual(aiRuns(), before, 'no AI run was made');
            assert.strictEqual(await rows(), saved, 'no answer or sample was saved');
        });

        await check('the compare page refuses it the same way', async () => {
            const before = aiRuns(); const saved = await rows();
            const r = await t.get('/compare', { as: user, multipart: { fields: { task: 'plant', models: ['mock:one'] }, image: png } });
            assert.strictEqual(r.status, 400, r.text);
            assert.match(r.text, /compare needs ask, describe, identify, count, translate or ocr/);
            assert.strictEqual(aiRuns(), before);
            assert.strictEqual(await rows(), saved);
        });

        await check('every contract task is saved under its own name, never relabelled', async () => {
            for (const task of contracts.schema('vision.compare-request@1').properties.task.enum) {
                const r = await t.get('/api/v1/compare', { as: user, multipart: { fields: { task, models: ['mock:one'] }, image: png } });
                assert.strictEqual(r.status, 201, `${task}: ${r.text}`);
                const got = await db.many('SELECT DISTINCT task FROM vision_compare_samples WHERE answer_id = $1', [r.json().answer.id]);
                assert.deepStrictEqual(got.map((x) => x.task), [task]);
            }
        });

        await check('the store refuses a non-compare task instead of saving it as ask', async () => {
            const saved = await rows();
            await assert.rejects(t.ctx.store.saveCompare({ requester: 'anonymous', task: 'landmark',
                image: { source: 'upload', sha256: 'a'.repeat(64), mime: 'image/png', bytes: 10 },
                samples: [{ engine: 'ai', model: 'x', provider: 'mock', ok: true, text: 'hi', costUsd: 0.1, ms: 5 }] }), /compare task/);
            assert.strictEqual(await rows(), saved);
        });

        await check('samples an older release saved as ask for a meal compare stay out of the ask benchmark', async () => {
            const answerId = t.ctx.s.newId('vis');
            await db.exec(`INSERT INTO vision_answers (id, requester, task, source, image_sha256, image_mime, image_bytes, answer)
                VALUES ($1, 'anonymous', 'meal', 'upload', $2, 'image/png', 10, '{}'::jsonb)`, [answerId, 'b'.repeat(64)]);
            await db.exec(`INSERT INTO vision_compare_samples (id, answer_id, task, engine, model, provider, ok, cost_usd, latency_ms)
                VALUES ($1, $2, 'ask', 'ai', 'legacy-meal-model', 'mock', true, 0.5, 9)`, [t.ctx.s.newId('vcm'), answerId]);
            const b = await t.get('/api/v1/benchmarks?task=ask');
            assert.strictEqual(b.status, 200, b.text);
            assert.ok(b.json().benchmarks.length >= 1, 'real ask samples still count');
            assert.ok(!b.text.includes('legacy-meal-model'), b.text);
            assert.ok(!(await t.get('/api/v1/benchmarks')).text.includes('legacy-meal-model'));
        });
    } finally {
        await t.close();
    }
    done();
})();
