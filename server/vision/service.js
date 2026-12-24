'use strict';

/**
 * The v1 engine chooser. Cheapest first, as the plan says: the local OCR reader answers a read task when it can;
 * otherwise OpenVibe.AI's routed vision model answers. Every result carries the engine/model that actually
 * answered, the reason it was chosen, the measured latency and the cost AI reported (0 for local).
 *
 * compare runs the same image through the local reader and one or more AI hints side by side, records each
 * sample and stores the aggregate. A model hint is never reported as the answerer: AI's provenance wins.
 */
const contracts = require('openvibe-contracts');
const { AiError } = require('./ai');
const { forModel } = require('./images');

class VisionError extends Error {
    constructor(status, code, detail, extra = {}) {
        super(detail || code);
        this.name = 'VisionError';
        this.status = status;
        this.code = code;
        this.detail = detail || code;
        this.extra = extra;
    }
}

const TASKS = new Set(['ask', 'describe', 'identify', 'count', 'translate', 'ocr', 'compare', 'meal', 'surroundings', 'plant', 'landmark', 'components']);
// VIS-6 wave 2: tasks whose prompt says everything (server/vision/ai.js TASK_PROMPTS), so they need no question. Each
// always goes to the routed model: the local OCR reader cannot answer them.
const PROMPTED = new Set(['meal', 'surroundings', 'plant', 'landmark', 'components']);
// The tasks a compare runs: vision.compare-request@1's enum, which is also what vision_compare_samples accepts (0001).
// A prompted task (meal, plant, …) is not one: it is refused before any engine runs, never saved as "ask".
const COMPARE_TASKS = Object.freeze([...contracts.schema('vision.compare-request@1').properties.task.enum]);
const READ_RE = /\b(read|say|says|said|text|word|words|label|labels|sign|signs|receipt|receipts|handwriting|ocr|written|print|printed|translate|translation|caption|menu|address|number)\b/i;
const NON_RETAINING_FALLBACK_DETAIL = 'fallback cannot be combined with retain=false: OpenVibe.AI stores the text it answers; use the local reader without fallback or omit retain to allow the AI fallback';

function isReadTask(task, question) {
    if (task === 'ocr') return true;
    // Local OCR can read the words, but it cannot translate them: a translate task (or a question that asks for a
    // translation) goes to the model when auto mode is on. mode=local still returns the reading, and says so.
    if (task === 'translate' || PROMPTED.has(task)) return false;
    if (/\btranslate|translation\b/i.test(String(question || ''))) return false;
    return task === 'ask' && READ_RE.test(String(question || ''));
}

function asTask(value) {
    const t = String(value || 'ask').toLowerCase();
    return TASKS.has(t) ? t : null;
}

