'use strict';

/**
 * OpenVibe.AI is the only model gateway Vision uses. There is no provider key here, no direct provider URL, and
 * no paid provider of Vision's own: a first-party service token (client `vision`, audience `openvibe.ai`,
 * capability `ai.run.create`, namespace `ai.*`) reaches the OpenAI-compatible endpoint, so AI's routing, quotas,
 * cache, provenance and cost accounting all apply. `x_openvibe` is kept on every answer, because the answer must
 * say which model answered and why.
 *
 * The model in the request is a hint only: AI's router is the authority and may answer from a pool or a fallback.
 * The provider and model Vision reports are always the ones AI says answered, never the hint.
 */
const { serviceAuth } = require('openvibe-contracts');
const PRIVATE_CLIP_MODEL = 'local/clip-vit-b-32';

function privateClipOrigin(raw) {
    try {
        const u = new URL(raw);
        if (u.username || u.password || u.search || u.hash || u.pathname !== '/') return false;
        return u.origin === 'https://ai.openvibe.services'
            || (['http:', 'https:'].includes(u.protocol) && ['127.0.0.1', '[::1]'].includes(u.hostname));
    } catch { return false; }
}

class AiError extends Error {
    constructor(status, code, detail) {
        super(detail || code);
        this.name = 'AiError';
        this.status = status;
        this.code = code;
        this.detail = detail || code;
    }
}

const TASK_PROMPTS = {
    ask: 'Answer the question about the image precisely. Say when the image does not show the answer. If the answer is a count, give the number and name what you counted.',
    describe: 'Describe the image for someone who cannot see it: the scene, the objects, any visible text, and what is happening, people included.',
    identify: 'Identify what the image shows. Give the most specific answer the picture supports, and say what is uncertain.',
    count: 'Count what the question asks about. Give the number first, then list each item you counted.',
    translate: 'Read the visible text and translate it into the target language. Give the original text, then the translation.',
    ocr: 'Read every visible piece of text in the image, verbatim, preserving line breaks and reading order. Do not summarize and do not add anything that is not written.',
    compare: 'Answer the question about the image precisely, for a side-by-side comparison. Say when the image does not show the answer.',
    // VIS-6 wave 2. Each answers without a question; a question narrows it.
    meal: 'List each food and drink you can see. For each: its likely ingredients, an estimated portion (grams, or a household measure such as a cup) and a rough calorie estimate. Then give a total. Say plainly that these are estimates from a photo, and name what a photo cannot show (oil, butter, sugar, sauces, what is underneath). If there is no food, say so.',
    surroundings: 'Describe these surroundings for someone who cannot see them, to help them find their way: what is straight ahead and to each side, steps, kerbs, doors, obstacles and hazards, people and moving things (what they are doing, never who they are), and any signs or text. Most important first, in short sentences. Say how sure you are when the picture is unclear.',
    plant: 'Identify the plant: its common name and its scientific name, how sure you are, and the features you went by (leaves, flowers, fruit, bark, habit). When the picture supports it, say whether any part is commonly poisonous to people or pets. If the picture is not of a plant, say so.',
    landmark: 'Identify the landmark, building or place: its name, city and country, how sure you are, and the features you went by. If it is not a recognisable landmark, say so and describe the kind of place instead. Never identify a person in the picture.',
    components: 'Break this screenshot of an app or web page into its interface components, as a nested outline from the page down: each region (header, navigation, main content, sidebar, footer, dialog) and inside it each component (heading, button, link, text field, checkbox, list, card, tab, image, icon), with its visible label or text. After each component, the HTML element or ARIA role that fits it. End with anything that looks broken: overlapping, cut off, unreadable or unlabelled.',
};

const NO_IDENTITY = 'Never identify, name or recognise a person, and never use a face as identity.';

function textOf(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map((p) => {
            if (!p || typeof p !== 'object') return '';
            if (typeof p.text === 'string') return p.text;
            if (p.type === 'output_text' && typeof p.text === 'string') return p.text;
            return '';
        }).join('').trim();
    }
    return '';
}

