'use strict';
// Plan 3.3b (12-11): with VISION_CLIP_VIA_AI=1 Vision never loads CLIP: a text and an image go to OpenVibe.AI's
// /v1/embeddings as clip-vit-b-32 ({text} and {image: base64}), and the vector comes back unit length. Without it (or
// without AI) the local weights decide, as before.
const assert = require('assert');
const { createLocalModels } = require('../server/vision/local-models');

(async () => {
    const asked = [];
    const ai = { enabled: true, call: async (method, path, body) => { asked.push({ method, path, body }); return { data: [{ embedding: body.input[0].image ? [0, 3, 4] : [3, 4, 0] }] }; } };
    const config = { models: { dir: '/nonexistent', clipViaAi: true, clipModel: 'clip-vit-b-32' } };
    const m = createLocalModels({ config, ai });
    assert.strictEqual(m.clipReady(), true, 'ready without weights on this host');
    const clip = await m.clip();
    assert.deepStrictEqual(await clip.text('a red car'), [0.6, 0.8, 0]);
    assert.deepStrictEqual(await clip.image(Buffer.from('png-bytes')), [0, 0.6, 0.8]);
    assert.deepStrictEqual(asked.map((a) => [a.method, a.path, a.body.model]), [['POST', '/v1/embeddings', 'clip-vit-b-32'], ['POST', '/v1/embeddings', 'clip-vit-b-32']]);
    assert.deepStrictEqual(asked[0].body.input, [{ text: 'a red car' }]);
    assert.deepStrictEqual(asked[1].body.input, [{ image: Buffer.from('png-bytes').toString('base64') }]);

    // An empty answer is a clear 503, not a crash.
    const empty = createLocalModels({ config, ai: { enabled: true, call: async () => ({ data: [] }) } });
    await assert.rejects((await empty.clip()).text('x'), (e) => e.code === 'vision.clip_unavailable');

    // Off, or AI not configured: the local weights decide (none here, so not ready).
    assert.strictEqual(createLocalModels({ config: { models: { dir: '/nonexistent', clipViaAi: false } }, ai }).clipReady(), false);
    assert.strictEqual(createLocalModels({ config, ai: { enabled: false } }).clipReady(), false);
    console.log('clip-via-ai: CLIP through OpenVibe.AI, never loaded on this host');
})().catch((e) => { console.error(e); process.exit(1); });