function createVision({ config, s, images, ocr, ai, store, log = console }) {
    const maxAiSamples = 3;

    function localResult(image, task, { question = null, lang = null, startedAt = Date.now(), signal } = {}) {
        return ocr.recognize(image.buffer, { lang, signal }).then((r) => ({
            engine: 'local',
            ok: Boolean(r.ok && String(r.text || '').trim()),
            readOk: Boolean(r.ok),
            text: r.ok ? String(r.text || '').trim() : null,
            model: r.ok ? 'tesseract' : null,
            provider: 'local',
            route: 'local.ocr',
            reason: r.ok ? 'the local OCR reader answered the read task; no model was called' : null,
            costUsd: 0,
            ms: Number(r.ms) || (Date.now() - startedAt),
            errorCode: r.ok ? null : r.code,
            detail: r.ok ? null : r.detail,
            confidence: r.ok ? r.confidence : null,
            words: r.ok ? r.words : [],
            version: r.ok ? r.version : null,
            question,
        }));
    }

    async function aiResult(image, task, { question = null, model = null, maxQuestion, maxTokens } = {}) {
        const normal = await forModel(image.buffer);
        const started = Date.now();
        try {
            const a = await ai.answer({ dataUrl: normal.dataUrl, task, question, model, maxQuestion, maxTokens });
            return {
                engine: 'ai', ok: true, text: a.text, model: a.model, provider: a.provider, route: a.route,
                reason: a.reason, costUsd: a.costUsd, ms: a.ms || (Date.now() - started), errorCode: null,
                detail: null, runId: a.runId, synthetic: a.synthetic, usage: a.usage,
            };
        } catch (err) {
            const code = (err && err.code) || 'vision.ai_failed';
            const detail = (err && (err.detail || err.message)) || 'OpenVibe.AI did not answer';
            return { engine: 'ai', ok: false, text: null, model: model || null, provider: null, route: null, reason: null, costUsd: 0, ms: Date.now() - started, errorCode: code, detail: String(detail).slice(0, 500) };
        }
    }

    /**
     * ask: one image, one question. `mode`:
     *   auto (default)  local OCR for a read task when it finds text, else AI
     *   local           local OCR only; never a model
     *   ai              AI directly (the caller knows it needs a model), OCR task still prompts a read
     */
    async function ask({ requester, subject = null, image, task = 'ask', question = '', mode = 'auto', lang = null, model = null }) {
        const t = asTask(task);
        if (!t || t === 'compare') throw new VisionError(400, 'vision.invalid_task', 'task must be ask, describe, identify, count, translate, ocr, meal, surroundings, plant, landmark or components');
        if (mode !== 'auto' && mode !== 'local' && mode !== 'ai') throw new VisionError(400, 'vision.invalid_mode', 'mode must be auto, local or ai');
        const started = Date.now();
        const q = String(question || '').trim().slice(0, 2000);
        if (t !== 'describe' && t !== 'ocr' && !PROMPTED.has(t) && !q && mode !== 'local') throw new VisionError(400, 'vision.question_required', 'ask, identify, count and translate need a question');
        if (PROMPTED.has(t) && mode === 'local') throw new VisionError(400, 'vision.needs_model', `${t} needs the routed model: the local OCR reader cannot answer it`);

        let local = null;
        if (mode !== 'ai' && (isReadTask(t, q) || mode === 'local')) {
            local = await localResult(image, t, { question: q, lang, startedAt: started });
        } else if (mode === 'local' && t !== 'ocr') {
            local = await localResult(image, t, { question: q, lang, startedAt: started });
        }

        let chosen = null;
        if (mode === 'local' || (local && local.ok && mode === 'auto')) {
            chosen = local || await localResult(image, t, { question: q, lang, startedAt: started });
            if (!chosen.ok && mode === 'local') throw new VisionError(502, chosen.errorCode || 'vision.ocr_failed', chosen.detail || 'the local OCR engine could not read that image');
        } else {
            if (!ai.enabled) {
                if (local && local.ok) chosen = local;
                else throw new VisionError(503, 'vision.ai_unavailable', 'OpenVibe.AI is not configured and the local OCR reader found no text for this task');
            } else {
                chosen = await aiResult(image, t, { question: q, model });
                if (!chosen.ok) {
                    if (local && local.ok) chosen = local;
                    else throw new VisionError(chosen.errorCode === 'vision.ai_unavailable' ? 503 : 502, chosen.errorCode || 'vision.ai_failed', chosen.detail || 'OpenVibe.AI did not answer');
                }
            }
        }

        const latency = Date.now() - started;
        const answer = {
            engine: chosen.engine, model: chosen.model, provider: chosen.provider, route: chosen.route,
            reason: chosen.reason || (chosen.engine === 'local' ? 'the local OCR reader was the cheapest engine that could answer' : 'OpenVibe.AI routed the task to the model that answered'),
            confidence: chosen.confidence == null ? null : chosen.confidence,
            ...(chosen.words && chosen.words.length ? { words: chosen.words.slice(0, 200) } : {}),
            ...(chosen.runId ? { run_id: chosen.runId } : {}),
            ...(chosen.usage ? { usage: chosen.usage } : {}),
        };
        const text = chosen.text;
        const saved = await store.saveAnswer({
            subject, requester, task: t, question: q || null, mode, image,
            text, answer, model: chosen.model, provider: chosen.provider, route: chosen.route, reason: answer.reason,
            costUsd: chosen.costUsd, latencyMs: latency,
        });
        return { ...saved, engine: chosen.engine, confidence: chosen.confidence == null ? null : chosen.confidence };
    }

    /**
     * OCR: local first; `fallback: true` asks AI only when the local reader found nothing usable.
     * `retain: false` is a non-retaining read: no vision_answers row (no text, words or image metadata is
     * stored) and the result carries id:null, retained:false and the same fields consumers need. A local pass
     * that ran cleanly but found no text is a confirmed blank (201 blank:true, empty:true) for a non-retaining
     * read; the default retained read keeps its existing 502 for that case. Non-retaining OCR does not permit
     * the AI fallback: OpenVibe.AI stores the text it answers, so `fallback: true` with `retain: false` is
     * refused with a 400 before OCR or AI runs.
     */
    async function ocrImage({ requester, subject = null, image, lang = null, fallback = false, model = null, retain = true, signal }) {
        const wantsFallback = fallback === true || fallback === '1' || fallback === 'true';
        const retainResult = !(retain === false || retain === 0 || retain === 'false' || retain === '0');
        if (wantsFallback && !retainResult) {
            throw new VisionError(400, 'vision.invalid_request', NON_RETAINING_FALLBACK_DETAIL);
        }
        const started = Date.now();
        const mode = wantsFallback ? 'auto' : 'local';
        const local = await localResult(image, 'ocr', { lang, startedAt: started, signal });
        let chosen = local;
        if ((!local.ok || !String(local.text || '').trim()) && wantsFallback) {
            if (ai.enabled) chosen = await aiResult(image, 'ocr', { question: 'Read all visible text verbatim.', model });
            if (!chosen.ok && local.ok) chosen = local;
        }
        let confirmedBlank = false;
        if (!chosen.ok) {
            if (!retainResult && chosen === local && local.readOk) {
                confirmedBlank = true;
            } else {
                const status = chosen.errorCode === 'vision.ai_unavailable' || chosen.errorCode === 'vision.ocr_unavailable' ? 503 : 502;
                throw new VisionError(status, chosen.errorCode || 'vision.ocr_failed', chosen.detail || 'no local OCR text was found');
            }
        }
        const latencyMs = Math.max(0, Math.round(Date.now() - started));
        const createdAt = new Date().toISOString();
        if (confirmedBlank) {
            const answer = {
                engine: 'local', model: 'tesseract', provider: 'local', route: 'local.ocr',
                reason: 'the local OCR reader found no text', confidence: 0, words: [],
            };
            return {
                id: null, task: 'ocr', question: null, mode,
                source: image.source, source_url: image.sourceUrl || null,
                image_sha256: image.sha256, image_mime: image.mime, image_bytes: image.bytes,
                text: '', blank: true, empty: true, answer,
                model: 'tesseract', engine: 'local', confidence: 0,
                provider: 'local', route: 'local.ocr', reason: answer.reason,
                cost_usd: 0, latency_ms: latencyMs, created_at: createdAt, retained: false,
            };
        }
        const text = chosen.text;
        const answer = {
            engine: chosen.engine, model: chosen.model, provider: chosen.provider, route: chosen.route,
            reason: chosen.reason || (chosen.engine === 'local' ? 'the local OCR reader answered first' : 'the local OCR reader found no text, so OpenVibe.AI was asked'),
            confidence: chosen.confidence == null ? null : chosen.confidence,
            ...(chosen.words && chosen.words.length ? { words: chosen.words.slice(0, 500) } : {}),
            ...(chosen.runId ? { run_id: chosen.runId } : {}),
        };
        if (!retainResult) {
            if (chosen.engine === 'local' && !Array.isArray(answer.words)) answer.words = [];
            return {
                id: null, task: 'ocr', question: null, mode,
                source: image.source, source_url: image.sourceUrl || null,
                image_sha256: image.sha256, image_mime: image.mime, image_bytes: image.bytes,
                text, answer,
                model: chosen.model, engine: chosen.engine,
                provider: chosen.provider, route: chosen.route, reason: answer.reason,
                confidence: chosen.confidence == null ? null : chosen.confidence,
                cost_usd: Math.max(0, Number(chosen.costUsd) || 0),
                latency_ms: latencyMs, created_at: createdAt, retained: false,
            };
        }
        const saved = await store.saveAnswer({
            subject, requester, task: 'ocr', question: null, mode,
            image, text, answer, model: chosen.model, provider: chosen.provider, route: chosen.route, reason: answer.reason,
            costUsd: chosen.costUsd, latencyMs,
        });
        return { ...saved, engine: chosen.engine, confidence: chosen.confidence == null ? null : chosen.confidence };
    }

    /**
     * compare: local OCR and AI runs on the same image. `models` are hints; when empty, the AI route's offered
     * models are read (up to three) and one AI run is made for each distinct hint. AI's provenance is recorded.
     */
    async function compare({ requester, subject = null, image, task = 'ask', question = '', models = [], lang = null }) {
        const t = asTask(task);
        if (!t || !COMPARE_TASKS.includes(t)) throw new VisionError(400, 'vision.invalid_task', 'compare needs ask, describe, identify, count, translate or ocr');
        const started = Date.now();
        const q = String(question || '').trim().slice(0, 2000) || 'Read this image and describe what it shows.';
        const samples = [];
        const local = await localResult(image, t, { question: q, lang, startedAt: started });
        samples.push({ engine: 'local', requestedModel: 'tesseract', model: local.model, provider: local.provider, route: local.route, ok: local.ok, text: local.text, costUsd: local.costUsd, ms: local.ms, errorCode: local.errorCode });

        if (ai.enabled) {
            let hints = (Array.isArray(models) ? models : []).map((m) => String(m || '').trim()).filter(Boolean).slice(0, maxAiSamples);
            if (!hints.length) {
                const offered = ai.offeredModelsCached ? await ai.offeredModelsCached({ maxWaitMs: 5000 }) : await ai.offeredModels();
                hints = (offered.length ? offered : [{ provider: 'ai', model: null }])
                    .map((o) => (o.provider && o.provider !== 'ai' ? `${o.provider}:${o.model || ''}` : (o.model || 'openvibe')))
                    .filter(Boolean).slice(0, maxAiSamples);
            }
            for (const hint of hints) {
                const a = await aiResult(image, t, { question: q, model: hint });
                samples.push({ engine: 'ai', requestedModel: hint, model: a.model, provider: a.provider, route: a.route, ok: a.ok, text: a.ok ? a.text : null, costUsd: a.costUsd, ms: a.ms, errorCode: a.errorCode });
            }
        }

        const saved = await store.saveCompare({ subject, requester, task: t, image, question: q, samples });
        return {
            ...saved.answer,
            engine: 'compare',
            compare: saved.samples.map((x) => ({ ...x, text: x.text == null ? null : (x.text) })),
            local: { ok: local.ok, model: local.model, confidence: local.confidence == null ? null : local.confidence, error_code: local.errorCode || null },
            reason: `${saved.samples.length} engines ran on the same image; local OCR is free and AI runs report their own cost and latency`,
        };
    }

    // ── The UI review panel (plan §AD.25; server/vision/ui-review.js): the gate, then a panel of vision models ──
    let rulesKept = null; let rulesAt = 0; let rulesFailed = 0;
    async function designRules() {
        const now = Date.now();
        if (rulesKept && now - rulesAt < 10 * 60 * 1000) return rulesKept;
        if (rulesFailed && now - rulesFailed < 60 * 1000) return rulesKept || [];
        const url = config.design && config.design.rulesUrl;
        if (!url) return [];
        try {
            const r = await fetch(url, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(6000) });
            if (!r.ok) throw new Error(`the rules answered ${r.status}`);
            rulesKept = require('./ui-review').rulesFrom(await r.json()); rulesAt = now; rulesFailed = 0;
        } catch (err) {
            rulesFailed = now;
            if (log && log.warn) log.warn(`[vision] Design's rules did not come: ${err && err.message}`);
        }
        return rulesKept || [];
    }

    /**
     * reviewUi: one screenshot held to OpenVibe's design rules by up to three vision models at once, after the free
     * pixel check. models: hints as compare takes them (none: AI picks one); rules: the caller's own list, else
     * Design's; focus: what the person wants looked at. Nothing is stored: the answer is the review.
     */
    async function reviewUi({ requester, image, viewport = null, theme = null, models = [], rules = null, focus = '' }) {
        if (!ai.enabled) throw new VisionError(503, 'vision.ai_unavailable', 'the review panel needs OpenVibe.AI, which is not configured here');
        const R = require('./ui-review');
        const vp = viewport && Number(viewport.w) > 0 ? { w: Math.round(Number(viewport.w)), h: Math.round(Number(viewport.h) || 800) } : { w: 1280, h: 800 };
        const gate = await require('./ui-check').checkScreenshot(image.buffer, { viewport: vp, ocr, maxFindings: 50 });
        const ruleList = Array.isArray(rules) && rules.length ? R.rulesFrom(rules) : await designRules();
        const question = R.promptFor({ rules: ruleList, checks: gate.findings, focus, viewport: vp, theme });
        const hints = (Array.isArray(models) ? models : []).map((m) => String(m || '').trim()).filter(Boolean).slice(0, maxAiSamples);
        const panel = await Promise.all((hints.length ? hints : [null]).map(async (hint) => {
            // The whole prompt (Design's rules run to 8000 characters; 11-17: cut at 2000, the JSON instruction at its
            // end was lost and every critic answered in prose) and room for the findings.
            const a = await aiResult(image, 'ask', { question, model: hint, maxQuestion: 16000, maxTokens: 1500 });
            const parsed = a.ok ? R.parseFindings(a.text) : { ok: false, works: [], findings: [] };
            return {
                requested_model: hint, model: a.model, provider: a.provider, ok: a.ok && parsed.ok,
                cost_usd: Number(a.costUsd) || 0, latency_ms: a.ms, works: parsed.works, findings: parsed.findings,
                error: !a.ok ? (a.detail || a.errorCode || 'the model did not answer') : parsed.ok ? null : 'the model did not answer in the asked form',
            };
        }));
        if (log && log.info) log.info(`[vision] ui review for ${requester || 'anonymous'}: ${panel.length} critic(s)`);
        return {
            viewport: vp, theme: theme || null,
            gate: { findings: gate.findings, counts: gate.counts, warnings: gate.warnings },
            panel, merged: R.merge(panel), rules_checked: ruleList.length,
            cost_usd: Math.round(panel.reduce((t, p) => t + p.cost_usd, 0) * 1e6) / 1e6,
            note: ruleList.length ? null : 'OpenVibe.Design\'s rules did not answer: the critics used the checklist alone',
        };
    }

    const ephemeralOcrRetention = async () => typeof ocr.retentionPolicy === 'function' ? ocr.retentionPolicy() : null;
    function ocrEphemeral({ requester, image, signal }) {
        return ocrImage({ requester, image, signal, fallback: false, retain: false });
    }

    return { ask, ocr: ocrImage, ephemeralOcrRetention, ocrEphemeral, compare, reviewUi, isReadTask, TASKS };
}

module.exports = { createVision, VisionError, isReadTask, asTask, TASKS, COMPARE_TASKS, NON_RETAINING_FALLBACK_DETAIL };
