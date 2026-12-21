'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const sharp = require('sharp');
const { WebSocket, WebSocketServer } = require('ws');
const { boot, check, done } = require('./helpers/boot');
const { createOcr } = require('../server/vision/ocr');
const { mountEphemeralOcr, PATH, PROTOCOL } = require('../server/http/ocr-ephemeral');

const loopback = '127.0.0.1';
const listen = async (s) => { s.listen(0, loopback); await once(s, 'listening'); return s; };
const port = (s) => s.address().port;
const close = (s) => new Promise((resolve) => s.close(resolve));

function receiver(ready) {
    let received = 0;
    const server = http.createServer((req, res) => {
        req.on('data', (chunk) => { received += chunk.length; });
        req.on('end', () => {
            if (req.url === '/api/v1/ping') return res.end(JSON.stringify({ ok: true, capabilities: { non_retaining_ocr: true } }));
            res.statusCode = 404;
            res.end();
        });
    });
    const wss = ready ? new WebSocketServer({ server }) : null;
    wss?.on('connection', (ws) => ws.on('message', (data, binary) => {
        if (binary) { received += data.length; return ws.close(); }
        if (typeof ready === 'function') ws.send(JSON.stringify(ready(JSON.parse(data.toString()))));
    }));
    return { server, frames: () => received, async close() {
        if (wss) { for (const ws of wss.clients) ws.terminate(); wss.close(); }
        await close(server);
    } };
}

async function relay() {
    let target;
    const pipes = new Set();
    const server = await listen(net.createServer((client) => {
        const upstream = net.connect({ host: loopback, port: port(target) });
        pipes.add(client);
        client.on('error', () => upstream.destroy());
        upstream.on('error', () => client.destroy());
        client.once('close', () => { pipes.delete(client); upstream.destroy(); });
        upstream.once('close', () => client.destroy());
        client.pipe(upstream).pipe(client);
    }));
    return { server, select(next) { target = next; }, disconnect() { for (const s of pipes) s.destroy(); } };
}

// Optional local proof and always-on syntax/shape assertion of the exact scoped ingress location.
// Test deployments can point VISION_TEST_NGINX_BIN at a real nginx without installing or starting system ingress.
async function nginxProxy(dir, upstream) {
    const config = fs.readFileSync(path.join(__dirname, '../deploy/nginx/openvibe.vision.conf'), 'utf8');
    const location = /    location = \/api\/v1\/ocr\/ephemeral \{[^}]+\}/.exec(config)?.[0];
    assert.ok(location, 'exact ephemeral ingress location exists');
    assert.match(location, /proxy_set_header Upgrade \$http_upgrade;/);
    assert.match(location, /proxy_set_header Connection "upgrade";/);
    assert.match(location, /proxy_next_upstream off;/);
    assert.doesNotMatch(location, /proxy_request_buffering\s+off/); // no upload exists before the tunnel
    const bin = process.env.VISION_TEST_NGINX_BIN;
    if (!bin) return null;
    const reservation = await listen(net.createServer());
    const selected = port(reservation);
    await close(reservation);
    const conf = path.join(dir, 'nginx.conf');
    const loc = location.replace('127.0.0.1:5130', '127.0.0.1:' + upstream);
    fs.writeFileSync(conf, `pid ${dir}/nginx.pid;
error_log ${dir}/nginx.error;
events {}
http {
  access_log off;
  limit_req_zone $binary_remote_addr zone=vision_api:1m rate=5r/s;
  client_body_temp_path ${dir}/body;
  proxy_temp_path ${dir}/proxy;
  fastcgi_temp_path ${dir}/fastcgi;
  uwsgi_temp_path ${dir}/uwsgi;
  scgi_temp_path ${dir}/scgi;
  server {
    listen 127.0.0.1:${selected};
${loc}
    location / { proxy_pass http://127.0.0.1:${upstream}; }
  }
}`);
    const child = spawn(bin, ['-p', dir, '-c', conf, '-g', 'daemon off;'], { stdio: 'ignore' });
    try {
        await once(child, 'spawn');
        for (let i = 0; i < 60; i++) {
            if (child.exitCode !== null) throw new Error('nginx exited: ' + fs.readFileSync(path.join(dir, 'nginx.error'), 'utf8'));
            if (await new Promise((resolve) => {
                const probe = net.connect({ host: loopback, port: selected });
                probe.once('error', () => resolve(false));
                probe.once('connect', () => { probe.end(); resolve(true); });
            })) return { port: selected, close: async () => { if (child.exitCode === null) { child.kill(); await once(child, 'exit'); } } };
            await sleep(50);
        }
        throw new Error('nginx did not begin listening');
    } catch (err) {
        if (child.exitCode === null) child.kill();
        throw err;
    }
}

