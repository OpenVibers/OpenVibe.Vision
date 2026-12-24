'use strict';

/**
 * Vision's server-rendered pages. Everything works without JavaScript: every form is a plain POST and every
 * result is a real page. Public pages are `public, max-age=60` with Vary: Cookie; a page drawn for a signed-in
 * person is `private, no-store`.
 *
 *   /                 the room: ask, compare, OCR and the UI check
 *   /ask              upload or URL + a question (POST /ask → /a/:id)
 *   /ocr              local OCR (POST /ocr → /a/:id, or inline for a guest)
 *   /compare          local OCR vs AI model hints (POST /compare → /a/:id)
 *   /ui-check         HTML, URL or screenshot (POST /ui-check → /ui/:id, or inline for a guest)
 *   /a/:id            one saved answer (owner or staff)
 *   /ui/:id           one saved UI check (owner or staff)
 *   /find, /read, /watch   the network tools (private search, receipts, camera)
 *   /people           the four face consents, each with its own signed switch
 *   /people/privacy   face retention, liveness and what never happens
 *   /review, /review/:id, /review/reports   the unsafe-image review (staff only)
 *   /developers       the API
 *   404
 */
const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');
const seo = require('openvibe-shared/seo');
const { asyncRouter } = require('./router');
const { createDiscoveryRoutes, homeJsonLd, DESCRIPTION } = require('./discovery');
const { sameOrigin } = require('./principal');
const { loadImage } = require('../vision/images');
const { check: uiCheck } = require('../vision/ui-check');
const { VisionError } = require('../vision/service');
const { html, raw, esc } = require('../render/html');
const { send } = require('../render/layout');
const { isStaff } = require('../identity/staff');
const views = require('../views');
const peopleViews = require('../views/people');
const reviewViews = require('../views/review');
const toolViews = require('../views/tools');

const PUBLIC_CACHE = 'public, max-age=60';
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const SAMPLE_IMAGES = { receipt: 'sample-receipt.png', sign: 'sample-sign.png' };

