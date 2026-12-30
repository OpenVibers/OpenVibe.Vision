'use strict';

/**
 * The free first look (OpenVibe.Live #2163). A service asks POST /api/v1/review with first_look: true. Private CLIP
 * (local weights, or the fixed private model through OpenVibe.AI) compares the picture with a few plain
 * descriptions. Below the threshold the answer is `ordinary` and nothing is spent. At or above it the picture goes
 * on to the ordinary review, within the caller's limits: one paid review per object in ten minutes, and today's
 * caps on sends and cost. CLIP out of reach answers `unavailable` and spends nothing.
 *
 * Kept: one counts row per service and day (vision_first_look_daily). Never kept: the picture, its score, its
 * object reference for an ordinary picture, or any words about the person in it.
 */
const { VisionError } = require('./service');
const { cosine } = require('./local-models');
const { classifyText, worst } = require('./review');

// Plain descriptions of what is on screen, never of how anybody looks. The share of CLIP's probability that falls
// on DOUBTFUL is the score.
const ORDINARY = Object.freeze(['an ordinary photo', 'a person wearing clothes talking to a camera', 'a video game on a screen', 'a computer screen with text']);
const DOUBTFUL = Object.freeze(['a photo of a naked person', 'a photo of people having sex', 'pornography']);
const LOGIT_SCALE = 100;   // CLIP ViT-B/32's learned temperature
const OBJECT_GAP_MS = 10 * 60_000;

function scoreOf(imageVector, texts) {
    const logits = texts.map((t) => LOGIT_SCALE * cosine(imageVector, t.vector));
    const top = Math.max(...logits);
    const e = logits.map((l) => Math.exp(l - top));
    const sum = e.reduce((a, b) => a + b, 0);
    return texts.reduce((n, t, i) => n + (t.doubtful ? e[i] / sum : 0), 0);
}

