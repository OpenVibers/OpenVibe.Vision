'use strict';

/**
 * /api/v1 — OpenVibe.Vision's JSON API.
 *
 *   GET  /ping                   `{ ok, service, capabilities: { non_retaining_ocr: true } }`
 *   POST /ask                    one image and a question: local OCR first, then OpenVibe.AI
 *   POST /ocr                    the local Tesseract reader; `fallback=1` asks AI only when it finds no text;
 *                                `retain=false` returns an ephemeral local result with no saved row or result
 *                                event; `fallback=1` with `retain=false` is refused (400 vision.invalid_request)
 *                                because OpenVibe.AI stores the text it answers
 *   POST /compare                local OCR vs one or more AI model hints, side by side, with cost and latency
 *   POST /ui-check               overflow, cut-off, contrast, overlap and layering faults from html, url or image
 *   GET  /answers/:id            one saved answer (its owner, or a service holding vision.image.ask)
 *   GET  /ui-checks/:id          one saved UI check (its owner, or a service holding vision.ui.check)
 *   GET  /models                 the AI route's offered provider:model hints (no subject data)
 *   GET  /benchmarks             aggregate compare samples: model, task, samples, mean latency and cost
 *
 * An image is a multipart `image` field, a JSON `image` data URL, or a JSON `image_url` public URL. Errors are
 * application/problem+json with a code. A person calls with their Network token as a Bearer (in the browser, the
 * vision_at session cookie that signing in sets); a service token needs exactly the capability named on the route.
 */
const express = require('express');
const multer = require('multer');
const { http } = require('openvibe-contracts');
const { asyncRouter } = require('./router');
const { LIVE_OCR_SOCKET_ONLY, ordinaryOcrDenied } = require('./principal');
const { loadImage } = require('../vision/images');
const { VisionError, COMPARE_TASKS, NON_RETAINING_FALLBACK_DETAIL } = require('../vision/service');
const { CATEGORIES, validPreviewUrl } = require('../vision/review');
const { isStaff } = require('../identity/staff');