function createPageRoutes(ctx) {
    const { config, s, store, vision, review, ai, ocr, faces, networkTools, fetchImpl } = ctx;
    const r = asyncRouter();
    const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.images.maxMb * 1024 * 1024, files: 2 } });
    r.use(express.urlencoded({ extended: false, limit: '2mb' }));
    const base = () => String(config.baseUrl).replace(/\/+$/, '');
    const page = (req, res, o, status = 200) => send(res, status, { viewer: req.viewer, config, path: req.originalUrl, ...o });
    const signedIn = (req) => req.viewer && req.viewer.kind === 'user' && req.viewer.subject;
    const staffViewer = (req) => isStaff(req.viewer);
    const notFromHere = (req, res) => page(req, res, { title: 'Not from this site', body: raw(html`<div class="vi-wrap vi-page-pad vi-narrow"><div class="vi-empty"><h1>That came from somewhere else</h1><p class="vi-muted">Use the form on <a href="/">OpenVibe.Vision</a>.</p></div></div>`) }, 403);
    const uploadMiddleware = (req, res, next) => upload.single('image')(req, res, (err) => {
        if (!err) return next();
        if (err.code === 'LIMIT_FILE_SIZE') return page(req, res, { title: 'That image is too large', body: raw(views.formError(`The image is larger than ${config.images.maxMb} MB.`)) }, 413);
        return next(err);
    });
    const uploadWatchMiddleware = (req, res, next) => upload.fields([{ name: 'image', maxCount: 1 }, { name: 'previous_image', maxCount: 1 }])(req, res, (err) => {
        if (!err) return next();
        if (err.code === 'LIMIT_FILE_SIZE') return page(req, res, { title: 'That image is too large', body: raw(toolViews.watchView({ problem: `The image is larger than ${config.images.maxMb} MB.` })) }, 413);
        return next(err);
    });
    const bodyOf = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
    async function imageOf(req) {
        return await loadImage({ file: req.file && req.file.buffer, imageUrl: bodyOf(req).image_url, image: bodyOf(req).image, config, fetchImpl });
    }
    // The two sample pictures are served from public/img and read here on the server, so a person can tap a real
    // example without an upload and without the image URL fetch (which refuses private hosts).
    async function sampleImage(name) {
        if (!Object.prototype.hasOwnProperty.call(SAMPLE_IMAGES, name)) return null;
        const file = SAMPLE_IMAGES[name];
        return await loadImage({ file: await fs.promises.readFile(path.join(PUBLIC_DIR, 'img', file)), config, fetchImpl });
    }
    async function toolImage(req) {
        const example = bodyOf(req).example;
        if (typeof example === 'string' && Object.prototype.hasOwnProperty.call(SAMPLE_IMAGES, example)) return await sampleImage(example);
        return await imageOf(req);
    }
    // A person gets a plain sentence, not a model filename or an npm command. Operators still have the API's
    // machine code and the server log.
    const friendly = (err, fallback) => {
        if (!(err instanceof VisionError)) {
            console.warn(`[Vision] a tool failed: ${String(err && err.message || err).slice(0, 300)}`);
            return fallback;
        }
        if (['vision.detector_unavailable', 'vision.clip_unavailable', 'vision.ocr_unavailable', 'vision.model_unavailable'].includes(err.code)) {
            // The person reads one plain sentence; the operator needs the reason (12-10: Find said "not installed" while
            // the weights were there, and nothing in the log said why).
            console.warn(`[Vision] ${err.code}: ${String(err.message || '').slice(0, 300)}`);
            return 'The local engine for this tool is not installed on this host yet. Nothing was stored.';
        }
        if (err.code === 'vision.previous_required') return 'Add a previous still to compare a scene change.';
        if (err.code === 'vision.invalid_classes') return 'Choose between one and twenty things to watch for.';
        if (err.code === 'vision.ai_unavailable') return 'The AI fallback is not configured on this host. The local reader still works.';
        return err.detail || fallback;
    };
    const viewportOf = (req) => {
        const b = bodyOf(req);
        return { w: Math.max(160, Math.min(10000, Number(b.viewport_w) || 1280)), h: Math.max(160, Math.min(10000, Number(b.viewport_h) || 800)) };
    };
    const formError = (message, status = 400) => ({ message, status });

    // ── Home ─────────────────────────────────────────────────
    r.get('/', async (req, res) => {
        const benchmarks = await store.benchmarks({ limit: 6 }).catch(() => []);
        const home = views.home({ signedIn: Boolean(signedIn(req)), ai: ai.enabled, benchmarks });
        return page(req, res, {
            index: true, cache: PUBLIC_CACHE, title: null,
            description: DESCRIPTION,
            jsonLd: homeJsonLd(config),
            body: raw(home.body),
            inlineStyles: home.inlineStyles,
        });
    });

    r.get('/people', async (req, res) => page(req, res, { index: true, title: 'People and consent', description: 'Your choices for faces on OpenVibe: self verification, finding yourself, tagging the cast and grouping your private library, each off until you turn it on.', body: raw(peopleViews.people({
        signedIn: Boolean(signedIn(req)), consents: signedIn(req) ? await faces.listConsents(req.viewer.subject) : [],
        texts: faces.TEXT, regions: config.faces.allowedRegions,
    })) }));
    r.get('/people/privacy', (req, res) => page(req, res, { index: true, title: 'Face privacy', description: 'How OpenVibe.Vision handles faces: local processing, private links, how long anything is kept, erasure, and the uses that are never allowed.', body: raw(peopleViews.privacy()) }));
    r.post('/people/consent/:feature', async (req, res) => {
        if (!signedIn(req)) return page(req, res, { title: 'Sign in', body: raw(views.signIn({ title: 'People', text: 'Sign in to choose.', next: '/people' })) }, 401);
        if (!sameOrigin(req, config.baseUrl)) return notFromHere(req, res);
        try {
            if (req.body.enabled === 'yes') await faces.consent(req.viewer.subject, req.params.feature, {
                signedName: req.body.signed_name, textVersion: req.body.text_version, channel: req.body.channel,
                adult: req.body.adult === 'true', region: req.body.region,
            });
            else await faces.revoke(req.viewer.subject, req.params.feature, req.body.channel);
            return res.redirect(303, '/people');
        } catch (err) { return page(req, res, { title: 'People', body: raw(views.formError(err.detail || 'That choice could not be saved.')) }, err.status || 400); }
    });
    r.post('/people/enrol/:feature', uploadMiddleware, async (req, res) => {
        if (!signedIn(req)) return page(req, res, { title: 'Sign in', body: raw(views.signIn({ title: 'People', text: 'Sign in to enrol.', next: '/people' })) }, 401);
        if (!sameOrigin(req, config.baseUrl)) return notFromHere(req, res);
        try { await faces.enrol(req.viewer.subject, req.params.feature, (await imageOf(req)).buffer, req.body.channel); return res.redirect(303, '/people'); }
        catch (err) { return page(req, res, { title: 'People', body: raw(views.formError(err.detail || err.message || 'Enrolment failed.')) }, err.status || 400); }
    });

    // ── The three task pages ─────────────────────────────────
    // Each is one input and its result. /read works for anyone (local OCR); /find searches only the signed-in
    // person's own index; /watch is open object detection with no templates and no identity.
    // Indexable (the sitemap lists them; the owner, 11-21: "Everything should be just crawlable"): a crawler sees the
    // signed-out page, which says what the tool does.
    const toolMeta = (title, pagePath, description) => ({
        index: true, title, cache: PUBLIC_CACHE, description,
        jsonLd: [seo.jsonLd.webPage({ name: title, url: `${base()}${pagePath}`, description, siteUrl: base() })],
    });

    const findMeta = () => toolMeta('Find a picture by words', '/find', 'Search only your own pictures by describing them. Private results, owner-checked on every read.');
    const FIND_NOTICES = { added: 'Added to your Find. Describe it above to find it again.', removed: 'Taken out of your Find.', gone: 'That picture was already out of your Find.' };
    r.get('/find', async (req, res) => {
        const q = String(req.query.q || '').slice(0, 500);
        const notice = signedIn(req) && Object.prototype.hasOwnProperty.call(FIND_NOTICES, req.query.done) ? FIND_NOTICES[req.query.done] : null;
        let result = null; let problem = null;
        if (q && signedIn(req)) {
            try { result = await networkTools.find(req.viewer.subject, q); }
            catch (err) { problem = friendly(err, 'Those pictures could not be searched just now.'); }
        }
        return page(req, res, {
            ...toolMeta('Find a picture by words', '/find', 'Search only your own pictures by describing them. Private results, owner-checked on every read.'),
            body: raw(toolViews.find({ signedIn: Boolean(signedIn(req)), q, result, problem, notice })),
        });
    });
    // The owner adds one of their own pictures to their Find (12-23, plan 385: a private Pics upload never reached Find
    // and the page had no way to add one). Only the CLIP embedding is kept, under the signed-in account; the id comes from
    // the picture's hash, so a second send of the same picture changes the one row instead of adding another.
    r.post('/find/add', uploadMiddleware, async (req, res) => {
        if (!signedIn(req)) return page(req, res, { title: 'Sign in', body: raw(views.signIn({ title: 'Find a picture', text: 'Adding a picture to your Find needs an OpenVibe sign-in.', next: '/find' })) }, 401);
        if (!sameOrigin(req, config.baseUrl)) return notFromHere(req, res);
        const addProblem = (problem, status) => page(req, res, { ...findMeta(), body: raw(toolViews.find({ signedIn: true, problem })) }, status);
        // Like POST /api/v1/index: the owner's own bytes only, never a URL Vision would fetch and file under them.
        if (bodyOf(req).image_url) return addProblem('Add a picture from your device; Find does not fetch a picture from a link. Nothing was stored.', 400);
        try {
            const image = await imageOf(req);
            const link = String(bodyOf(req).link || '').trim();
            await networkTools.index(req.viewer.subject, `own-${String(image.sha256).slice(0, 24)}`, image, link || null);
            return res.redirect(303, '/find?done=added');
        } catch (err) {
            // A missing, unreadable or oversized picture is the sender's to fix (400/413, as the API answers), not a fault here.
            if (err && typeof err.code === 'string' && /^image\./.test(err.code)) {
                const text = err.code === 'image.required' ? 'Choose a picture to add.' : `${String(err.message || 'That picture could not be read').replace(/^./, (c) => c.toUpperCase())}.`;
                return addProblem(`${text} Nothing was stored.`, err.code === 'image.too_large' ? 413 : 400);
            }
            return addProblem(friendly(err, 'That picture could not be added. Nothing was stored.'), err instanceof VisionError ? err.status : 500);
        }
    });
    r.post('/find/remove', async (req, res) => {
        if (!signedIn(req)) return page(req, res, { title: 'Sign in', body: raw(views.signIn({ title: 'Find a picture', text: 'Sign in to change your Find.', next: '/find' })) }, 401);
        if (!sameOrigin(req, config.baseUrl)) return notFromHere(req, res);
        try {
            const out = await networkTools.unindex(req.viewer.subject, bodyOf(req).item_id);
            return res.redirect(303, `/find?done=${out.removed ? 'removed' : 'gone'}`);
        } catch (err) {
            return page(req, res, { ...findMeta(), body: raw(toolViews.find({ signedIn: true, problem: friendly(err, 'That picture could not be taken out just now.') })) }, err instanceof VisionError ? err.status : 500);
        }
    });
    r.post('/find', uploadMiddleware, async (req, res) => {
        if (!signedIn(req)) return page(req, res, { title: 'Sign in', body: raw(views.signIn({ title: 'Find a picture', text: 'Searching your own pictures needs an OpenVibe sign-in.', next: '/find' })) }, 401);
        if (!sameOrigin(req, config.baseUrl)) return notFromHere(req, res);
        try {
            const out = await networkTools.find(req.viewer.subject, await imageOf(req));
            return page(req, res, {
                ...toolMeta('Find a picture by words', '/find', 'Search only your own pictures by describing them. Private results, owner-checked on every read.'),
                body: raw(toolViews.find({ signedIn: true, result: out, byImage: true })),
            });
        } catch (err) {
            return page(req, res, {
                ...toolMeta('Find a picture by words', '/find', 'Search only your own pictures by describing them. Private results, owner-checked on every read.'),
                body: raw(toolViews.find({ signedIn: true, problem: friendly(err, 'That picture could not be searched.') })),
            }, err instanceof VisionError ? err.status : 500);
        }
    });

    r.get('/read', (req, res) => page(req, res, {
        ...toolMeta('Read text from a picture', '/read', 'Read receipts, signs, screenshots and labels with the local OCR engine. Free, and the picture is not stored.'),
        body: raw(toolViews.readView({ signedIn: Boolean(signedIn(req)), ai: ai.enabled })),
    }));
    r.post('/read', uploadMiddleware, async (req, res) => {
        if (signedIn(req) && !sameOrigin(req, config.baseUrl)) return notFromHere(req, res);
        const b = bodyOf(req);
        const fallback = b.fallback === '1' || b.fallback === 'true' || b.fallback === 'on';
        try {
            const image = await toolImage(req);
            const out = await vision.ocr({
                requester: signedIn(req) ? `user:${req.viewer.subject}` : 'anonymous',
                subject: signedIn(req) ? req.viewer.subject : null,
                image, lang: b.lang, fallback: Boolean(signedIn(req)) && fallback, model: b.model,
            });
            return page(req, res, {
                ...toolMeta('Read text from a picture', '/read', 'Read receipts, signs, screenshots and labels with the local OCR engine. Free, and the picture is not stored.'),
                body: raw(toolViews.readView({ signedIn: Boolean(signedIn(req)), ai: ai.enabled, result: out, values: { lang: b.lang } })),
            });
        } catch (err) {
            return page(req, res, {
                ...toolMeta('Read text from a picture', '/read', 'Read receipts, signs, screenshots and labels with the local OCR engine. Free, and the picture is not stored.'),
                body: raw(toolViews.readView({ signedIn: Boolean(signedIn(req)), ai: ai.enabled, problem: friendly(err, 'That picture could not be read.'), values: { lang: b.lang } })),
            }, err instanceof VisionError ? err.status : 500);
        }
    });

    r.get('/watch', (req, res) => page(req, res, {
        ...toolMeta('Watch a camera still', '/watch', 'Drop a camera still and find a package, a delivery, a person or a car. Local detection; the picture is not stored.'),
        body: raw(toolViews.watchView({})),
    }));
    r.post('/watch', uploadWatchMiddleware, async (req, res) => {
        if (signedIn(req) && !sameOrigin(req, config.baseUrl)) return notFromHere(req, res);
        const b = bodyOf(req);
        const classes = [...new Set((Array.isArray(b.classes) ? b.classes : b.classes == null ? [] : [b.classes])
            .flatMap((x) => String(x).split(','))
            .map((x) => x.trim().toLowerCase())
            .filter(Boolean))].slice(0, 20);
        if (!classes.length) {
            return page(req, res, {
                ...toolMeta('Watch a camera still', '/watch', 'Drop a camera still and find a package, a delivery, a person or a car. Local detection; the picture is not stored.'),
                body: raw(toolViews.watchView({ problem: 'Choose at least one thing to watch for.', values: { classes } })),
            }, 400);
        }
        const files = req.files || {};
        const imageFile = files.image && files.image[0];
        if (!imageFile) {
            return page(req, res, {
                ...toolMeta('Watch a camera still', '/watch', 'Drop a camera still and find a package, a delivery, a person or a car. Local detection; the picture is not stored.'),
                body: raw(toolViews.watchView({ problem: 'Drop a camera still first.', values: { classes } })),
            }, 400);
        }
        try {
            const image = await loadImage({ file: imageFile.buffer, config, fetchImpl });
            const previousFile = files.previous_image && files.previous_image[0];
            const previous = previousFile ? await loadImage({ file: previousFile.buffer, config, fetchImpl }) : null;
            const out = await networkTools.watch(image, classes, previous);
            return page(req, res, {
                ...toolMeta('Watch a camera still', '/watch', 'Drop a camera still and find a package, a delivery, a person or a car. Local detection; the picture is not stored.'),
                body: raw(toolViews.watchView({ result: out, values: { classes } })),
            });
        } catch (err) {
            return page(req, res, {
                ...toolMeta('Watch a camera still', '/watch', 'Drop a camera still and find a package, a delivery, a person or a car. Local detection; the picture is not stored.'),
                body: raw(toolViews.watchView({ problem: friendly(err, 'That still could not be checked.'), values: { classes } })),
            }, err instanceof VisionError ? err.status : 500);
        }
    });

    // ── Ask ──────────────────────────────────────────────────
    r.get('/ask', (req, res) => page(req, res, {
        index: true, cache: PUBLIC_CACHE, title: 'Ask a picture',
        description: 'Upload an image or paste a public image URL and ask what it shows: describe, read, translate, identify or count.',
        body: raw(views.ask({ signedIn: Boolean(signedIn(req)), ai: ai.enabled })),
    }));
    r.post('/ask', uploadMiddleware, async (req, res) => {
        if (!signedIn(req)) return page(req, res, { title: 'Ask a picture', body: raw(views.signIn({ title: 'Ask a picture', text: 'An answer saved to your account needs an OpenVibe sign-in.', next: '/ask' })) }, 401);
        if (!sameOrigin(req, config.baseUrl)) return notFromHere(req, res);
        const b = bodyOf(req);
        try {
            const image = await imageOf(req);
            const out = await vision.ask({
                requester: `user:${req.viewer.subject}`, subject: req.viewer.subject, image,
                task: b.task || 'ask', question: b.question || b.q || '', mode: b.mode || 'auto', lang: b.lang, model: b.model,
            });
            return res.redirect(303, `/a/${encodeURIComponent(out.id)}`);
        } catch (err) {
            return page(req, res, { title: 'Ask a picture', body: raw(views.ask({ signedIn: true, ai: ai.enabled, problem: err instanceof VisionError ? err.detail : 'That request could not be answered.', values: { question: b.question || b.q || '', task: b.task || 'ask', mode: b.mode || 'auto', image_url: b.image_url || '' } })) }, err instanceof VisionError ? err.status : 500);
        }
    });

    // ── OCR ──────────────────────────────────────────────────
    r.get('/ocr', (req, res) => page(req, res, {
        index: true, cache: PUBLIC_CACHE, title: 'OCR with an AI fallback',
        description: 'Local Tesseract OCR first: read a receipt, a sign or a screenshot on this host, with no model call.',
        body: raw(views.ocr({ signedIn: Boolean(signedIn(req)), ai: ai.enabled })),
    }));
    r.post('/ocr', uploadMiddleware, async (req, res) => {
        if (signedIn(req) && !sameOrigin(req, config.baseUrl)) return notFromHere(req, res);
        const b = bodyOf(req);
        const fallback = b.fallback === '1' || b.fallback === 'true' || b.fallback === 'on';
        if (!signedIn(req) && fallback) return page(req, res, { title: 'Read text from a picture', body: raw(views.ocr({ signedIn: false, ai: ai.enabled, problem: 'The AI fallback needs a signed-in account. Local OCR runs without one.' })) }, 401);
        try {
            const image = await imageOf(req);
            const out = await vision.ocr({
                requester: signedIn(req) ? `user:${req.viewer.subject}` : 'anonymous', subject: signedIn(req) ? req.viewer.subject : null,
                image, lang: b.lang, fallback: signedIn(req) && fallback, model: b.model,
            });
            if (signedIn(req)) return res.redirect(303, `/a/${encodeURIComponent(out.id)}`);
            return page(req, res, { title: 'Read text from a picture', body: raw(views.ocr({ signedIn: false, ai: ai.enabled, result: out })) });
        } catch (err) {
            return page(req, res, { title: 'Read text from a picture', body: raw(views.ocr({ signedIn: Boolean(signedIn(req)), ai: ai.enabled, problem: err instanceof VisionError ? err.detail : 'That image could not be read.' })) }, err instanceof VisionError ? err.status : 500);
        }
    });

    // ── Compare ──────────────────────────────────────────────
    r.get('/compare', async (req, res) => {
        let models = [];
        try { models = ai.enabled ? await ai.offeredModelsCached({ maxWaitMs: 2000 }) : []; } catch { models = []; }
        return page(req, res, {
            index: true, cache: PUBLIC_CACHE, title: 'Compare models side by side',
            description: 'Run the same image through the local OCR reader and through OpenVibe.AI, and compare the answer, cost and latency side by side.',
            body: raw(views.compare({ signedIn: Boolean(signedIn(req)), ai: ai.enabled, models, configured: config.ai.models })),
        });
    });
    r.post('/compare', uploadMiddleware, async (req, res) => {
        if (!signedIn(req)) return page(req, res, { title: 'Compare models', body: raw(views.signIn({ title: 'Compare models', text: 'A compare spends an AI run, so it needs an OpenVibe account.', next: '/compare' })) }, 401);
        if (!sameOrigin(req, config.baseUrl)) return notFromHere(req, res);
        const b = bodyOf(req);
        const models = b.models == null ? [] : (Array.isArray(b.models) ? b.models : [b.models]);
        try {
            const image = await imageOf(req);
            const out = await vision.compare({
                requester: `user:${req.viewer.subject}`, subject: req.viewer.subject, image,
                task: b.task || 'ask', question: b.question || b.q || '', models, lang: b.lang,
            });
            return res.redirect(303, `/a/${encodeURIComponent(out.id)}`);
        } catch (err) {
            return page(req, res, { title: 'Compare models', body: raw(views.compare({ signedIn: true, ai: ai.enabled, models: [], configured: config.ai.models, problem: err instanceof VisionError ? err.detail : 'That compare could not run.', values: { question: b.question || '', task: b.task || 'ask', image_url: b.image_url || '' } })) }, err instanceof VisionError ? err.status : 500);
        }
    });

    // ── UI check ─────────────────────────────────────────────
    r.get('/ui-check', (req, res) => page(req, res, {
        index: true, cache: PUBLIC_CACHE, title: 'Check a page for UI faults',
        description: 'Overflow, cut-off text, low contrast, overlap and layering faults from HTML, a URL or a screenshot. The API Design\'s Arena calls.',
        body: raw(views.uiCheck({ signedIn: Boolean(signedIn(req)) })),
    }));
    r.post('/ui-check', uploadMiddleware, async (req, res) => {
        if (signedIn(req) && !sameOrigin(req, config.baseUrl)) return notFromHere(req, res);
        const b = bodyOf(req);
        const viewport = viewportOf(req);
        try {
            let out; let image = null; let source = 'html';
            if (req.file || b.image || b.image_url) {
                image = await imageOf(req); source = 'screenshot';
                out = await uiCheck({ imageBuffer: image.buffer, viewport, ocr, maxFindings: config.ui.maxFindings });
            } else if (b.html) {
                if (Buffer.byteLength(String(b.html), 'utf8') > config.ui.maxHtmlBytes) throw new VisionError(413, 'vision.ui_too_large', 'that HTML is larger than the UI check limit');
                out = await uiCheck({ html: String(b.html), viewport, maxFindings: config.ui.maxFindings });
            } else if (b.url) {
                source = 'url';
                out = await uiCheck({ url: String(b.url), viewport, config, fetchImpl, maxFindings: config.ui.maxFindings });
            } else {
                throw new VisionError(400, 'vision.invalid', 'send HTML, a URL or a screenshot');
            }
            const saved = signedIn(req) ? await store.saveUiCheck({
                subject: req.viewer.subject, requester: `user:${req.viewer.subject}`, source: out.source,
                url: out.url || null, imageSha256: image ? image.sha256 : null, viewport: out.viewport,
                engine: out.engine, findings: out.findings, summary: out,
            }) : null;
            if (saved) return res.redirect(303, `/ui/${encodeURIComponent(saved.id)}`);
            return page(req, res, { title: 'Check a page for UI faults', body: raw(views.uiCheck({ signedIn: false, result: out })) });
        } catch (err) {
            return page(req, res, { title: 'Check a page for UI faults', body: raw(views.uiCheck({ signedIn: Boolean(signedIn(req)), problem: err instanceof VisionError ? err.detail : (err && err.code ? err.message : 'That page could not be checked.'), values: { html: b.html || '', url: b.url || '', viewport_w: viewport.w, viewport_h: viewport.h } })) }, err instanceof VisionError ? err.status : 400);
        }
    });

    // ── One saved answer / UI check ──────────────────────────
    r.get('/a/:id', async (req, res) => {
        const row = await store.answerById(String(req.params.id || ''));
        if (!row) return notFound(req, res);
        const owner = await store.answerSubject(row.id);
        const mine = Boolean(signedIn(req) && owner && req.viewer.subject === owner);
        if (!mine && !staffViewer(req)) return notFound(req, res);
        return page(req, res, { title: row.task === 'ocr' ? 'An OCR answer' : 'An answer', body: raw(views.answer({ a: row, mine })), cache: null });
    });
    r.get('/ui/:id', async (req, res) => {
        const row = await store.uiCheckById(String(req.params.id || ''));
        if (!row) return notFound(req, res);
        const owner = await store.uiCheckSubject(row.id);
        const mine = Boolean(signedIn(req) && owner && req.viewer.subject === owner);
        if (!mine && !staffViewer(req)) return notFound(req, res);
        return page(req, res, { title: 'A UI check', body: raw(views.uiCheckResult({ c: row, mine })), cache: null });
    });

    // ── Unsafe-image review (VIS-6, staff) ───────────────────
    // Exactly three categories. The queue and the decision form are staff-only; the API is where a service
    // sends an image and where the same three categories are enforced in code.
    const staffPage = (req, res) => {
        if (!signedIn(req)) {
            page(req, res, { title: 'Sign in', body: raw(views.signIn({ title: 'Review', text: 'The unsafe-image review queue is for OpenVibe staff.', next: '/review' })) }, 401);
            return false;
        }
        if (!staffViewer(req)) {
            page(req, res, { title: 'Staff only', body: raw(html`<div class="vi-wrap vi-page-pad vi-narrow"><div class="vi-empty"><h1>Staff only</h1><p>The unsafe-image review queue is for OpenVibe staff. Your role is <code>${esc(req.viewer.role || 'user')}</code>.</p><a class="vi-btn" href="/">Back to Vision</a></div></div>`) }, 403);
            return false;
        }
        return true;
    };
    const reviewCategory = (v) => (reviewViews.PLAIN[String(v || '')] ? String(v) : null);
    const reviewProblem = (err) => (err instanceof VisionError ? err.detail : 'That review could not be saved.');

    r.get('/review', async (req, res) => {
        if (!staffPage(req, res)) return;
        const category = reviewCategory(req.query.category);
        const [reviews, counts, reports] = await Promise.all([
            store.listReviews({ category, limit: 100 }),
            store.reviewCounts(),
            store.listOperatorReports({ status: 'open', limit: 10 }),
        ]);
        return page(req, res, {
            title: 'Unsafe-image review', cache: null,
            body: raw(reviewViews.queue({ reviews, counts, category, reports, saved: req.query.saved === '1' })),
        });
    });
    r.get('/review/reports', async (req, res) => {
        if (!staffPage(req, res)) return;
        const status = ['open', 'resolved', 'dismissed', 'all'].includes(String(req.query.status || '')) ? String(req.query.status) : 'open';
        const reports = await store.listOperatorReports({ status: status === 'all' ? null : status, limit: 200 });
        return page(req, res, { title: 'Operator reports', cache: null, body: raw(reviewViews.reports({ reports })) });
    });
    r.get('/review/:id', async (req, res) => {
        if (!staffPage(req, res)) return;
        const row = await store.reviewWithReport(String(req.params.id || ''));
        if (!row) return notFound(req, res);
        return page(req, res, { title: 'Review one image', cache: null, body: raw(reviewViews.item({ review: row, saved: req.query.saved === '1' })) });
    });
    r.post('/review/:id/decide', async (req, res) => {
        if (!staffPage(req, res)) return;
        if (!sameOrigin(req, config.baseUrl)) return notFromHere(req, res);
        const category = reviewCategory(bodyOf(req).category);
        try {
            if (!category) throw new VisionError(400, 'vision.review_invalid_category', 'Choose one of the three categories.');
            await review.decide(String(req.params.id || ''), category, req.viewer.subject);
            return res.redirect(303, `/review/${encodeURIComponent(String(req.params.id))}?saved=1`);
        } catch (err) {
            const row = await store.reviewWithReport(String(req.params.id || ''));
            return page(req, res, { title: 'Review one image', cache: null, body: raw(reviewViews.item({ review: row, problem: reviewProblem(err) })) }, err instanceof VisionError ? err.status : 400);
        }
    });

    r.post('/review/:id/reveal', async (req, res) => {
        if (!staffPage(req, res)) return;
        if (!sameOrigin(req, config.baseUrl)) return notFromHere(req, res);
        const row = await store.reviewWithReport(String(req.params.id || ''));
        if (!row) return notFound(req, res);
        try {
            const revealed = await review.reveal(row.id, req.viewer.subject);
            const updated = await store.reviewWithReport(row.id);
            return page(req, res, { title: 'Review one image', cache: null, body: raw(reviewViews.item({ review: updated || row, revealed })) });
        } catch (err) {
            return page(req, res, { title: 'Review one image', cache: null, body: raw(reviewViews.item({ review: row, problem: reviewProblem(err) })) }, err instanceof VisionError ? err.status : 502);
        }
    });

    // ── Developers ───────────────────────────────────────────
    r.get('/developers', (req, res) => page(req, res, {
        index: true, cache: PUBLIC_CACHE, title: 'The OpenVibe.Vision API',
        description: 'Ask, OCR, compare and the UI check as JSON. Design\'s Arena calls POST /api/v1/ui-check with vision.ui.check.',
        jsonLd: [seo.jsonLd.webPage({ name: 'The OpenVibe.Vision API', url: `${base()}/developers`, description: 'Ask a picture, OCR, compare and the UI check as JSON.', siteUrl: base() })],
        body: raw(views.developers({ ai: ai.enabled, models: config.ai.models })),
    }));

    r.use(createDiscoveryRoutes(ctx));

    function notFound(req, res) {
        return page(req, res, { title: 'Not found', body: raw(views.notFound()) }, 404);
    }
    return r;
}

module.exports = { createPageRoutes };