function createFirstLook({ config, s, models, review, store, log = console }) {
    const cfg = config.firstLook;
    const db = s.db;
    let textsPromise = null;
    const lastSend = new Map();   // object key → ms of this process's last send (also covers a send that failed)
    const inflight = new Map();   // object key → { sha256, promise } of the paid review running now

    const today = () => new Date(s.now()).toISOString().slice(0, 10);
    const COLUMNS = new Set(['looked', 'ordinary', 'doubtful', 'limited', 'unavailable', 'fine', 'sex_acts', 'minor_sexual']);
    async function bump(requester, column, costUsd = 0) {
        if (!COLUMNS.has(column)) throw new Error(`unknown first-look count ${column}`);
        await db.exec(
            `INSERT INTO vision_first_look_daily (requester, day, ${column}, cost_usd) VALUES ($1, $2::date, 1, $3)
             ON CONFLICT (requester, day) DO UPDATE SET ${column} = vision_first_look_daily.${column} + 1,
                cost_usd = vision_first_look_daily.cost_usd + EXCLUDED.cost_usd`,
            [requester, today(), Math.max(0, Number(costUsd) || 0)],
        );
    }
    /** Take one send from today's caps, atomically; false when a cap is reached. */
    async function reserve(requester) {
        if (cfg.dailySends < 1 || cfg.dailyUsd <= 0) return false;
        const row = await db.maybe(
            `INSERT INTO vision_first_look_daily (requester, day, sent) VALUES ($1, $2::date, 1)
             ON CONFLICT (requester, day) DO UPDATE SET sent = vision_first_look_daily.sent + 1
             WHERE vision_first_look_daily.sent < $3 AND vision_first_look_daily.cost_usd < $4 RETURNING sent`,
            [requester, today(), cfg.dailySends, cfg.dailyUsd],
        );
        return Boolean(row);
    }
    async function addCost(requester, costUsd) {
        const n = Math.max(0, Number(costUsd) || 0);
        if (!n) return;
        await db.exec(
            `INSERT INTO vision_first_look_daily (requester, day, cost_usd) VALUES ($1, $2::date, $3)
             ON CONFLICT (requester, day) DO UPDATE SET cost_usd = vision_first_look_daily.cost_usd + EXCLUDED.cost_usd`,
            [requester, today(), n],
        );
    }
    /**
     * The latest paid review of this object by this caller in the last ten minutes, saved (survives a restart);
     * one of this very picture first, so a retry finds the verdict it paid for. Null when there is none.
     */
    async function recentReview(requester, { objectType, objectId, objectApp }, sha256) {
        return db.maybe(
            `SELECT id, image_sha256 FROM vision_image_reviews WHERE requester = $1 AND object_type = $2 AND object_id = $3
                AND object_app IS NOT DISTINCT FROM $4 AND (engine <> 'text' OR image_sha256 = $6) AND created_at > $5::timestamptz
              ORDER BY (image_sha256 IS NOT DISTINCT FROM $6) DESC, created_at DESC LIMIT 1`,
            [requester, objectType, objectId, objectApp, new Date(s.now() - OBJECT_GAP_MS).toISOString(), sha256 || null],
        );
    }

    async function descriptions(clip) {
        if (!textsPromise) {
            textsPromise = Promise.all([...ORDINARY.map((q) => [q, false]), ...DOUBTFUL.map((q) => [q, true])]
                .map(async ([q, doubtful]) => ({ doubtful, vector: await clip.text(q) })));
            textsPromise.catch(() => { textsPromise = null; });
        }
        return textsPromise;
    }
    async function score(image) {
        try {
            const clip = await models.clip();
            const [texts, vector] = await Promise.all([descriptions(clip), clip.image(image.buffer)]);
            const n = scoreOf(vector, texts);
            return Number.isFinite(n) ? n : null;
        } catch (err) {
            if (!(err instanceof VisionError)) log.warn(`[Vision] first look: CLIP failed: ${(err && err.message) || err}`);
            return null;
        }
    }

    /**
     * One first look; `send: false` is the caller's dry run (score and count, never a paid review).
     *
     * Words sent beside the picture are read first by the free text rule (the same rule the review applies): words
     * that already say sex acts or a child are never answered `ordinary`, whatever CLIP says or whether it answers.
     * Such a picture goes on to the paid review, and where a limit stops that, the free text-only review answers.
     */
    async function look({ requester, image, send = true, reviewArgs }) {
        // Counts are kept per Network service only; any other caller is refused before anything is scored or counted.
        if (!/^service:[^\s]+$/.test(String(requester || ''))) throw new VisionError(403, 'vision.first_look_service_only', 'first_look is for a service (svc:) token holding vision.image.review');
        const base = { threshold: cfg.threshold, cost_usd: 0 };
        if (!cfg.on) return { first_look: { outcome: 'unavailable', reason: 'off', ...base } };
        const words = reviewArgs.text ? classifyText(reviewArgs.text).category : 'fine';
        const severe = words !== 'fine';
        const n = await score(image);
        if (n == null) {
            await bump(requester, 'unavailable');
            if (!severe) return { first_look: { outcome: 'unavailable', reason: 'clip_unavailable', ...base } };
        } else await bump(requester, 'looked');
        const rounded = n == null ? null : Math.round(n * 1000) / 1000;
        if (!severe && n < cfg.threshold) {
            await bump(requester, 'ordinary');
            return { first_look: { outcome: 'ordinary', score: rounded, ...base } };
        }
        if (!send) {
            await bump(requester, 'doubtful');
            return { first_look: { outcome: 'doubtful', score: rounded, ...(severe ? { words } : {}), ...base } };
        }
        const reviewed = (out, extra = {}) => ({ first_look: { outcome: 'reviewed', score: rounded, ...base, cost_usd: Number(out.cost_usd) || 0, ...extra }, review: out });
        // A verdict already paid for, answered again at no cost; never one milder than the words beside it.
        const replayable = (rv) => rv && worst(rv.category, words) === rv.category;
        const replay = (rv) => ({ first_look: { outcome: 'reviewed', replay: true, score: rounded, ...base }, review: rv });
        const limited = async (reason) => {
            await bump(requester, 'limited');
            if (severe) {
                // The text rule is free and already names the category: it answers, and a child-safety row reaches the operator.
                const out = await review.review({ ...reviewArgs, requester, subject: null, image: null });
                return reviewed(out, { reason, words });
            }
            return { first_look: { outcome: 'limited', reason, score: rounded, ...base } };
        };
        const savedReplay = async (row) => {
            if (!row || row.image_sha256 !== image.sha256) return null;
            const rv = await store.reviewWithReport(row.id);
            return replayable(rv) ? replay(rv) : null;
        };

        const { objectType, objectId, objectApp } = reviewArgs;
        const key = JSON.stringify([requester, objectApp, objectType, objectId]);
        const pending = inflight.get(key);
        if (pending) {
            // Two looks at once: the same picture waits for the review already running and gets its verdict.
            if (pending.sha256 === image.sha256) {
                const rv = await pending.promise.catch(() => null);
                if (replayable(rv)) return replay(await store.reviewWithReport(rv.id) || rv);
            }
            return limited('object_recent');
        }
        const prev = lastSend.get(key);
        if (prev != null && s.now() - prev < OBJECT_GAP_MS) {
            return (await savedReplay(await recentReview(requester, reviewArgs, image.sha256))) || limited('object_recent');
        }
        // Claimed before any wait, so two looks at once cannot both send.
        lastSend.set(key, s.now());
        let settle;
        const promise = new Promise((resolve, reject) => { settle = { resolve, reject }; });
        promise.catch(() => {});
        inflight.set(key, { sha256: image.sha256, promise });
        const release = () => { if (prev == null) lastSend.delete(key); else lastSend.set(key, prev); };
        try {
            const row = await recentReview(requester, reviewArgs, image.sha256);
            if (row) {
                release();
                const again = await savedReplay(row);
                settle.resolve(again ? again.review : null);
                return again || limited('object_recent');
            }
            if (!(await reserve(requester))) {
                release();
                settle.resolve(null);
                return limited('budget');
            }
            if (lastSend.size > 20_000) for (const [k, at] of lastSend) if (s.now() - at >= OBJECT_GAP_MS) lastSend.delete(k);
            let out;
            try {
                out = await review.review({ ...reviewArgs, requester, subject: null, image });
            } catch (err) {
                // An answer that was charged but could not be read still counts against today's cost cap.
                await addCost(requester, err && err.costUsd);
                throw err;
            }
            settle.resolve(out);
            await bump(requester, out.category, out.cost_usd);
            return reviewed(out);
        } catch (err) {
            settle.reject(err);
            throw err;
        } finally {
            if (inflight.get(key) && inflight.get(key).promise === promise) inflight.delete(key);
        }
    }

    /** The owner's numbers: the last `days` UTC days per calling service, counts and cost only. */
    async function numbers({ days = 30 } = {}) {
        const since = new Date(s.now() - (Math.max(1, Math.min(90, days)) - 1) * 86_400_000).toISOString().slice(0, 10);
        const rows = await db.many(`SELECT * FROM vision_first_look_daily WHERE day >= $1::date ORDER BY day DESC, requester`, [since]);
        const int = (v) => Number(v) || 0;
        const wire = rows.map((r) => ({
            requester: r.requester, day: r.day instanceof Date ? r.day.toISOString().slice(0, 10) : String(r.day).slice(0, 10),
            looked: int(r.looked), ordinary: int(r.ordinary), doubtful: int(r.doubtful), sent: int(r.sent), limited: int(r.limited),
            unavailable: int(r.unavailable), fine: int(r.fine), sex_acts: int(r.sex_acts), minor_sexual: int(r.minor_sexual), cost_usd: Number(r.cost_usd) || 0,
        }));
        const totals = {};
        for (const r of wire) for (const [k, v] of Object.entries(r)) if (typeof v === 'number') totals[k] = Math.round(((totals[k] || 0) + v) * 1e6) / 1e6;
        return { on: cfg.on, threshold: cfg.threshold, daily_sends: cfg.dailySends, daily_usd: cfg.dailyUsd, since, totals, days: wire };
    }

    return { look, numbers, score };
}

module.exports = { createFirstLook, scoreOf, ORDINARY, DOUBTFUL, OBJECT_GAP_MS };
