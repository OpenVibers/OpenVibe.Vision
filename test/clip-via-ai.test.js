'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { createLocalModels } = require('../server/vision/local-models');
const { createAi } = require('../server/vision/ai');
const { load } = require('../server/config');
const MODEL = 'local/clip-vit-b-32';
const vector = (a, b, c) => [a, b, c, ...Array(509).fill(0)];
const reply = (v) => ({ model: MODEL, data: [{ index: 0, embedding: v }],
    x_openvibe: { provider: 'local', cost_usd: 0, privacy: { label: 'private', retention: 'none', training: false } } });

(async () => {
    const asked = [];
    const ai = { enabled: true, call: async (method, path, body) => {
        asked.push({ method, path, body });
        return reply(body.input[0].image ? vector(0, 3, 4) : vector(3, 4, 0));
    } };
    const config = { models: { dir: '/nonexistent', clipViaAi: true, clipModel: 'elsewhere/override-ignored' } };
    const m = createLocalModels({ config, ai });
    assert.strictEqual(m.clipReady(), true, 'ready without weights on this host');
    const clip = await m.clip();
    assert.deepStrictEqual(await clip.text('a red car'), vector(0.6, 0.8, 0));
    // A big picture travels small: the shortest side 224, a JPEG well under Bot's 400 KB command.
    const big = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: { r: 200, g: 30, b: 30 } } }).png().toBuffer();
    assert.deepStrictEqual(await clip.image(big), vector(0, 0.6, 0.8));
    assert.deepStrictEqual(asked.map((a) => [a.method, a.path, a.body.model]), [['POST', '/v1/embeddings', MODEL], ['POST', '/v1/embeddings', MODEL]]);
    assert.deepStrictEqual(asked[0].body.input, [{ text: 'a red car' }]);
    const sent = Buffer.from(asked[1].body.input[0].image, 'base64');
    const meta = await sharp(sent).metadata();
    assert.deepStrictEqual([meta.format, Math.min(meta.width, meta.height)], ['jpeg', 224], 'shortest side 224, JPEG');
    assert.ok(sent.length < 100 * 1024, `small (${sent.length} bytes)`);

    const safe = reply(vector(1, 0, 0));
    for (const result of [
        null, { data: [] }, { ...safe, model: 'clip-vit-b-32' },
        { ...safe, data: [{ index: 1, embedding: vector(1, 0, 0) }] },
        { ...safe, data: [{ index: 0, embedding: [1] }] },
        { ...safe, data: [{ index: 0, embedding: vector(null, 0, 0) }] },
        { ...safe, data: [{ index: 0, embedding: vector(0, 0, 0) }] },
        { ...safe, x_openvibe: { ...safe.x_openvibe, provider: 'shared' } },
        { ...safe, x_openvibe: { ...safe.x_openvibe, cost_usd: 1 } },
        { ...safe, x_openvibe: { ...safe.x_openvibe, privacy: { label: 'private', training: false } } },
        { ...safe, x_openvibe: { ...safe.x_openvibe, privacy: { label: 'private', retention: 'limited', training: false } } },
    ]) {
        const bad = createLocalModels({ config, ai: { enabled: true, call: async () => result } });
        await assert.rejects((await bad.clip()).text('x'), (e) => e.code === 'vision.clip_unavailable');
    }
    const noAi = createLocalModels({ config, ai: { enabled: false } });
    assert.equal(noAi.clipReady(), false);
    await assert.rejects(noAi.clip(), (e) => e.code === 'vision.clip_unavailable');
    assert.equal(createLocalModels({ config: { models: { dir: '/nonexistent', clipViaAi: false } }, ai }).clipReady(), false);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-clip-fixture-'));
    try {
        const onnx = path.join(dir, 'clip/onnx');
        fs.mkdirSync(onnx, { recursive: true });
        for (const file of ['text_model_quantized.onnx', 'vision_model_quantized.onnx']) fs.writeFileSync(path.join(onnx, file), '');
        assert.equal(createLocalModels({ config: { models: { dir, clipViaAi: false } }, ai }).clipReady(), true, 'off still checks local weights');
        const off = createLocalModels({ config: { models: { dir, clipViaAi: false } }, ai,
            clip: { text: async () => vector(1, 0, 0) } });
        assert.deepEqual(await (await off.clip()).text('local'), vector(1, 0, 0));
        const failed = createLocalModels({ config: { models: { dir, clipViaAi: true } }, ai: {
            enabled: true, call: async () => { throw new Error('upstream-private-payload'); },
        } });
        await assert.rejects((await failed.clip()).text('secret'), (e) => e.code === 'vision.clip_unavailable' && !e.message.includes('payload'));
        assert.equal(asked.length, 2, 'off does not call AI, and the enabled path never changes backend on error');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }

    const traffic = [];
    const server = http.createServer((req, res) => {
        traffic.push(req.url);
        req.resume();
        if (req.url === '/oauth/token') return res.writeHead(200, { 'content-type': 'application/json' }).end('{"access_token":"fixture","expires_in":600}');
        if (req.url === '/v1/embeddings') return res.writeHead(307, { location: '/other-provider' }).end();
        return res.writeHead(500).end();
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    try {
        const url = 'http://127.0.0.1:' + server.address().port;
        const env = { NODE_ENV: 'test', OV_NETWORK_INTERNAL_URL: url, OV_AI_URL: url,
            OV_OAUTH_CLIENT_SECRET: 'test-secret', VISION_CLIP_VIA_AI: '1' };
        const loaded = load(env);
        assert.equal(loaded.models.clipViaAi, true);
        assert.equal(load({ NODE_ENV: 'test' }).models.clipViaAi, false);
        const local = createLocalModels({ config: loaded, ai: createAi({ config: loaded }) });
        await assert.rejects((await local.clip()).image(big), (e) => e.code === 'vision.clip_unavailable');
        assert.deepEqual(traffic, ['/oauth/token', '/v1/embeddings'], 'image and service token are not forwarded to redirect targets');
        const external = load({ ...env, OV_AI_URL: 'https://third-party.example/' });
        const noSend = createLocalModels({ config: external, ai: createAi({ config: external, fetchImpl: () => assert.fail('no external destination') }) });
        await assert.rejects((await noSend.clip()).text('secret'), (e) => e.code === 'vision.clip_unavailable');
    } finally { server.closeAllConnections(); server.close(); }
    console.log('clip-via-ai: opt-in, exact private provenance, local off path and no redirect/fallback verified');
})().catch((e) => { console.error(e); process.exit(1); });
