'use strict';
/**
 * Vision's CLIP as an OpenAI-compatible embeddings server (plan 3.3b, 12-11): the model runs on the shared node, never on
 * production (rule 11-17: models via Link on the shared node). Link's ai plugin forwards an embedding command for
 * `clip-vit-b-32` here; AI routes image and text embeddings for private Find to it.
 *
 *   GET  /v1/models       { data: [{ id: 'clip-vit-b-32', object: 'model' }] }
 *   POST /v1/embeddings   { model, input: [text | { text } | { image: base64 }] } → { object: 'list', data: [{ embedding,
 *                         index }], model, usage } — one unit vector (512) per item, text and images in one space
 *
 * The same weights and code as Vision's own Find (local-models.js: Xenova/clip-vit-base-patch32, q8 ONNX). It listens on
 * loopback only and holds no data: nothing is written, nothing is logged but counts.
 */
const http = require('http');

const MODEL = 'clip-vit-b-32';
const MAX_ITEMS = 32;
const MAX_TEXT = 2000;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_BODY = 40 * 1024 * 1024;

function bad(res, status, message) {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ error: { message, type: status === 400 ? 'invalid_request_error' : 'server_error' } }));
}

/** One input item → { kind: 'text', text } | { kind: 'image', bytes }, or a string saying what is wrong. */
function itemOf(x) {
    if (typeof x === 'string' || (x && typeof x === 'object' && typeof x.text === 'string')) {
        const text = typeof x === 'string' ? x : x.text;
        if (!text || text.length > MAX_TEXT) return `a text is 1 to ${MAX_TEXT} characters`;
        return { kind: 'text', text };
    }
    if (x && typeof x === 'object' && typeof x.image === 'string') {
        const b64 = x.image.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
        if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) return 'an image is base64';
        const bytes = Buffer.from(b64, 'base64');
        if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) return `an image is 1 byte to ${MAX_IMAGE_BYTES / 1024 / 1024} MB`;
        return { kind: 'image', bytes };
    }
    return 'an item is a text, { text } or { image: base64 }';
}

/**
 * The server. `clip` is local-models.js's clip() (or a test's stand-in): () → Promise<{ text(q), image(buffer) }>.
 * One request is embedded at a time: CLIP on four cores is quicker in a line than side by side.
 */
function createClipServer({ clip, log = console } = {}) {
    let line = Promise.resolve();
    let served = 0;
    const server = http.createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/v1/models') {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model', owned_by: 'openvibe-vision' }] }));
        }
        if (req.method === 'GET' && req.url === '/health') {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, model: MODEL, served }));
        }
        if (req.method !== 'POST' || req.url !== '/v1/embeddings') return bad(res, 404, 'not found');
        let size = 0; const chunks = [];
        req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { req.destroy(); } else chunks.push(c); });
        req.on('end', () => {
            let body;
            try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return bad(res, 400, 'the body is JSON'); }
            if (!body || (body.model && body.model !== MODEL)) return bad(res, 400, `this server answers ${MODEL}`);
            const input = Array.isArray(body.input) ? body.input : (body.input == null ? null : [body.input]);
            if (!input || !input.length || input.length > MAX_ITEMS) return bad(res, 400, `input is 1 to ${MAX_ITEMS} items`);
            const items = input.map(itemOf);
            const wrong = items.findIndex((x) => typeof x === 'string');
            if (wrong >= 0) return bad(res, 400, `input[${wrong}]: ${items[wrong]}`);
            const job = line.then(async () => {
                const model = await clip();
                const out = [];
                for (const it of items) out.push(it.kind === 'text' ? await model.text(it.text) : await model.image(it.bytes));
                return out;
            });
            line = job.catch(() => {});
            job.then((vectors) => {
                served += vectors.length;
                res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
                res.end(JSON.stringify({ object: 'list', model: MODEL, data: vectors.map((embedding, index) => ({ object: 'embedding', index, embedding })), usage: { prompt_tokens: 0, total_tokens: 0 } }));
            }, () => {
                // A decoder or model error can include details of an image. Report only the outcome.
                if (log && log.warn) log.warn('[clip-server] embedding failed');
                bad(res, 503, 'the model failed');
            });
        });
        return undefined;
    });
    return server;
}

module.exports = { createClipServer, itemOf, MODEL, MAX_IMAGE_BYTES };
