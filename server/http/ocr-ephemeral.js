'use strict';

const { WebSocket, WebSocketServer } = require('ws');
const { loadImage } = require('../vision/images');
const { VisionError } = require('../vision/service');

const PATH = '/api/v1/ocr/ephemeral';
const PROTOCOL = 'openvibe.ocr.ephemeral.v1';
const VERSION = 1;
const NONCE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_PIXELS = 4096 * 2160;
const MAX_SOCKETS = 4;

function parsePrepare(data, binary) {
    if (binary || data.length > 256) return null;
    try {
        const p = JSON.parse(data.toString());
        if (p && Object.keys(p).sort().join(',') === 'nonce,type,version' && p.type === 'prepare'
            && p.version === VERSION && typeof p.nonce === 'string' && NONCE.test(p.nonce)) return p;
    } catch { /* not a prepare message */ }
    return null;
}

function declaredRetention(policy) {
    if (policy?.kind === 'none' && policy.days === 0) return { kind: 'none', days: 0 };
    if (policy?.kind === 'days' && Number.isSafeInteger(policy.days) && policy.days > 0) return { kind: 'days', days: policy.days };
    return { kind: 'unknown', days: null };
}

function reject(socket, status, reason) {
    if (socket.writable && !socket.destroyed) {
        socket.end('HTTP/1.1 ' + status + ' ' + reason + '\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Length: 0\r\n\r\n');
    }
}

/**
 * The one-frame tunnel binds readiness and input to the same receiving process. Unlike /ping or a second
 * HTTP request, a proxy cannot choose an older receiver once this authenticated connection is upgraded.
 */
function mountEphemeralOcr(server, { config, principal, vision }) {
    const maxFrameBytes = config.images.maxMb * 1024 * 1024;
    const wss = new WebSocketServer({
        noServer: true, maxPayload: maxFrameBytes, perMessageDeflate: false,
        handleProtocols: (protocols) => protocols.has(PROTOCOL) ? PROTOCOL : false,
    });
    let handshakes = 0;
    let minute = { start: 0, count: 0 };
    let hour = { start: 0, count: 0 };
    let stopped = false;

    async function upgrade(req, socket, head) {
        const onError = () => socket.destroy();
        socket.on('error', onError);
        if (req.url !== PATH) return reject(socket, 404, 'Not Found');
        if (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket'
            || req.headers['sec-websocket-protocol'] !== PROTOCOL || head.length
            || req.headers['transfer-encoding'] || (req.headers['content-length'] && req.headers['content-length'] !== '0')) {
            return reject(socket, 400, 'Bad Request');
        }
        if (stopped || handshakes + wss.clients.size >= MAX_SOCKETS) return reject(socket, 503, 'Service Unavailable');
        handshakes++;
        const deadline = setTimeout(() => socket.destroy(), 5000);
        deadline.unref();
        try {
            const { principal: p, error } = await principal.resolve(req);
            if (socket.destroyed) return;
            if (stopped) return reject(socket, 503, 'Service Unavailable');
            if (error || !p || p.kind === 'anonymous') return reject(socket, error?.[0] === 503 ? 503 : 401, error?.[0] === 503 ? 'Service Unavailable' : 'Unauthorized');
            if (p.sub !== 'svc:live' || !principal.granted(p, 'vision.text.read')) return reject(socket, 403, 'Forbidden');
            const now = Date.now();
            if (now - minute.start >= 60_000) minute = { start: now, count: 0 };
            if (now - hour.start >= 3_600_000) hour = { start: now, count: 0 };
            if (minute.count >= config.limits.minute || hour.count >= config.limits.hour) return reject(socket, 429, 'Too Many Requests');
            minute.count++;
            hour.count++;
            wss.handleUpgrade(req, socket, head, (ws) => {
                socket.off('error', onError);
                session(ws, p.requester);
            });
        } catch {
            reject(socket, 503, 'Service Unavailable');
        } finally {
            clearTimeout(deadline);
            handshakes--;
        }
    }

    function session(ws, requester) {
        let phase = 'prepare';
        let nonce = null;
        let timer;
        const controller = new AbortController();
        const arm = (ms) => {
            clearTimeout(timer);
            timer = setTimeout(() => finish('vision.ocr_timeout'), ms);
            timer.unref();
        };
        function finish(code, ocr, retention) {
            if (phase === 'closed') return;
            phase = 'closed';
            clearTimeout(timer);
            controller.abort();
            if (ws.readyState !== WebSocket.OPEN) return;
            const out = code ? { type: 'error', version: VERSION, nonce, code, ...(retention ? { retention } : {}) }
                : { type: 'result', version: VERSION, nonce, ocr };
            ws.send(JSON.stringify(out), (err) => { if (err) ws.terminate(); else ws.close(1000); });
        }
        ws.on('error', () => ws.terminate());
        ws.once('close', () => finish('vision.ocr_disconnected'));
        ws.on('message', async (data, binary) => {
            if (phase === 'closed') return;
            try {
                if (phase === 'prepare') {
                    const hello = parsePrepare(data, binary);
                    if (!hello) return finish('vision.ocr_invalid_prepare');
                    nonce = hello.nonce;
                    phase = 'checking';
                    const retention = declaredRetention(await vision.ephemeralOcrRetention());
                    if (phase !== 'checking' || ws.readyState !== WebSocket.OPEN) return;
                    // No ready for retaining (including declared N days), unavailable, or unknown policy.
                    if (retention.kind !== 'none') return finish('vision.ocr_policy_unavailable', null, retention);
                    phase = 'frame';
                    arm(5000);
                    ws.send(JSON.stringify({ type: 'ready', version: VERSION, nonce, retention, max_frame_bytes: maxFrameBytes }),
                        (err) => { if (err) ws.terminate(); });
                    return;
                }
                if (phase !== 'frame' || !binary || !data.length) return finish('vision.ocr_invalid_frame');
                phase = 'reading';
                arm(Math.min(config.ocr.timeoutMs, 30_000) + 2500);
                const image = await loadImage({ file: data, config, maxPixels: MAX_PIXELS, formats: ['image/jpeg', 'image/png'] });
                if (phase !== 'reading') return;
                const ocr = await vision.ocrEphemeral({ requester, image, signal: controller.signal });
                if (ocr?.retained !== false || ocr.id !== null || ocr.engine !== 'local' || ocr.cost_usd !== 0) return finish('vision.ocr_policy_unavailable');
                finish(null, ocr);
            } catch (err) {
                finish(err instanceof VisionError ? err.code : (typeof err?.code === 'string' && err.code.startsWith('image.') ? 'vision.image_invalid' : 'vision.ocr_failed'));
            }
        });
        arm(5000);
    }

    function close() {
        if (stopped) return;
        stopped = true;
        for (const ws of wss.clients) ws.terminate();
        wss.close();
    }
    server.on('upgrade', upgrade);
    server.once('close', close);
    return close;
}

module.exports = { mountEphemeralOcr, PATH, PROTOCOL };
