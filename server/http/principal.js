'use strict';

/**
 * Who is calling /api/v1 — req.principal:
 *
 *   { kind: 'user', subject: 'usr_…', username, role, token, viaSession }
 *       a person: their Network user token as a Bearer, or this site's session cookie (vision_at).
 *   { kind: 'service', sub: 'svc:design', cap: [...], project, claims }
 *       a Network service, app or agent token for audience openvibe.vision. Each machine route names exactly one
 *       capability (vision.ui.check for Design's Arena, vision.face.cast.match for Live's channel roster,
 *       vision.image.ask, vision.text.read, vision.model.compare, and the network tools) and checks the token's
 *       grant list with openvibe-contracts capabilities.grants. Live's vision.text.read grant is scoped to the
 *       private non-retaining OCR socket only (ordinaryOcrDenied below), never ordinary OCR REST or MCP.
 *   { kind: 'anonymous' }
 *
 * A request that presents a token is judged on that token alone: a bad one is refused, never downgraded to the
 * session or to anonymous. A write made with the session cookie must come from this site (Sec-Fetch-Site
 * same-origin, or an Origin equal to ours): another site cannot spend a signed-in visitor's Vision calls.
 */
const { serviceAuth, capabilities, http, ids } = require('openvibe-contracts');

const PRINCIPAL_SUB = /^(svc|app|mod|agent):/;
const PROJECT_RE = /^prj_[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * OpenVibe.Live's vision.text.read grant is only for the private non-retaining OCR socket
 * (/api/v1/ocr/ephemeral, server/http/ocr-ephemeral.js). Ordinary OCR REST and the MCP vision.read_text tool
 * retain results by default and REST can spend the paid AI fallback, so svc:live is refused there while every
 * other service, person and anonymous local OCR caller keeps the existing behavior.
 */
const LIVE_OCR_SOCKET_ONLY = 'vision.text.read for svc:live is limited to the non-retaining OCR socket.';

function ordinaryOcrDenied(p) {
    return Boolean(p && p.kind === 'service' && p.sub === 'svc:live' && capabilities.grants(p.cap, 'vision.text.read'));
}

/** Vision's registered capabilities (OpenVibe.Contracts manifests/services/vision.json). */
const CAPABILITIES = Object.freeze([
    'vision.ui.check', 'vision.image.ask', 'vision.text.read', 'vision.model.compare',
    'vision.alt.write', 'vision.media.find', 'vision.receipt.read', 'vision.product.match',
    'vision.camera.watch', 'vision.video.moments', 'vision.face.detect', 'vision.face.blur',
    'vision.face.consent.manage', 'vision.face.verify.self', 'vision.face.find.self',
    'vision.face.library', 'vision.face.cast.match', 'vision.face.cast.read',
    'vision.models.read', 'vision.benchmarks.read',
    'vision.image.review', 'vision.review.read', 'vision.review.decide',
]);

function decodePayload(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    try { return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { return null; }
}

function roleClaim(claims) {
    return typeof claims.role === 'string' && claims.role ? claims.role.slice(0, 32) : 'user';
}
function usernameClaim(claims) {
    return typeof claims.username === 'string' ? claims.username.slice(0, 64) : null;
}
function requesterOfSub(sub) {
    if (sub.startsWith('svc:')) return `service:${sub.slice(4)}`;
    return sub;
}

/** Same-origin for a signed-in write: the browser's fetch metadata, else the Origin header. */
function sameOrigin(req, baseUrl) {
    const site = String(req.get('sec-fetch-site') || '');
    if (site) return site === 'same-origin';
    const origin = req.get('origin');
    if (origin) return origin === baseUrl || origin === `${req.protocol}://${req.get('host')}`;
    return false;
}

function createPrincipal({ config, keys }) {
    /**
     * resolve(req, { delegated }): with delegated (only /mcp asks), a delegated person token (SDK 0.187,
     * openvibe-sdk/auth/delegated) that names Vision is the person, never staff, marked `delegated: { by, scope }`: an
     * Apps-page key with a grant in Vision, through Connect's /mcp/all. Everywhere else it stays a typed token, refused.
     */
    async function resolve(req, { delegated = false } = {}) {
        const header = String(req.headers.authorization || '');
        if (header.startsWith('Bearer ')) {
            const token = header.slice(7).trim();
            const payload = decodePayload(token);
            if (delegated && payload && payload.typ === 'delegated') {
                let claims;
                try {
                    claims = await require('openvibe-sdk/auth').verifyUserToken(token, { jwks: keys.client, issuer: config.networkIssuer, audience: config.oauth.sessionAudience, delegated: { service: 'vision' } });
                } catch (e) { return { error: [401, (e && e.code) || 'token.invalid', (e && e.detail) || 'the token does not verify'] }; }
                if (!ids.isSubjectId('user', claims.subject_id)) return { error: [403, 'identity.no_subject', 'this account has no canonical subject yet'] };
                return { principal: { kind: 'user', subject: claims.subject_id, requester: `user:${claims.subject_id}`, project: null, role: 'user', username: usernameClaim(claims), token, viaSession: false, delegated: claims.delegated } };
            }
            if (payload && typeof payload.sub === 'string' && PRINCIPAL_SUB.test(payload.sub)) {
                const publicKey = await keys.pemForToken(token);
                if (!publicKey) return { error: [503, 'identity.unavailable', 'the Network signing key is not loaded yet'] };
                const r = serviceAuth.verifyServiceToken(token, { publicKey, issuer: config.networkIssuer, audience: config.audience });
                if (!r.ok) return { error: [401, r.code || 'token.invalid', r.reason || 'the token does not verify'] };
                const project = typeof r.claims.project_id === 'string' && PROJECT_RE.test(r.claims.project_id) ? r.claims.project_id : null;
                return { principal: {
                    kind: 'service', sub: r.claims.sub, requester: requesterOfSub(r.claims.sub),
                    cap: Array.isArray(r.claims.cap) ? r.claims.cap : [], project, claims: r.claims,
                } };
            }
            const v = await keys.verifyUser(token, { issuer: config.networkIssuer, audience: config.oauth.sessionAudience });
            if (!v.ok) return { error: [401, v.expired ? 'token.expired' : 'token.invalid', v.reason] };
            if (v.claims.typ === 'fedcm' || v.claims.actor_type !== undefined) return { error: [401, 'token.invalid', 'not a person\'s token'] };
            if (!ids.isSubjectId('user', v.claims.subject_id)) return { error: [403, 'identity.no_subject', 'this account has no canonical subject yet; sign in again'] };
            return { principal: { kind: 'user', subject: v.claims.subject_id, requester: `user:${v.claims.subject_id}`, project: null, role: roleClaim(v.claims), username: usernameClaim(v.claims), token, viaSession: false } };
        }
        const viewer = req.viewer;
        if (viewer && viewer.kind === 'user' && ids.isSubjectId('user', viewer.subject)) {
            return { principal: { kind: 'user', subject: viewer.subject, requester: `user:${viewer.subject}`, project: null, role: viewer.role || 'user', username: viewer.username || null, token: viewer.token, viaSession: true } };
        }
        return { principal: { kind: 'anonymous' } };
    }

    async function middleware(req, res, next) {
        const r = await resolve(req);
        if (r.error) return http.sendProblem(res, r.error[0], r.error[1], { detail: r.error[2], ctx: req.ov });
        req.principal = r.principal;
        return next();
    }

    const granted = (p, cap) => p && p.kind === 'service' && capabilities.grants(p.cap, cap);

    /**
     * One route, one capability. `allowUser` also admits a signed-in person (Vision's own pages and the person's
     * calls); `allowAnonymous` admits the local-only routes (OCR and the UI check) so the public demos work.
     */
    function requireCapability(cap) {
        if (!CAPABILITIES.includes(cap)) throw new Error(`requireCapability(${cap}): not one of OpenVibe.Vision's capabilities`);
        return function guard(req, res, next) {
            const p = req.principal;
            if (!p || p.kind === 'anonymous') return http.sendProblem(res, 401, 'token.required', { detail: `Sign in at openvibe.vision, or send a Network token holding ${cap}.`, ctx: req.ov });
            if (p.kind === 'user') {
                if (p.viaSession && req.method !== 'GET' && !sameOrigin(req, config.baseUrl)) return http.sendProblem(res, 403, 'vision.cross_site', { detail: 'A signed-in request that changes something must come from openvibe.vision itself.', ctx: req.ov });
                return next();
            }
            return granted(p, cap) ? next() : http.sendProblem(res, 403, 'capability.denied', { detail: `${cap} not granted`, ctx: req.ov });
        };
    }

    /** A person or a service token holding cap; anonymous only when allowAnonymous is set. */
    function optional(cap, { allowAnonymous = false } = {}) {
        if (!CAPABILITIES.includes(cap)) throw new Error(`optional(${cap}): not one of OpenVibe.Vision's capabilities`);
        return function guard(req, res, next) {
            const p = req.principal;
            if (p && p.kind === 'user') {
                if (p.viaSession && req.method !== 'GET' && !sameOrigin(req, config.baseUrl)) return http.sendProblem(res, 403, 'vision.cross_site', { detail: 'A signed-in request that changes something must come from openvibe.vision itself.', ctx: req.ov });
                return next();
            }
            if (p && p.kind === 'service') return granted(p, cap) ? next() : http.sendProblem(res, 403, 'capability.denied', { detail: `${cap} not granted`, ctx: req.ov });
            if (allowAnonymous) return next();
            return http.sendProblem(res, 401, 'token.required', { detail: `Sign in at openvibe.vision, or send a Network token holding ${cap}.`, ctx: req.ov });
        };
    }

    return { middleware, resolve, requireCapability, optional, granted, CAPABILITIES };
}

module.exports = { createPrincipal, CAPABILITIES, decodePayload, sameOrigin, LIVE_OCR_SOCKET_ONLY, ordinaryOcrDenied };
