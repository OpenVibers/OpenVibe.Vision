'use strict';
/**
 * A tool whose engine fails tells the person one plain sentence, and the operator the reason, in the server log (12-10:
 * Codex's walk got "The local engine for this tool is not installed on this host yet" from /find while the CLIP weights
 * were on the host, and nothing in the log said why).
 *
 *   node test/engine-failure-log.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { VisionError } = require('../server/vision/service');

(async () => {
    const failing = {
        async text() { throw new VisionError(503, 'vision.clip_unavailable', 'local CLIP could not load: EROFS: read-only file system, mkdir \'/x/.cache\''); },
        async image() { throw new VisionError(503, 'vision.clip_unavailable', 'local CLIP could not load: EROFS'); },
    };
    const t = await boot({ clip: failing });
    const alice = t.network.addUser('alice');
    const warned = [];
    const warn = console.warn;
    console.warn = (...a) => { warned.push(a.join(' ')); };
    try {
        await check('the person reads the plain sentence; the log keeps the code and the reason', async () => {
            const r = await t.get('/find?q=red%20bicycle', { as: alice });
            assert.strictEqual(r.status, 200);
            assert.match(r.text, /The local engine for this tool is not installed on this host yet\. Nothing was stored\./);
            assert.ok(!/EROFS/.test(r.text), 'never the operator\'s reason on the page');
            assert.ok(warned.some((w) => /\[Vision\] vision\.clip_unavailable: local CLIP could not load: EROFS: read-only file system/.test(w)), warned.join(' | '));
        });
    } finally {
        console.warn = warn;
        await t.close();
        done();
    }
})();