function createAi({ config, fetchImpl = globalThis.fetch, log = console } = {}) {
    const ai = config.ai;
    const tokenClient = config.oauth.clientSecret
        ? serviceAuth.createTokenClient({
            tokenUrl: `${config.networkInternalUrl || config.networkUrl}/oauth/token`,
            clientId: config.oauth.clientId,
            clientSecret: config.oauth.clientSecret,
            audience: ai.audience,
            scope: ai.scope,
            fetchImpl,
        })
        : null;
    const enabled = Boolean(ai.url && tokenClient);

    async function call(method, path, body, { retried = false } = {}) {
        if (!enabled) throw new AiError(503, 'vision.ai_unavailable', 'OpenVibe.AI is not configured: OV_OAUTH_CLIENT_SECRET is unset or OV_AI_URL is empty');
        const privateClip = method === 'POST' && path === '/v1/embeddings' && body?.model === PRIVATE_CLIP_MODEL;
        if (privateClip && !privateClipOrigin(ai.url)) throw new AiError(503, 'vision.ai_unavailable', 'Private CLIP requires the OpenVibe.AI first-party origin');
        let headers;
        try { headers = { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(await tokenClient.authHeaders()) }; }
        catch { throw new AiError(502, 'vision.ai_token_failed', 'OpenVibe.Network did not issue an AI token for Vision'); }
        let res;
        try {
            res = await fetchImpl(`${String(ai.url).replace(/\/+$/, '')}${path}`, {
                method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(ai.timeoutMs),
                ...(privateClip ? { redirect: 'error', cache: 'no-store' } : {}),
            });
        } catch (err) {
            throw new AiError(502, 'vision.ai_unreachable', err && err.name === 'TimeoutError' ? 'OpenVibe.AI did not answer in time' : 'OpenVibe.AI could not be reached');
        }
        if (res.status === 401 && !retried) {
            try { tokenClient.invalidate(); } catch { /* older client */ }
            return call(method, path, body, { retried: true });
        }
        const json = await res.json().catch(() => null);
        if (!res.ok) {
            const err = json && json.error && typeof json.error === 'object' ? json.error : null;
            const code = (err && err.code) || (json && (json.code || json.error)) || `ai.http_${res.status}`;
            const detail = (err && err.message) || (json && (json.detail || json.message)) || `OpenVibe.AI refused the run (${res.status})`;
            throw new AiError(res.status >= 500 ? 502 : res.status, String(code).slice(0, 80), String(detail).slice(0, 500));
        }
        return json;
    }

    /** The route's offered provider:model pairs; a hint for the compare slots, never a promise of the answer. */
    async function offeredModels() {
        if (!enabled) return [];
        try {
            const body = await call('GET', '/api/v1/routes');
            const routes = Array.isArray(body) ? body : (body && Array.isArray(body.routes) ? body.routes : []);
            const chat = routes.filter((r) => r && (r.capability === 'chat' || /chat|generate/i.test(String(r.key || ''))));
            const ordered = [...chat.filter((r) => r.key === 'default.chat'), ...chat.filter((r) => r.key !== 'default.chat')];
            const out = [];
            const seen = new Set();
            for (const r of ordered) {
                for (const c of [r.primary, ...(Array.isArray(r.pinned) ? r.pinned : []), ...(Array.isArray(r.fallbacks) ? r.fallbacks : [])]) {
                    if (!c || !c.provider) continue;
                    const key = `${c.provider}|${c.model || ''}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    out.push({ provider: String(c.provider).slice(0, 80), model: c.model == null ? null : String(c.model).slice(0, 120) });
                    if (out.length >= 6) return out;
                }
            }
            return out;
        } catch (err) {
            log.warn(`[OpenVibe.Vision] AI routes unavailable: ${(err && err.message) || err}`);
            return [];
        }
    }

    /**
     * One image question through AI. opts: dataUrl, task, question, model (a hint), target.
     * Returns the cleaned text plus AI's own provenance and usage. Throws AiError.
     */
    async function answer({ dataUrl, task = 'ask', question = '', model = null, target = null, maxTokens = null, temperature = null, maxQuestion = 2000 } = {}) {
        const prompt = TASK_PROMPTS[task] || TASK_PROMPTS.ask;
        // A person's question is 2000 characters at most; Vision's own longer prompts (the UI review's rules) say so.
        const asked = String(question || '').trim().slice(0, Math.min(16000, Math.max(200, Number(maxQuestion) || 2000)));
        const body = {
            // `model` is documented as a hint; AI's router picks and reports. Including it keeps the request honest.
            ...(model ? { model: String(model).slice(0, 120) } : {}),
            messages: [
                { role: 'system', content: `You are OpenVibe.Vision's image reader. ${prompt}\n${NO_IDENTITY}\nAnswer plainly and briefly; never invent details the picture does not show.` },
                { role: 'user', content: [
                    { type: 'text', text: asked || 'Describe this image.' },
                    { type: 'image_url', image_url: { url: dataUrl } },
                ] },
            ],
            max_tokens: Math.min(2000, Math.max(32, Number(maxTokens) || ai.maxTokens)),
            temperature: temperature == null ? ai.temperature : temperature,
        };
        const started = Date.now();
        const out = await call('POST', '/v1/chat/completions', body);
        const choice = out && Array.isArray(out.choices) ? out.choices[0] : null;
        const raw = textOf(choice && choice.message && choice.message.content);
        if (!raw.trim()) throw new AiError(502, 'vision.ai_empty', 'OpenVibe.AI answered without any text');
        const x = out.x_openvibe || {};
        const usage = out.usage || {};
        return {
            text: raw,
            model: String(out.model || (x.model || '') || (model || 'openvibe')).slice(0, 120),
            provider: String(x.provider || '').slice(0, 80) || null,
            route: 'default.chat',
            costUsd: Math.max(0, Number(x.cost_usd != null ? x.cost_usd : 0) || 0),
            ms: Date.now() - started,
            runId: x.run_id || null,
            synthetic: Boolean(x.synthetic),
            usage: { tokens_in: Number(usage.prompt_tokens) || 0, tokens_out: Number(usage.completion_tokens) || 0 },
            reason: `OpenVibe.AI routed a ${task} run to ${x.provider || 'its pool'}${out.model ? `:${out.model}` : ''}; the answer is stored as written`,
            target: target || null,
        };
    }

    /**
     * The model list for pages and /models, never in a visitor's way (the 11-23 crawl: /compare took 21 s, every visit
     * waiting for AI's routes to time out). One list for the process, kept 10 minutes; a stale or missing one starts
     * one refresh in the background and the caller waits at most `maxWaitMs` for it, else gets the last good list (or
     * none). A failed refresh keeps the last good list and is tried again after a minute.
     */
    let listed = { at: 0, offered: [], ok: false };
    let refreshing = null;
    function offeredModelsCached({ maxWaitMs = 2000, now = Date.now } = {}) {
        if (!enabled) return Promise.resolve([]);
        const fresh = listed.ok ? now() - listed.at < 10 * 60_000 : now() - listed.at < 60_000;
        if (fresh) return Promise.resolve(listed.offered);
        if (!refreshing) {
            refreshing = offeredModels().then((offered) => {
                const ok = Array.isArray(offered) && offered.length > 0;
                listed = ok ? { at: now(), offered, ok } : { at: now(), offered: listed.offered, ok: false };
                return listed.offered;
            }, () => { listed = { ...listed, at: now(), ok: false }; return listed.offered; })
                .finally(() => { refreshing = null; });
        }
        // 11-28: AI's /api/v1/routes takes ~25 s, so every visit in that window waited its whole maxWaitMs (2.1 s for
        // /compare after each expiry). With a list in hand, it answers now and the refresh lands for the next visit;
        // only a process with no list yet waits.
        if (listed.offered.length) return Promise.resolve(listed.offered);
        let timer;
        const wait = new Promise((resolve) => { timer = setTimeout(() => resolve(listed.offered), Math.max(0, maxWaitMs)); });
        return Promise.race([refreshing, wait]).finally(() => clearTimeout(timer));
    }

    return { enabled, answer, offeredModels, offeredModelsCached, call, tokenClient };
}

module.exports = { createAi, AiError, TASK_PROMPTS, NO_IDENTITY, PRIVATE_CLIP_MODEL };
