'use strict';
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { VisionError } = require('./service');
const { PRIVATE_CLIP_MODEL } = require('./ai');
const MAX_CLIP_IMAGE_BYTES = 256 * 1024;

function unit(data) {
    const v = Array.from(data, Number);
    const norm = Math.hypot(...v);
    if (!norm || !Number.isFinite(norm) || !v.every(Number.isFinite)) throw new VisionError(503, 'vision.model_failed', 'the local model returned an invalid embedding');
    return v.map((x) => x / norm);
}
function cosine(a, b) { return a.length === b.length ? a.reduce((n, x, i) => n + x * b[i], 0) : -1; }
/**
 * Opt-in CLIP through OpenVibe.AI: the fixed private model runs on OpenVibe's shared node behind Link.
 * Validate the same text/image vector space and no-retention provenance before comparing with saved vectors.
 */
function clipViaAi(ai) {
    async function one(item) {
        let out;
        try { out = await ai.call('POST', '/v1/embeddings', { model: PRIVATE_CLIP_MODEL, input: [item] }); }
        catch { throw new VisionError(503, 'vision.clip_unavailable', 'Private CLIP is unavailable'); }
        const placement = out?.x_openvibe;
        const row = Array.isArray(out?.data) && out.data.length === 1 ? out.data[0] : null;
        const v = row?.embedding;
        if (out?.model !== PRIVATE_CLIP_MODEL || placement?.provider !== 'local' || placement.cost_usd !== 0
            || placement.privacy?.label !== 'private' || placement.privacy.retention !== 'none' || placement.privacy.training !== false
            || row?.index !== 0 || !Array.isArray(v) || v.length !== 512 || !v.every(Number.isFinite) || !v.some((n) => n !== 0)) {
            throw new VisionError(503, 'vision.clip_unavailable', 'OpenVibe.AI did not return a verified private CLIP embedding');
        }
        return unit(v);
    }
    return {
        async text(q) { return one({ text: String(q) }); },
        // CLIP looks at 224 px: the shortest side goes to 224 (its processor then crops the middle), as a JPEG of tens of
        // KB, so a picture fits Bot's 400 KB command and Link's 2 MB item instead of travelling at full size.
        async image(buffer) {
            const small = await sharp(buffer).rotate().resize({ width: 224, height: 224, fit: 'outside', withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer();
            if (small.length > MAX_CLIP_IMAGE_BYTES) throw new VisionError(413, 'vision.clip_too_large', 'The prepared CLIP image exceeds 256 KiB');
            return one({ image: small.toString('base64') });
        },
    };
}

function createLocalModels({ config, clip: fakeClip, detector: fakeDetector, ai = null } = {}) {
    const root = path.resolve(config.models.dir);
    const clipDir = path.join(root, 'clip');
    const detectorDir = path.join(root, 'detr');
    let clipPromise; let detectorPromise;
    const viaAi = config.models.clipViaAi === true;
    const clipReady = () => Boolean(fakeClip || (viaAi ? ai?.enabled
        : fs.existsSync(path.join(clipDir, 'onnx/text_model_quantized.onnx')) && fs.existsSync(path.join(clipDir, 'onnx/vision_model_quantized.onnx'))));
    const detectorReady = () => Boolean(fakeDetector || fs.existsSync(path.join(detectorDir, 'onnx/model_quantized.onnx')));
    async function clip() {
        if (fakeClip) return fakeClip;
        if (viaAi) {
            if (!ai?.enabled) throw new VisionError(503, 'vision.clip_unavailable', 'Private CLIP requires OpenVibe.AI');
            return clipViaAi(ai);
        }
        if (!clipReady()) throw new VisionError(503, 'vision.clip_unavailable', 'local CLIP weights are missing; run npm run models:fetch');
        if (!clipPromise) clipPromise = (async () => {
            const { env, AutoTokenizer, AutoProcessor, CLIPTextModelWithProjection, CLIPVisionModelWithProjection, RawImage } = await import('@huggingface/transformers');
            env.allowRemoteModels = false;
            const opts = { local_files_only: true, dtype: 'q8' };
            const [tokenizer, processor, textModel, visionModel] = await Promise.all([
                AutoTokenizer.from_pretrained(clipDir, opts), AutoProcessor.from_pretrained(clipDir, opts),
                CLIPTextModelWithProjection.from_pretrained(clipDir, opts), CLIPVisionModelWithProjection.from_pretrained(clipDir, opts),
            ]);
            return {
                async text(q) { return unit((await textModel(await tokenizer(q, { padding: true, truncation: true }))).text_embeds.data); },
                async image(buffer) { const img = await RawImage.read(new Blob([buffer])); return unit((await visionModel(await processor(img))).image_embeds.data); },
            };
        })().catch((e) => { clipPromise = null; throw new VisionError(503, 'vision.clip_unavailable', `local CLIP could not load: ${e.message}`); });
        return clipPromise;
    }
    async function detect(buffer) {
        if (fakeDetector) return fakeDetector.detect(buffer);
        if (!detectorReady()) throw new VisionError(503, 'vision.detector_unavailable', 'local detector weights are missing; run npm run models:fetch');
        if (!detectorPromise) detectorPromise = (async () => {
            const { env, pipeline } = await import('@huggingface/transformers');
            env.allowRemoteModels = false;
            return pipeline('object-detection', detectorDir, { local_files_only: true, dtype: 'q8' });
        })().catch((e) => { detectorPromise = null; throw new VisionError(503, 'vision.detector_unavailable', `local detector could not load: ${e.message}`); });
        return (await detectorPromise)(new Blob([buffer]), { threshold: 0.3 });
    }
    async function histogram(buffer) {
        const { data } = await sharp(buffer).rotate().resize(32, 32, { fit: 'fill' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
        const h = new Array(48).fill(0);
        for (let i = 0; i < data.length; i += 3) for (let c = 0; c < 3; c++) h[c * 16 + Math.min(15, Math.floor(data[i + c] / 16))]++;
        return h.map((n) => n / 3072);
    }
    function histogramDistance(a, b) { return a.reduce((n, x, i) => n + Math.abs(x - b[i]), 0) / 6; }
    return { clip, detect, clipReady, detectorReady, histogram, histogramDistance, cosine };
}
module.exports = { createLocalModels, cosine, unit };
