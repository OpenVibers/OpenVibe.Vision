'use strict';
// Vision's CLIP as an OpenAI-compatible embeddings server (plan 3.3b): texts and images in, one vector each in the order
// given, the model's name on /v1/models; a wrong model, a bad item or too big an image is a 400 naming it; a model that
// fails is a 503. The CLIP itself is a stand-in here (the weights are an operator download).
const assert = require('assert');
const { createClipServer, MAX_IMAGE_BYTES } = require('../server/vision/clip-server');

(async () => {
    const seen = [];
    const warnings = [];
    const fake = { text: async (q) => { seen.push(['text', q]); return [1, 0, 0]; }, image: async (b) => { seen.push(['image', b.length]); return [0, 1, 0]; } };
    let broken = false;
    const server = createClipServer({ clip: async () => { if (broken) throw new Error('private fixture data'); return fake; }, log: { warn(...args) { warnings.push(args.join(' ')); } } });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async (body) => { const r = await fetch(`${base}/v1/embeddings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, cache: r.headers.get('cache-control'), json: await r.json() }; };
    try {
        const models = await (await fetch(`${base}/v1/models`)).json();
        assert.deepStrictEqual(models.data.map((m) => m.id), ['clip-vit-b-32']);

        const png = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
        const ok = await post({ model: 'clip-vit-b-32', input: ['a red car', { image: `data:image/png;base64,${png}` }, { text: 'a dog' }] });
        assert.strictEqual(ok.status, 200);
        assert.strictEqual(ok.cache, 'no-store');
        assert.deepStrictEqual(ok.json.data.map((d) => [d.index, d.embedding]), [[0, [1, 0, 0]], [1, [0, 1, 0]], [2, [1, 0, 0]]], 'one vector per item, in order');
        assert.deepStrictEqual(seen, [['text', 'a red car'], ['image', 8], ['text', 'a dog']]);
        assert.strictEqual(ok.json.model, 'clip-vit-b-32');

        assert.match((await post({ model: 'nomic-embed-text', input: ['x'] })).json.error.message, /answers clip-vit-b-32/);
        assert.match((await post({ input: [{ video: 'x' }] })).json.error.message, /^input\[0\]: an item is a text/);
        assert.match((await post({ input: [{ image: 'not base64!' }] })).json.error.message, /is base64/);
        const big = Buffer.alloc(MAX_IMAGE_BYTES + 1).toString('base64');
        assert.match((await post({ input: [{ image: big }] })).json.error.message, /an image is 1 byte to 2 MB/);
        assert.strictEqual((await post({ input: [] })).status, 400);
        broken = true;
        const failed = await post({ input: ['x'] });
        assert.strictEqual(failed.status, 503);
        assert.strictEqual(failed.cache, 'no-store');
        assert.strictEqual(failed.json.error.message, 'the model failed');
        assert.deepStrictEqual(warnings, ['[clip-server] embedding failed']);
        broken = false;
        assert.strictEqual((await post({ input: ['again'] })).status, 200, 'a failure does not block the line');
        console.log('clip-server: texts and images in, one vector each, errors named');
    } finally { server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