function tryFrame(port, token, image, options = {}) {
    const nonce = randomUUID();
    const ws = new WebSocket('ws://' + loopback + ':' + port + PATH, options.protocol || PROTOCOL,
        { headers: token ? { Authorization: 'Bearer ' + token } : {}, followRedirects: false, handshakeTimeout: 2500 });
    return new Promise((resolve, reject) => {
        let ready;
        let result;
        let error;
        let status;
        let policy;
        let sent = 0;
        let prepareTimer;
        const timer = setTimeout(() => { ws.terminate(); reject(new Error('fixture handshake timed out')); }, 8000);
        ws.on('unexpected-response', (_req, res) => { status = res.statusCode; res.resume(); ws.terminate(); });
        ws.on('error', (err) => { error ||= err.message; });
        ws.once('close', () => {
            clearTimeout(timer);
            clearTimeout(prepareTimer);
            resolve({ ready, result, sent, error, status, policy });
        });
        ws.on('open', () => {
            if (ws.protocol !== PROTOCOL) return ws.close();
            if (options.readinessWaitMs) prepareTimer = setTimeout(() => { error = 'no readiness'; ws.terminate(); }, options.readinessWaitMs);
            ws.send(JSON.stringify(options.invalid ? { type: 'prepare', version: 1, nonce, extra: true } : { type: 'prepare', version: 1, nonce }));
        });
        ws.on('message', async (data, binary) => {
            try {
                if (binary) return ws.close();
                const msg = JSON.parse(data.toString());
                if (msg.type === 'error') { error = msg.code; policy = msg.retention; return; }
                if (msg.nonce !== nonce || msg.version !== 1) return ws.close();
                if (msg.type === 'result' && sent) { result = msg.ocr; return; }
                if (ready || msg.type !== 'ready' || msg.retention?.kind !== 'none' || msg.retention?.days !== 0
                    || !Number.isSafeInteger(msg.max_frame_bytes) || image.length > msg.max_frame_bytes) return ws.close();
                ready = msg;
                clearTimeout(prepareTimer);
                if (options.beforeSend) await options.beforeSend(ws);
                if (ws.readyState !== WebSocket.OPEN) return;
                ws.send(image, { binary: true });
                sent += image.length;
            } catch (err) { ws.terminate(); reject(err); }
        });
    });
}

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-vision-ephemeral-test-'));
    const failures = [];
    const text = await sharp({ create: { width: 240, height: 100, channels: 3, background: '#fff' } })
        .composite([{ input: Buffer.from('<svg width="240" height="100"><text x="10" y="65" fill="black" font-family="sans-serif" font-size="46">OPEN</text></svg>') }]).png().toBuffer();
    const blank = await sharp({ create: { width: 240, height: 100, channels: 3, background: '#fff' } }).png().toBuffer();

    try {
        await check('Tesseract reads strictly through stdin for text, blank, failure, timeout and abort', async () => {
            const tmp = path.join(dir, 'no-scratch-here');
            const priorTmp = process.env.TMPDIR;
            process.env.TMPDIR = tmp; // a staging-file implementation fails even with a valid image
            const log = { warn: (x) => failures.push(x) };
            try {
                const actual = createOcr({ log });
                assert.deepEqual(await actual.retentionPolicy(), { kind: 'none', days: 0 }, 'Tesseract 5 is required by the Vision test workflow');
                assert.match((await actual.recognize(text)).text, /OPEN/i);
                const empty = await actual.recognize(blank);
                assert.equal(empty.ok, true);
                assert.equal(empty.text, '');
                for (const [kind, code] of [['failed', 'vision.ocr_failed'], ['timed', 'vision.ocr_timeout'], ['aborted', 'vision.ocr_cancelled']]) {
                    const stub = path.join(dir, kind + '.cjs');
                    fs.writeFileSync(stub, '#!' + process.execPath + '\n' +
                        "if(process.argv[2] === '--version'){console.log('tesseract 5.5.0');return}\n" +
                        "if(process.argv[2] !== 'stdin' || process.argv[3] !== 'stdout' || process.argv.at(-1) !== 'tsv') process.exit(9);\n" +
                        "process.stdin.resume();process.stdin.on('end',()=>{" +
                        (kind === 'failed' ? "process.stderr.write('private synthetic diagnostic');process.exit(2);" : 'setTimeout(()=>{},3000);') + '});\n', { mode: 0o700 });
                    const local = createOcr({ config: { ocr: { bin: stub, timeoutMs: kind === 'timed' ? 100 : 1000 } }, log });
                    const ctrl = new AbortController();
                    if (kind === 'aborted') setTimeout(() => ctrl.abort(), 100);
                    const out = await local.recognize(text, { signal: ctrl.signal });
                    assert.equal(out.code, code, kind);
                }
                assert.ok(!failures.join(' ').includes('private synthetic diagnostic'));
                assert.equal(fs.existsSync(tmp), false, 'no image staging or cleanup path exists');
            } finally {
                if (priorTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = priorTmp;
            }
        });

        let ai = 0;
        let events = 0;
        const t = await boot({ aiClient: { enabled: true, async answer() { ai++; throw new Error('no AI expected'); } },
            eventPublisher: { async result() { events++; }, async alert() { events++; } } });
        const vision = await listen(http.createServer((_req, res) => { res.statusCode = 404; res.end(); }));
        const stop = mountEphemeralOcr(vision, t.ctx);
        const proxy = await relay();
        proxy.select(vision);
        const nginx = await nginxProxy(dir, port(proxy.server));
        const address = nginx?.port || port(proxy.server);
        const token = t.network.serviceToken({ sub: 'svc:live', cap: ['vision.text.read'] });
        const noToken = t.network.serviceToken({ sub: 'svc:live', cap: ['vision.ui.check'] });
        const otherToken = t.network.serviceToken({ sub: 'svc:design', cap: ['vision.text.read'] });
        const count = async () => Number((await t.ctx.s.db.one('SELECT COUNT(*) AS n FROM vision_answers')).n);
        const fixtures = [];
        try {
            await check('real Vision auth, negotiated protocol and headers-only prepare before a single frame', async () => {
                assert.equal((await tryFrame(address, null, text)).status, 401);
                assert.equal((await tryFrame(address, noToken, text)).status, 403);
                assert.equal((await tryFrame(address, otherToken, text)).status, 403);
                const wrongAudience = t.network.serviceToken({ sub: 'svc:live', cap: ['vision.text.read'], audience: 'openvibe.ai' });
                assert.equal((await tryFrame(address, wrongAudience, text)).status, 401);
                assert.equal((await tryFrame(address, token, text, { protocol: 'some-other-protocol' })).status, 400);
                const invalid = await tryFrame(address, token, text, { invalid: true });
                assert.equal(invalid.sent, 0);
                assert.equal(invalid.error, 'vision.ocr_invalid_prepare');
                const before = await count();
                const originalPolicy = t.ctx.vision.ephemeralOcrRetention;
                try {
                    for (const [policy, expected] of [
                        [{ kind: 'days', days: 7 }, { kind: 'days', days: 7 }],
                        [null, { kind: 'unknown', days: null }],
                    ]) {
                        t.ctx.vision.ephemeralOcrRetention = async () => policy;
                        const blocked = await tryFrame(address, token, text);
                        assert.equal(blocked.sent, 0);
                        assert.equal(blocked.error, 'vision.ocr_policy_unavailable');
                        assert.deepEqual(blocked.policy, expected);
                    }
                } finally {
                    t.ctx.vision.ephemeralOcrRetention = originalPolicy;
                }
                const read = await tryFrame(address, token, text);
                assert.equal(read.sent, text.length);
                assert.deepEqual(read.ready.retention, { kind: 'none', days: 0 });
                assert.match(read.result.text, /OPEN/i);
                assert.deepEqual([read.result.id, read.result.retained, read.result.engine, read.result.cost_usd], [null, false, 'local', 0]);
                const empty = await tryFrame(address, token, blank);
                assert.deepEqual([empty.result.text, empty.result.blank, empty.result.empty], ['', true, true]);
                const failed = await tryFrame(address, token, Buffer.from('ordinary non-image bytes'));
                assert.equal(failed.error, 'vision.image_invalid');
                assert.equal(await count(), before);
                assert.deepEqual([ai, events], [0, 0]);
            });

            await check('warm policy, missing/retaining/mismatched receivers, and disconnect cannot move frame bytes across the proxy', async () => {
                const earlier = await tryFrame(address, token, text);
                assert.ok(earlier.result);
                const earlierPolicy = earlier.ready;
                const legacy = receiver();
                await listen(legacy.server); fixtures.push(legacy);
                const lost = await tryFrame(address, token, text, { beforeSend: async (ws) => {
                    const closed = once(ws, 'close');
                    proxy.select(legacy.server);
                    proxy.disconnect();
                    await closed;
                } });
                assert.ok(lost.ready);
                assert.equal(lost.sent, 0, 'disconnect after readiness cannot transfer to a replacement');
                assert.equal(lost.result, undefined);
                const rolledBack = await tryFrame(address, token, text);
                assert.equal(rolledBack.sent, 0);
                assert.equal(legacy.frames(), 0);
                const silent = receiver(true);
                await listen(silent.server); fixtures.push(silent);
                proxy.select(silent.server);
                const noReady = await tryFrame(address, token, text, { readinessWaitMs: 120 });
                assert.equal(noReady.error, 'no readiness');
                assert.equal(noReady.sent, 0);
                assert.equal(silent.frames(), 0);
                const make = (prepare) => ({ type: 'ready', version: 1, nonce: prepare.nonce, max_frame_bytes: 1024 * 1024 });
                for (const decl of [
                    (p) => ({ ...make(p), retention: { kind: 'days', days: 7 } }),
                    (p) => ({ ...make(p), retention: { kind: 'none', days: '0' } }),
                    (p) => make(p),
                    () => earlierPolicy,
                ]) {
                    const bad = receiver(decl);
                    await listen(bad.server); fixtures.push(bad);
                    proxy.select(bad.server);
                    const refused = await tryFrame(address, token, text);
                    assert.equal(refused.sent, 0);
                    assert.equal(bad.frames(), 0);
                    // A fresh authenticated safe receiver through the same proxy still works.
                    proxy.select(vision);
                    assert.ok((await tryFrame(address, token, text)).result);
                }
                assert.deepEqual([await count(), ai, events], [0, 0, 0]);
            });
            if (nginx) process.stdout.write('  ✓ real nginx exact location, default request buffering, single upstream tunnel\n');
        } finally {
            if (nginx) await nginx.close();
            proxy.disconnect();
            await close(proxy.server);
            await Promise.all(fixtures.map((f) => f.close()));
            stop();
            await close(vision);
            await t.close();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    done();
})().catch((err) => { process.stderr.write(String(err.stack || err) + '\n'); process.exit(1); });