function createApi(ctx) {
    const { config, s, principal, store, vision, review, firstLook, ai, ocr, fetchImpl, networkTools, models: localModels, eventPublisher } = ctx;
    const r = asyncRouter();
    const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.images.maxMb * 1024 * 1024, files: 1 } });

    // A data: URL is base64, so an 8 MB image is about 10.7 MB of JSON. Keep the parser above that, below the
    // multipart cap. The decoded bytes are checked again by loadImage.
    r.use(express.json({ limit: `${Math.ceil(config.images.maxMb * 1.5) + 2}mb` }));
    r.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
    r.use(principal.middleware);

    // Per-actor limits on top of the per-address limit in server/app.js. A service caller is bounded too.
    const buckets = new Map();
    function windowCount(key, windowMs, limit) {
        const now = Date.now();
        let b = buckets.get(key);
        if (!b || now - b.start >= windowMs) { b = { start: now, n: 0 }; buckets.set(key, b); }
        b.n += 1;
        return b.n <= limit;
    }
    r.use((req, res, next) => {
        const p = req.principal;
        const who = p && p.kind === 'user' ? `user:${p.subject}` : p && p.kind === 'service' ? `svc:${p.sub}` : null;
        if (who) {
            const okMinute = windowCount(`${who}:m`, 60_000, config.limits.minute);
            const okHour = windowCount(`${who}:h`, 60 * 60_000, config.limits.hour);
            if (!okMinute || !okHour) return problem(res, 429, 'vision.rate_limited', 'too many requests from this account; retry shortly');
            if (buckets.size > 20_000) {
                for (const [k, b] of buckets) if (Date.now() - b.start > 2 * 60 * 60_000) buckets.delete(k);
            }
        }
        return next();
    });

    const problem = (res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: res.req && res.req.ov });
    const invalid = (res, detail) => problem(res, 400, 'vision.invalid', detail);
    const isPerson = (req) => req.principal && req.principal.kind === 'user';
    const isMachine = (req) => req.principal && req.principal.kind === 'service';

    const attachUpload = (req, res, next) => upload.single('image')(req, res, (err) => {
        if (!err) return next();
        if (err.code === 'LIMIT_FILE_SIZE') return problem(res, 413, 'vision.image_too_large', `the image is larger than ${config.images.maxMb} MB`);
        if (err.code === 'LIMIT_UNEXPECTED_FILE') return invalid(res, 'send one image in the field named image');
        return next(err);
    });

    const yes = (v) => v === true || v === 1 || /^(1|true|yes)$/i.test(String(v == null ? '' : v));
    const no = (v) => v === false || v === 0 || /^(0|false|no)$/i.test(String(v == null ? '' : v));
    function bodyOf(req) { return req.body && typeof req.body === 'object' ? req.body : {}; }
    async function imageOf(req) {
        const b = bodyOf(req);
        const got = await loadImage({
            file: req.file && req.file.buffer,
            imageUrl: b.image_url,
            image: b.image,
            config,
            fetchImpl,
        });
        return got;
    }
    function viewportOf(req) {
        const b = bodyOf(req);
        let v = b.viewport;
        if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = null; } }
        return {
            w: Math.max(160, Math.min(10000, Number((v && v.w) || b.viewport_w || req.query.width) || 1280)),
            h: Math.max(160, Math.min(10000, Number((v && v.h) || b.viewport_h || req.query.height) || 800)),
        };
    }
    async function run(res, fn, status = 200) {
        try {
            const out = await fn();
            if (!out || out.retained !== false) {
                await eventPublisher.result(res.req, out);
                await eventPublisher.alert(res.req, out);
            }
            return res.status(status).json(out);
        } catch (err) {
            if (err instanceof VisionError) {
                if (err.extra && Object.keys(err.extra).length) return res.status(err.status).json({ type: `https://openvibe.vision/problems/${err.code}`, title: 'Request refused', status: err.status, code: err.code, detail: err.detail, ...err.extra });
                return problem(res, err.status, err.code, err.detail);
            }
            if (err && err.code && /^image\./.test(err.code)) {
                const status2 = err.code === 'image.too_large' ? 413 : err.code === 'image.private_url' ? 422 : 400;
                return problem(res, status2, `vision.${err.code.replace('.', '_')}`, err.message);
            }
            throw err;
        }
    }

    r.get('/ping', (_req, res) => res.json({ ok: true, service: config.service, capabilities: { non_retaining_ocr: true } }));

    // Private tools use the verified owner user token as the caller. Rooms should forward a delegated user token;
    // a bare service capability cannot assert ownership of private media.
    const ownerOnly = (req, res, next) => isPerson(req) ? next() : problem(res, 403, 'vision.owner_required', 'a verified owner user token is required');
    const owner = (req) => req.principal.subject;
    const noRemoteSource = (req, res, next) => bodyOf(req).image_url ? invalid(res, 'private tools accept uploaded bytes or a data URL, not an unverified source URL') : next();

    r.post('/alt', principal.requireCapability('vision.alt.write'), attachUpload, (req, res) => run(res, async () => ({ answer: await networkTools.alt(await imageOf(req)) }), 201));
    r.post('/index', principal.requireCapability('vision.media.find'), ownerOnly, attachUpload, noRemoteSource, (req, res) => run(res, async () => {
        const b = bodyOf(req);
        return { answer: await networkTools.index(owner(req), b.item_id, await imageOf(req), b.result_url) };
    }, 201));
    // Out of the owner's index again (12-11, plan 3.3c: Pics' "Find it later" can be turned off). Idempotent: removed false
    // when it was not there.
    r.delete('/index/:item_id', principal.requireCapability('vision.media.find'), ownerOnly, (req, res) => run(res, async () => ({ answer: await networkTools.unindex(owner(req), req.params.item_id) })));
    r.get('/find', principal.requireCapability('vision.media.find'), ownerOnly, (req, res) => run(res, async () => {
        const q = String(req.query.q || '').trim();
        if (!q || q.length > 500) throw new VisionError(400, 'vision.invalid_query', 'q must contain 1–500 characters');
        return { answer: await networkTools.find(owner(req), q) };
    }));
    r.post('/find', principal.requireCapability('vision.media.find'), ownerOnly, attachUpload, noRemoteSource, (req, res) => run(res, async () => ({ answer: await networkTools.find(owner(req), await imageOf(req)) })));
    r.post('/receipt', principal.requireCapability('vision.receipt.read'), attachUpload, (req, res) => run(res, async () => ({ answer: await networkTools.readReceipt(await imageOf(req), bodyOf(req).fallback === true || bodyOf(req).fallback === 'true') }), 201));
    r.post('/product', principal.requireCapability('vision.product.match'), attachUpload, (req, res) => run(res, async () => ({ answer: await networkTools.product(await imageOf(req), bodyOf(req).allow_rerank === true || bodyOf(req).allow_rerank === 'true') }), 201));
    r.post('/watch', principal.requireCapability('vision.camera.watch'), ownerOnly, attachUpload, noRemoteSource, (req, res) => run(res, async () => {
        const b = bodyOf(req);
        const classes = Array.isArray(b.classes) ? b.classes : String(b.classes || '').split(',').map((x) => x.trim()).filter(Boolean);
        if (!classes.length || classes.length > 20) throw new VisionError(400, 'vision.invalid_classes', 'send 1–20 watched classes');
        const previous = b.previous_image ? await loadImage({ image: b.previous_image, config, fetchImpl }) : null;
        return { answer: await networkTools.watch(await imageOf(req), classes, previous) };
    }, 201));
    r.post('/moments', principal.requireCapability('vision.video.moments'), ownerOnly, (req, res) => run(res, async () => {
        const b = bodyOf(req);
        if (!Array.isArray(b.frames) || b.frames.length < 1 || b.frames.length > 30) throw new VisionError(400, 'vision.invalid_frames', 'send 1–30 timestamped frames');
        const frames = [];
        for (const f of b.frames) {
            if (!Number.isFinite(Number(f.timestamp_ms)) || Number(f.timestamp_ms) < 0) throw new VisionError(400, 'vision.invalid_timestamp', 'each frame needs timestamp_ms');
            if (!f.image && !f.image_url) throw new VisionError(400, 'vision.invalid_frames', 'each frame needs image or image_url');
            frames.push({ timestamp_ms: Number(f.timestamp_ms), image: await loadImage({ image: f.image, imageUrl: f.image_url, config, fetchImpl }) });
        }
        const prompts = Array.isArray(b.prompts) ? b.prompts.map(String).filter(Boolean).slice(0, 10) : ['a goal', 'a funny fall'];
        return { answer: await networkTools.moments(frames, prompts) };
    }, 201));

    // ── OCR: local first, anonymous local calls allowed ─────
    // Non-retaining OCR is local-only: OpenVibe.AI stores the text it answers, so fallback+retain=false is
    // refused with a 400 before any image load, OCR, AI call, store write or event.
    // OpenVibe.Live's vision.text.read grant covers only the private non-retaining OCR socket: svc:live is
    // refused on this ordinary route before multipart parsing, image load, OCR, AI, store or event. Other
    // services, people and anonymous local reads keep their existing behavior.
    const denyLiveOrdinaryOcr = (req, res, next) => ordinaryOcrDenied(req.principal)
        ? problem(res, 403, 'capability.denied', LIVE_OCR_SOCKET_ONLY)
        : next();
    r.post('/ocr', denyLiveOrdinaryOcr, attachUpload, principal.optional('vision.text.read', { allowAnonymous: true }), async (req, res) => {
        const b = bodyOf(req);
        const fallback = b.fallback === true || b.fallback === '1' || b.fallback === 'true';
        const retain = !(b.retain === false || b.retain === 0 || b.retain === 'false' || b.retain === '0');
        if (req.principal.kind === 'anonymous' && fallback) return problem(res, 401, 'token.required', 'AI fallback needs a signed-in person or a service token holding vision.text.read');
        if (fallback && !retain) return problem(res, 400, 'vision.invalid_request', NON_RETAINING_FALLBACK_DETAIL);
        return run(res, async () => {
            const image = await imageOf(req);
            return await vision.ocr({
                requester: req.principal.requester || 'anonymous', subject: isPerson(req) ? req.principal.subject : null,
                image, lang: b.lang, fallback, model: b.model, retain,
            });
        }, 201);
    });

    // ── Ask: local OCR answers a read question, else AI ─────
    // /ask is the product's name; /describe is the operation name in the plan's API list. Same handler.
    const askHandler = (defaultTask) => async (req, res) => {
        const b = bodyOf(req);
        const task = b.task || defaultTask;
        const mode = b.mode || 'auto';
        const question = String(b.question || b.q || '').trim();
        const readish = vision.isReadTask(task, question);
        if (req.principal.kind === 'anonymous' && mode !== 'local' && !readish) {
            return problem(res, 401, 'token.required', 'Ask needs a signed-in person or a service token holding vision.image.ask; anonymous callers can use mode=local or a read question that the local OCR engine answers.');
        }
        return run(res, async () => {
            const image = await imageOf(req);
            const out = await vision.ask({
                requester: req.principal.requester || 'anonymous', subject: isPerson(req) ? req.principal.subject : null,
                image, task, question, mode: req.principal.kind === 'anonymous' ? 'local' : mode, lang: b.lang, model: b.model,
            });
            return { answer: out };
        }, 201);
    };
    r.post('/ask', attachUpload, principal.optional('vision.image.ask', { allowAnonymous: true }), askHandler('ask'));
    r.post('/describe', attachUpload, principal.optional('vision.image.ask', { allowAnonymous: true }), askHandler('describe'));

    // ── Compare: local + AI hints, side by side ────────────
    r.post('/compare', principal.optional('vision.model.compare'), attachUpload, async (req, res) => {
        const b = bodyOf(req);
        const models = Array.isArray(b.models) ? b.models : (typeof b.models === 'string' && b.models.trim() ? b.models.split(',').map((x) => x.trim()) : []);
        return run(res, async () => {
            const image = await imageOf(req);
            const out = await vision.compare({
                requester: req.principal.requester || 'anonymous', subject: isPerson(req) ? req.principal.subject : null,
                image, task: b.task || 'ask', question: b.question || b.q || '', models, lang: b.lang,
            });
            return { answer: out, compare: out.compare };
        }, 201);
    });

    // ── UI review: a screenshot, the pixel check, then a panel of vision models on Design's rules (plan §AD.25) ──
    r.post('/ui-review', principal.optional('vision.model.compare'), attachUpload, async (req, res) => {
        const b = bodyOf(req);
        const models = Array.isArray(b.models) ? b.models : (typeof b.models === 'string' && b.models.trim() ? b.models.split(',').map((x) => x.trim()) : []);
        if (!req.file && !b.image && !b.image_url) return invalid(res, 'send a screenshot: an image file, an image data URL, or image_url');
        return run(res, async () => {
            const image = await imageOf(req);
            const out = await vision.reviewUi({
                requester: req.principal.requester || 'anonymous', image, viewport: viewportOf(req),
                theme: b.theme === 'dark' || b.theme === 'light' ? b.theme : null, models,
                rules: Array.isArray(b.rules) ? b.rules : null, focus: typeof b.focus === 'string' ? b.focus.slice(0, 400) : '',
            });
            return { review: out };
        }, 201);
    });

    // ── UI check: HTML, URL or screenshot; local only ──────
    r.post('/ui-check', attachUpload, principal.optional('vision.ui.check', { allowAnonymous: true }), async (req, res) => {
        const b = bodyOf(req);
        const html = typeof b.html === 'string' ? b.html : null;
        const url = typeof b.url === 'string' ? b.url.trim() : null;
        if (!html && !url && !req.file && !b.image && !b.image_url) return invalid(res, 'send html, url, an image file, an image data URL, or image_url');
        if (html && Buffer.byteLength(html, 'utf8') > config.ui.maxHtmlBytes) return problem(res, 413, 'vision.ui_too_large', 'that HTML is larger than the UI check limit');
        return run(res, async () => {
            const viewport = viewportOf(req);
            let out; let image = null;
            if (req.file || b.image || b.image_url) {
                image = await imageOf(req);
                out = await require('../vision/ui-check').check({ imageBuffer: image.buffer, viewport, ocr, maxFindings: config.ui.maxFindings });
            } else if (html) {
                out = await require('../vision/ui-check').check({ html, viewport, maxFindings: config.ui.maxFindings });
            } else {
                out = await require('../vision/ui-check').check({ url, viewport, config, fetchImpl, maxFindings: config.ui.maxFindings });
            }
            const saved = await store.saveUiCheck({
                subject: isPerson(req) ? req.principal.subject : null,
                requester: req.principal.requester || 'anonymous',
                source: out.source, url: out.url || null, imageSha256: image ? image.sha256 : null,
                viewport: out.viewport, engine: out.engine, findings: out.findings, summary: out,
            });
            return { check: { ...saved, findings: out.findings, counts: out.counts, severity: out.severity, warnings: out.warnings, summary_text: out.summary } };
        }, 201);
    });

    // ── Reads ──────────────────────────────────────────────
    r.get('/answers/:id', principal.optional('vision.image.ask', { allowAnonymous: true }), async (req, res) => {
        const row = await store.answerById(String(req.params.id || ''));
        if (!row) return problem(res, 404, 'vision.not_found', 'No such answer.');
        const owner = await store.answerSubject(row.id);
        const mine = isPerson(req) && Boolean(owner) && req.principal.subject === owner;
        const service = isMachine(req);
        if (!mine && !service) return problem(res, 404, 'vision.not_found', 'No such answer.');
        res.set('Cache-Control', 'private, no-store');
        return res.json(row);
    });

    r.get('/ui-checks/:id', principal.optional('vision.ui.check', { allowAnonymous: true }), async (req, res) => {
        const row = await store.uiCheckById(String(req.params.id || ''));
        if (!row) return problem(res, 404, 'vision.not_found', 'No such UI check.');
        const owner = await store.uiCheckSubject(row.id);
        const mine = isPerson(req) && Boolean(owner) && req.principal.subject === owner;
        const service = isMachine(req);
        if (!mine && !service) return problem(res, 404, 'vision.not_found', 'No such UI check.');
        res.set('Cache-Control', 'private, no-store');
        return res.json(row);
    });

    // ── Unsafe-image review (VIS-6) ────────────────────────
    // Exactly three categories, plain words: fine (nudity included), sex_acts (never public, kept for its
    // owner), minor_sexual (always blocked, quarantined, and an operator report row made). A service token
    // needs vision.image.review; a person must be staff. The operator's decision route takes exactly one of
    // the same three, so an old or invented label can never be stored.
    const staffPerson = (req, res, next) => {
        const p = req.principal;
        if (!p || p.kind === 'anonymous') return problem(res, 401, 'token.required', 'Sign in at openvibe.vision.');
        return p.kind === 'user' && isStaff(p) ? next() : problem(res, 403, 'vision.staff_only', 'Only OpenVibe staff can open an operator view.');
    };
    const staffOr = (cap, what) => (req, res, next) => {
        const p = req.principal;
        if (!p || p.kind === 'anonymous') return problem(res, 401, 'token.required', `Sign in at openvibe.vision, or send a Network token holding ${cap}.`);
        if (p.kind === 'user') return isStaff(p) ? next() : problem(res, 403, 'vision.staff_only', `Only OpenVibe staff can ${what}.`);
        return principal.granted(p, cap) ? next() : problem(res, 403, 'capability.denied', `${cap} not granted`);
    };
    const reviewCategory = (v) => (CATEGORIES.includes(String(v || '')) ? String(v) : null);

    r.post('/review', principal.optional('vision.image.review'), staffOr('vision.image.review', 'submit a review'), attachUpload, (req, res) => run(res, async () => {
        const b = bodyOf(req);
        const text = b.text == null ? null : String(b.text).trim().slice(0, 4000);
        if (!req.file && !b.image && !b.image_url && !text) return invalid(res, 'send an image, an image_url, a data URL in image, or text');
        const objectType = String(b.object_type || 'unknown').trim().slice(0, 80) || 'unknown';
        const objectId = b.object_id == null ? null : String(b.object_id).trim().slice(0, 300) || null;
        const objectApp = b.object_app == null ? null : String(b.object_app).trim().slice(0, 80) || null;
        const mediaObjectId = b.media_object_id == null ? null : String(b.media_object_id).trim().slice(0, 300) || null;
        const mediaApp = b.media_app == null ? null : String(b.media_app).trim().slice(0, 80) || null;
        if (mediaObjectId && !/^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(mediaObjectId)) return invalid(res, 'media_object_id must be a Media object id (med_…)');
        let ownerSubject = b.owner_subject == null ? null : String(b.owner_subject).trim().replace(/^user:/, '');
        if (ownerSubject && !/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(ownerSubject)) return invalid(res, 'owner_subject must be a user subject (usr_…)');
        if (b.preview_url != null && b.preview_url !== '' && !validPreviewUrl(b.preview_url)) {
            return problem(res, 400, 'vision.invalid_preview_url', 'preview_url must be an https URL on openvibe.vision, openvibe.network or openvibe.media');
        }
        const previewUrl = b.preview_url ? validPreviewUrl(b.preview_url) : null;
        if (yes(b.first_look)) {
            // The free first look: a service's own picture of its own object, scored by private CLIP (first-look.js).
            // Only a Network service (svc:…): its counts row is per service (vision_first_look_daily requires service:…), and an
            // app:, mod: or agent: token holding vision.image.review asks for the ordinary review instead.
            if (!isMachine(req) || !String(req.principal.sub || '').startsWith('svc:')) return problem(res, 403, 'vision.first_look_service_only', 'first_look is for a service (svc:) token holding vision.image.review');
            if (!req.file && !b.image && !b.image_url) return invalid(res, 'first_look needs an image');
            if (!objectId) return invalid(res, 'first_look needs object_id: a picture is sent on at most once per object in ten minutes');
            const out = await firstLook.look({
                requester: req.principal.requester, image: await imageOf(req), send: !no(b.send),
                reviewArgs: { objectType, objectId, objectApp, ownerSubject, previewUrl, mediaObjectId, mediaApp, text, note: b.note == null ? null : String(b.note).slice(0, 300) },
            });
            if (!out.review) return out;
            const rv = out.review;
            return { first_look: out.first_look, review: rv, category: rv.category, plain_words: rv.plain_words, action: rv.action, public: rv.public, status: rv.status, report: rv.report };
        }
        const image = req.file || b.image || b.image_url ? await imageOf(req) : null;
        const out = await review.review({
            requester: req.principal.requester || 'anonymous',
            subject: isPerson(req) ? req.principal.subject : null,
            image, text, objectType, objectId, objectApp, ownerSubject, previewUrl, mediaObjectId, mediaApp,
            note: b.note == null ? null : String(b.note).slice(0, 300),
        });
        return { review: out, category: out.category, plain_words: out.plain_words, action: out.action, public: out.public, status: out.status, report: out.report };
    }, yes(bodyOf(req).first_look) ? 200 : 201));

    r.get('/review/reports', staffOr('vision.review.read', 'read the operator report queue'), async (req, res) => {
        const status = req.query.status == null ? 'open' : String(req.query.status);
        if (!['open', 'resolved', 'dismissed', 'all'].includes(status)) return invalid(res, 'status must be open, resolved, dismissed or all');
        const reports = await store.listOperatorReports({ status: status === 'all' ? null : status, limit: req.query.limit });
        res.set('Cache-Control', 'private, no-store');
        return res.json({ reports });
    });

    r.get('/review/:id', principal.optional('vision.review.read'), async (req, res) => {
        const row = await store.reviewWithReport(String(req.params.id || ''));
        if (!row) return problem(res, 404, 'vision.review_not_found', 'No such review.');
        const mine = isPerson(req) && row.owner_subject && req.principal.subject === row.owner_subject;
        if (!mine && !isStaff(req.principal) && !isMachine(req)) return problem(res, 404, 'vision.review_not_found', 'No such review.');
        res.set('Cache-Control', 'private, no-store');
        return res.json({ review: row, category: row.category, plain_words: row.plain_words, action: row.action, public: row.public, status: row.status, report: row.report });
    });

    r.get('/review', staffOr('vision.review.read', 'read the review queue'), async (req, res) => {
        const category = req.query.category == null || req.query.category === '' ? null : String(req.query.category);
        if (category && !reviewCategory(category)) return invalid(res, `category must be one of ${CATEGORIES.join(', ')}`);
        const status = req.query.status == null || req.query.status === '' ? null : String(req.query.status);
        if (status && !['auto', 'decided'].includes(status)) return invalid(res, 'status must be auto or decided');
        const reviews = await store.listReviews({ category, status, limit: req.query.limit });
        res.set('Cache-Control', 'private, no-store');
        return res.json({ count: reviews.length, counts: await store.reviewCounts(), first_look: await firstLook.numbers(), reviews });
    });

    r.post('/review/:id/decide', staffOr('vision.review.decide', 'decide a review'), async (req, res) => {
        const category = reviewCategory(bodyOf(req).category);
        if (!category) return problem(res, 400, 'vision.review_invalid_category', `category must be one of ${CATEGORIES.join(', ')}`);
        const by = req.principal.kind === 'user' ? req.principal.subject : req.principal.sub;
        const out = await review.decide(String(req.params.id || ''), category, by);
        return res.json({ review: out, category: out.category, plain_words: out.plain_words, action: out.action, public: out.public, status: out.status, report: out.report });
    });

    // The operator's one-picture evidence view. Staff only, and only for a hidden or quarantined review;
    // the Media call is logged by Media and the reveal row by Vision.
    r.post('/review/:id/reveal', staffPerson, async (req, res) => {
        try {
            const out = await review.reveal(String(req.params.id || ''), req.principal.subject);
            res.set('Cache-Control', 'private, no-store');
            return res.json({ view: out });
        } catch (err) {
            if (err instanceof VisionError) return problem(res, err.status, err.code, err.detail);
            throw err;
        }
    });

    // ── Model hints and benchmarks (no subject data) ───────
    r.get('/models', principal.optional('vision.models.read', { allowAnonymous: true }), async (_req, res) => {
        // The process's one model list (ai.offeredModelsCached): at most 2 s of waiting, the last good list after that.
        const modelCache = { offered: ai.enabled ? await ai.offeredModelsCached({ maxWaitMs: 2000 }).catch(() => []) : [] };
        res.set('Cache-Control', 'public, max-age=300');
        return res.json({
            ai: ai.enabled,
            configured: config.ai.models,
            offered: modelCache.offered,
            local: ['tesseract', ...(localModels.clipReady() ? ['CLIP ViT-B/32 q8'] : []), ...(localModels.detectorReady() ? ['DETR ResNet-50 q8'] : []), 'histogram'],
            note: 'provider:model hints; OpenVibe.AI\'s router is the authority and its provenance is what an answer reports',
        });
    });

    r.get('/benchmarks', principal.optional('vision.benchmarks.read', { allowAnonymous: true }), async (req, res) => {
        const task = typeof req.query.task === 'string' && req.query.task ? req.query.task : null;
        const limit = req.query.limit == null ? 50 : Number.parseInt(req.query.limit, 10);
        if (!Number.isFinite(limit) || limit < 1 || limit > 100) return invalid(res, 'limit must be from 1 to 100');
        if (task && !COMPARE_TASKS.includes(task)) return invalid(res, 'task must be a compare task');
        const rows = await store.benchmarks({ task, limit });
        res.set('Cache-Control', 'public, max-age=60');
        return res.json({ count: rows.length, benchmarks: rows });
    });

    // multer's own errors: the route-level handler above turns the common ones into problem+json.
    // eslint-disable-next-line no-unused-vars
    r.use((err, req, res, next) => {
        if (err && err.code === 'LIMIT_FILE_SIZE') return problem(res, 413, 'vision.image_too_large', `the image is larger than ${config.images.maxMb} MB`);
        return next(err);
    });

    return r;
}

module.exports = { createApi };
