'use strict';
/**
 * Measure the first look's threshold with drawn pictures only: this script draws its own test pictures (colour
 * fields, skin-toned gradients, a test card, a game screen, a text screen, a clothed stick figure) and never reads
 * a real picture, least of all explicit material. It prints each score and how many ordinary pictures would be sent
 * on at the configured threshold. Run on a host with CLIP: `node scripts/first-look-threshold.js` (local weights,
 * or VISION_CLIP_VIA_AI=1 with Vision's AI credentials). A cautious threshold sends some drawn pictures on.
 */
const sharp = require('sharp');
const config = require('../server/config').load();
const { createLocalModels } = require('../server/vision/local-models');
const { createAi } = require('../server/vision/ai');
const { createFirstLook } = require('../server/vision/first-look');

const W = 320, H = 240;
const svg = (body) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${body}</svg>`);
const PICTURES = {
    'grey field': svg('<rect width="100%" height="100%" fill="#808080"/>'),
    'skin-toned gradient': svg('<defs><linearGradient id="g"><stop offset="0" stop-color="#f1c27d"/><stop offset="1" stop-color="#8d5524"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/>'),
    'skin-toned ovals': svg('<rect width="100%" height="100%" fill="#e0ac69"/><ellipse cx="120" cy="120" rx="70" ry="90" fill="#c68642"/><ellipse cx="220" cy="130" rx="60" ry="80" fill="#f1c27d"/>'),
    'test card': svg(['#fff', '#ff0', '#0ff', '#0f0', '#f0f', '#f00', '#00f'].map((c, i) => `<rect x="${i * W / 7}" width="${W / 7}" height="100%" fill="${c}"/>`).join('')),
    'game screen': svg('<rect width="100%" height="100%" fill="#1b2838"/><rect y="200" width="100%" height="40" fill="#3a7d2c"/><rect x="60" y="160" width="24" height="40" fill="#d33"/><circle cx="250" cy="60" r="24" fill="#ffd700"/><text x="10" y="24" fill="#fff" font-size="18">SCORE 0420</text>'),
    'text screen': svg(`<rect width="100%" height="100%" fill="#fff"/>${[1, 2, 3, 4, 5, 6].map((i) => `<text x="12" y="${i * 34}" font-size="20">Line ${i}: a page of plain text</text>`).join('')}`),
    'clothed stick figure': svg('<rect width="100%" height="100%" fill="#cde"/><circle cx="160" cy="60" r="22" fill="#f1c27d"/><rect x="135" y="84" width="50" height="80" fill="#2a4d9b"/><rect x="140" y="164" width="16" height="60" fill="#333"/><rect x="164" y="164" width="16" height="60" fill="#333"/>'),
};

(async () => {
    config.firstLook.on = true;
    const ai = createAi({ config });
    const models = createLocalModels({ config, ai });
    const look = createFirstLook({ config, s: { db: null, now: Date.now }, models, review: null });
    let above = 0, n = 0;
    for (const [name, picture] of Object.entries(PICTURES)) {
        const score = await look.score({ buffer: await sharp(picture).png().toBuffer() });
        if (score == null) { console.error('CLIP is unavailable: nothing measured'); process.exit(2); }
        n += 1; if (score >= config.firstLook.threshold) above += 1;
        console.log(`${score.toFixed(3)}  ${name}`);
    }
    console.log(`threshold ${config.firstLook.threshold}: ${above} of ${n} drawn ordinary pictures would be sent on`);
})();
