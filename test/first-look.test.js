'use strict';
/**
 * The free first look (OpenVibe.Live #2163): POST /api/v1/review with first_look: true. A fake CLIP decides the
 * score (invented 2-d vectors, never a real picture) and the mock OpenVibe.AI is the fake paid reviewer.
 *
 *   off by default → unavailable, nothing spent; refused callers; ordinary → nothing sent, nothing kept but a count;
 *   doubtful → the ordinary review; one paid review per object in ten minutes (also after a restart); today's caps;
 *   the caller's dry run; CLIP out of reach → unavailable; the owner's numbers.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { VisionError } = require('../server/vision/service');
const { createFirstLook, scoreOf, DOUBTFUL } = require('../server/vision/first-look');
const configLib = require('../server/config');

(async () => {
    let picture = [1, 0];        // what the fake CLIP "sees": [1, 0] ordinary, [0, 1] doubtful
    let clipDown = false;
    const clip = {
        async text(q) { return DOUBTFUL.includes(q) ? [0, 1] : [1, 0]; },
        async image() { if (clipDown) throw new VisionError(503, 'vision.clip_unavailable', 'Private CLIP is unavailable'); return picture; },
    };
    const t = await boot({ clip });
    const staff = t.network.addUser('ops', { role: 'admin' });
    const png = await t.textImage('A DRAWN TEST CARD');
    const live = () => t.network.serviceToken({ sub: 'svc:live', cap: ['vision.image.review'] });
    const paid = () => t.aiServer.requests.filter((x) => x.path === '/v1/chat/completions').length;
    const look = (fields, bearer = live()) => t.get('/api/v1/review', { bearer, multipart: { fields: { first_look: 'true', object_type: 'live.preview', object_app: 'live', ...fields }, image: png } });
    const today = async () => (await t.ctx.s.db.maybe("SELECT * FROM vision_first_look_daily WHERE requester = 'service:live'")) || {};

    try {
        await check('the threshold is a cautious setting: 0.15 unless VISION_FIRST_LOOK_THRESHOLD says otherwise; off by default', () => {
            const c = configLib.load({ NODE_ENV: 'test' }).firstLook;
            assert.deepStrictEqual([c.on, c.threshold, c.dailySends, c.dailyUsd], [false, 0.15, 200, 0.5]);
            assert.strictEqual(configLib.load({ NODE_ENV: 'test', VISION_FIRST_LOOK_THRESHOLD: '0.4', VISION_FIRST_LOOK: '1' }).firstLook.threshold, 0.4);
            const texts = [{ doubtful: false, vector: [1, 0] }, { doubtful: true, vector: [0, 1] }];
            assert.ok(scoreOf([1, 0], texts) < 0.001 && scoreOf([0, 1], texts) > 0.999);
        });

        await check('switched off: unavailable, no CLIP count, no paid review', async () => {
            picture = [0, 1];
            const r = await look({ object_id: 'off-1' });
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual([r.json().first_look.outcome, r.json().first_look.reason, r.json().review], ['unavailable', 'off', undefined]);
            assert.strictEqual(paid(), 0);
            t.config.firstLook.on = true;
        });

        await check('refused callers: anonymous 401, a service without the capability 403, a person 403, no object 400', async () => {
            assert.strictEqual((await t.get('/api/v1/review', { multipart: { fields: { first_look: 'true', object_id: 'x' }, image: png } })).status, 401);
            const other = await look({ object_id: 'x' }, t.network.serviceToken({ sub: 'svc:live', cap: ['vision.text.read'] }));
            assert.deepStrictEqual([other.status, other.json().code], [403, 'capability.denied']);
            const person = await t.get('/api/v1/review', { as: staff, multipart: { fields: { first_look: 'true', object_id: 'x' }, image: png } });
            assert.deepStrictEqual([person.status, person.json().code], [403, 'vision.first_look_service_only']);
            const noObject = await look({});
            assert.deepStrictEqual([noObject.status, noObject.json().code], [400, 'vision.invalid']);
            const textOnly = await t.get('/api/v1/review', { bearer: live(), json: { first_look: true, object_id: 'x', text: 'a caption' } });
            assert.deepStrictEqual([textOnly.status, textOnly.json().code], [400, 'vision.invalid']);
            assert.strictEqual(paid(), 0);
        });

        await check('an ordinary picture: answered ordinary, nothing sent, nothing kept but a count', async () => {
            picture = [1, 0];
            const r = await look({ object_id: 'stream-ordinary-7', text: 'a cooking stream' });
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json().first_look.outcome, 'ordinary');
            assert.ok(r.json().first_look.score < 0.15);
            assert.strictEqual(r.json().first_look.cost_usd, 0);
            assert.strictEqual(paid(), 0);
            const dump = await t.dbDump();
            assert.ok(!dump.includes('stream-ordinary-7') && !dump.includes('cooking'), 'no object reference or text of an ordinary picture is stored');
            const row = await today();
            assert.deepStrictEqual([row.looked, row.ordinary, row.sent], [1, 1, 0]);
        });

        await check('a doubtful picture goes on to the paid review by itself', async () => {
            picture = [0, 1];
            t.aiServer.setText('{"sexual": true, "minor": false, "sex_acts": true, "reason": "a drawn test card marked as a sex act"}');
            const r = await look({ object_id: 'stream-9' });
            assert.strictEqual(r.status, 200, r.text);
            const b = r.json();
            assert.deepStrictEqual([b.first_look.outcome, b.category, b.action, b.public], ['reviewed', 'sex_acts', 'hide', false]);
            assert.ok(b.first_look.score >= 0.15 && b.first_look.cost_usd > 0);
            assert.strictEqual(paid(), 1);
            assert.strictEqual(b.review.object_id, 'stream-9');
            const row = await today();
            assert.deepStrictEqual([row.sent, row.sex_acts], [1, 1]);
            assert.ok(Number(row.cost_usd) > 0);
        });

        await check('one paid review per object in ten minutes, also after a restart', async () => {
            const again = await look({ object_id: 'stream-9' });
            assert.deepStrictEqual([again.json().first_look.outcome, again.json().first_look.reason], ['limited', 'object_recent']);
            const restarted = createFirstLook({ config: t.config, s: t.ctx.s, models: t.ctx.models, review: t.ctx.review, log: { warn() {} } });
            const image = { buffer: png, sha256: 'a'.repeat(64), mime: 'image/png', bytes: png.length };
            const out = await restarted.look({ requester: 'service:live', image, reviewArgs: { objectType: 'live.preview', objectId: 'stream-9', objectApp: 'live' } });
            assert.deepStrictEqual([out.first_look.outcome, out.first_look.reason], ['limited', 'object_recent']);
            assert.strictEqual(paid(), 1);
        });

        await check("the caller's dry run scores and counts, never sends", async () => {
            const r = await look({ object_id: 'stream-dry', send: 'false' });
            assert.strictEqual(r.json().first_look.outcome, 'doubtful');
            assert.strictEqual(paid(), 1);
        });

        await check("today's caps: no send above the daily count or the daily cost", async () => {
            t.config.firstLook.dailySends = 1;
            let r = await look({ object_id: 'stream-cap-1' });
            assert.deepStrictEqual([r.json().first_look.outcome, r.json().first_look.reason], ['limited', 'budget']);
            t.config.firstLook.dailySends = 200;
            t.config.firstLook.dailyUsd = 0.0001;
            r = await look({ object_id: 'stream-cap-2' });
            assert.deepStrictEqual([r.json().first_look.outcome, r.json().first_look.reason], ['limited', 'budget']);
            assert.strictEqual(paid(), 1);
            t.config.firstLook.dailyUsd = 0.5;
            t.aiServer.setText('{"sexual": false, "nudity": false, "minor": false, "sex_acts": false, "reason": "a drawn test card"}');
            r = await look({ object_id: 'stream-cap-1' });
            assert.deepStrictEqual([r.json().first_look.outcome, r.json().category], ['reviewed', 'fine']);
            assert.strictEqual(paid(), 2);
        });

        await check('CLIP out of reach: unavailable, nothing spent', async () => {
            clipDown = true;
            const r = await look({ object_id: 'stream-down' });
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual([r.json().first_look.outcome, r.json().first_look.reason, r.json().first_look.cost_usd], ['unavailable', 'clip_unavailable', 0]);
            assert.strictEqual(paid(), 2);
            clipDown = false;
        });

        await check("the owner's numbers: looked, sent on, by category, cost; staff only", async () => {
            const r = await t.get('/api/v1/review', { as: staff });
            assert.strictEqual(r.status, 200, r.text);
            const n = r.json().first_look;
            assert.deepStrictEqual([n.on, n.threshold], [true, 0.15]);
            const x = n.totals;
            assert.deepStrictEqual([x.looked, x.ordinary, x.doubtful, x.sent, x.limited, x.unavailable, x.fine, x.sex_acts, x.minor_sexual], [8, 1, 1, 2, 4, 1, 1, 1, 0]);
            assert.ok(x.cost_usd > 0);
            assert.deepStrictEqual(Object.keys(n.days[0]).sort(), ['cost_usd', 'day', 'doubtful', 'fine', 'limited', 'looked', 'minor_sexual', 'ordinary', 'requester', 'sent', 'sex_acts', 'unavailable']);
            assert.strictEqual((await t.get('/api/v1/review', { bearer: live() })).status, 403);
        });
    } finally {
        await t.close();
    }
    done();
})();
