'use strict';
/**
 * M6-1: one shared home summary (≤160) serves the served home HTML/OG/X, the
 * JSON-LD and the llms.txt summary; the default title leads with the tagline
 * and carries the brand suffix. The home route previously passed its own
 * explicit sentence while JSON-LD, llms and the layout fallback each used a
 * different copy.
 */
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { renderPage } = require('../server/render/layout');
const { DESCRIPTION, homeJsonLd } = require('../server/http/discovery');

const SHARED = 'OpenVibe.Vision reads images and checks pages. Local face detection and blur are open; identifying matches require separate consent for each purpose.';
const config = { baseUrl: 'https://openvibe.vision', images: { maxMb: 10 } };
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');

(async () => {
    const t = await boot();
    try {
        await check('the served home serves the shared summary and the suffixed tagline title', async () => {
            const res = await t.get('/');
            assert.strictEqual(res.status, 200);
            assert.strictEqual(titleOf(res.text), 'See with the best model for the job · OpenVibe.Vision');
            assert.ok(titleOf(res.text).length <= 60, 'home title fits 60');
            assert.strictEqual(metaOf(res.text, 'og:title'), titleOf(res.text));
            assert.strictEqual(metaOf(res.text, 'twitter:title'), titleOf(res.text));
            assert.strictEqual(metaOf(res.text, 'description'), SHARED);
            assert.strictEqual(metaOf(res.text, 'og:description'), SHARED);
            assert.strictEqual(metaOf(res.text, 'twitter:description'), SHARED);
            assert.ok(SHARED.length <= 160, `shared summary too long (${SHARED.length})`);
            assert.ok(res.text.includes(SHARED), 'JSON-LD carries the shared summary');
            assert.strictEqual(DESCRIPTION, SHARED);
            assert.ok(JSON.stringify(homeJsonLd(config)).includes(SHARED), 'homeJsonLd carries the shared summary');
        });

        await check('served llms.txt summary is the shared summary', async () => {
            const llms = await t.get('/llms.txt');
            assert.strictEqual(llms.status, 200);
            assert.ok(llms.text.includes(`> ${SHARED}`), 'llms.txt summary is the shared summary');
            assert.ok(llms.text.includes('## Command line'), 'llms.txt has a Command line section');
            assert.ok(llms.text.includes('vision.image.ask for POST /api/v1/ask and POST /api/v1/describe and GET /api/v1/answers/:id'), 'ask and full describe alias paths map to vision.image.ask');
            assert.ok(llms.text.includes('vision.text.read for POST /api/v1/ocr'), 'ocr route maps to vision.text.read');
            assert.ok(llms.text.includes('vision.model.compare for POST /api/v1/compare and POST /api/v1/ui-review'), 'compare and full ui-review alias paths map to vision.model.compare');
            assert.ok(llms.text.includes('vision.ui.check for POST /api/v1/ui-check and GET /api/v1/ui-checks/:id'), 'ui-check route and item path map to vision.ui.check');
            assert.ok(llms.text.includes('vision.face.cast.match for POST /api/v1/faces/cast/match'), 'face cast route maps to vision.face.cast.match');
            assert.ok(llms.text.includes('signed channel_id claim that must match the channel field in the request body'), 'signed cast claim must match the request body channel field');
            assert.ok(!llms.text.includes('must match the requested channel'), 'the request body field is named explicitly');
            assert.ok(!llms.text.includes('(alias /describe'), 'no bare alias path in llms.txt');
            assert.ok(!llms.text.includes(' and /ui-review'), 'no bare ui-review alias path in llms.txt');
            assert.ok(llms.text.includes("service scope limits are separate from Live's OCR scope"), 'service and Live scope limits are separate');
            assert.ok(llms.text.includes('svc:live holding vision.text.read may only use the private non-retaining /api/v1/ocr/ephemeral WebSocket'), 'Live OCR grant is socket-only in llms.txt');
            assert.ok(llms.text.includes('vision.image.review'), 'separately granted Live capability keeps its own route and scope');
            assert.ok(!/vision\.ask|vision\.ocr(?:,| )|vision\.compare(?:,| )/.test(llms.text), 'older POST scope names are gone');
            assert.ok(llms.text.includes(`curl -fsS "https://openvibe.vision/api/v1/models" | jq '{ai, local}'`));
            assert.ok(llms.text.includes(`curl -fsS "https://openvibe.vision/api/v1/benchmarks?task=ocr&limit=10" | jq '.count'`));
            assert.ok(llms.text.includes(`curl -fsS -H "Accept: text/markdown" "https://openvibe.vision/ask" | head -20`));
            assert.ok(llms.text.indexOf('## Command line') < llms.text.indexOf('## Optional'), 'command line comes before Optional');
        });

        await check('the layout fallback and discovery share one description constant', async () => {
            const { DEFAULT_DESCRIPTION } = require('../server/render/layout');
            assert.strictEqual(DEFAULT_DESCRIPTION, SHARED);
            assert.strictEqual(DESCRIPTION, DEFAULT_DESCRIPTION);
        });

        await check('layout defaults match the served home head', async () => {
            const html = String(renderPage({ config, index: true, viewer: { kind: 'anonymous' }, path: '/', body: '<p>x</p>' }));
            assert.strictEqual(titleOf(html), 'See with the best model for the job · OpenVibe.Vision');
            assert.strictEqual(metaOf(html, 'description'), SHARED);
        });
    } finally {
        await t.close?.();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
