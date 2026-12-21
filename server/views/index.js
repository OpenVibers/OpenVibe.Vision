'use strict';

/**
 * The Vision room's pages (plan 2026-10-28 §5.8). Server-rendered and whole without JavaScript: every action is
 * a plain form or link. public/css/vision.css is the site's own stylesheet; the kit (kit.css, kit-web.js) does the rest, and the main
 * session replaces; the forms and results work without them. Ids and classes start with `vi-`.
 */
const { esc, time } = require('../render/html');
const sc = require('openvibe-shared/showcase');
// The short home (the owner's rule, 2026-10-30): pick blocks and folds.
const { pickBlock, foldAround } = require('../render/short');

const MODEL_LABEL = (a) => (a && a.model ? `${a.provider ? `${a.provider}:` : ''}${a.model}` : 'the local engine');

/**
 * The hero's scene (MOTION-1): what Vision does, shown being done. Three tabs, Read, Find and Watch; the ghost cursor
 * (openvibe-shared motion.js) taps each in turn and its pane shows the result: a receipt's total read on this host for
 * nothing, your own photo found by words, a delivery spotted on a camera still. Without motion (or JavaScript) it rests
 * on Read. Drawn in HTML and CSS only (public/css/vision.css .vi-sc-*), every colour from the room's tokens.
 */
function motif() {
    const tab = (n, label, on) => `<span class="vi-sc-tab${on ? ' is-on' : ''}" data-ov-ghost-step="${n}">${label}</span>`;
    return `<div class="vi-scene" role="img" aria-label="Vision reads a receipt's total, finds your photo by words and spots a delivery on a camera" data-ov-ghost>
<div class="vi-sc-tabs">${tab(1, 'Read', true)}${tab(2, 'Find')}${tab(3, 'Watch')}</div>
<div class="vi-sc-panes">
<div class="vi-sc-pane vi-sc-read"><div class="vi-sc-receipt"><b>OPENVIBE MARKET</b><span>Oat milk<i>3.40</i></span><span>Bread<i>2.10</i></span><span class="vi-sc-total">TOTAL<i>5.50</i></span></div>
<p class="vi-sc-answer"><b>TOTAL 5.50</b><small>read on this host · an example</small></p></div>
<div class="vi-sc-pane vi-sc-find"><p class="vi-sc-query">the red bike at the beach</p><div class="vi-sc-grid"><span class="vi-sc-ph vi-sc-ph-a"></span><span class="vi-sc-ph vi-sc-ph-b is-hit"><i></i></span><span class="vi-sc-ph vi-sc-ph-c"></span><span class="vi-sc-ph vi-sc-ph-d"></span></div>
<p class="vi-sc-answer"><b>Your photo</b><small>only your pictures are searched</small></p></div>
<div class="vi-sc-pane vi-sc-watch"><div class="vi-sc-cam"><span class="vi-sc-door"></span><span class="vi-sc-box"><em>package</em></span><span class="vi-sc-rec">CAM 1 · 14:02</span></div>
<p class="vi-sc-answer"><b>A delivery at the door</b><small>an example alert · nobody identified</small></p></div>
</div>
</div>`;
}

/** The compare scene: measured public benchmark aggregates when there are any, else the same table labelled Example. */
function compareScene(benchmarks) {
    const rows = Array.isArray(benchmarks) ? benchmarks.slice(0, 3) : [];
    if (!rows.length) {
        return `<div class="vi-demo-scroll"><table class="vi-demo-table"><caption>Example: one image, three answers</caption><thead><tr><th scope="col">engine</th><th scope="col">answer</th><th scope="col">cost</th><th scope="col">time</th></tr></thead><tbody><tr><td>local OCR</td><td>“TOTAL 5.50”</td><td>0.0000</td><td>38 ms</td></tr><tr><td>pool:fast</td><td>a receipt from a market</td><td>0.0004</td><td>1.1 s</td></tr><tr><td>pool:best</td><td>the total is 5.50</td><td>0.0012</td><td>2.4 s</td></tr></tbody></table></div>`;
    }
    const body = rows.map((b) => {
        const engine = b.provider ? `${b.provider}:${b.model}` : b.model;
        const cost = Number(b.avg_cost_usd) > 0 ? `$${Number(b.avg_cost_usd).toFixed(4)}` : 'free';
        return `<tr><td>${esc(engine)}</td><td>${Number(b.samples) || 0} ${Number(b.samples) === 1 ? 'sample' : 'samples'} · ${esc(b.task)}</td><td>${esc(cost)}</td><td>${Number(b.avg_latency_ms) || 0} ms</td></tr>`;
    }).join('');
    return `<div class="vi-demo-scroll"><table class="vi-demo-table"><caption>measured compare samples · mean cost and time per engine</caption><thead><tr><th scope="col">engine</th><th scope="col">task · samples</th><th scope="col">mean cost</th><th scope="col">mean time</th></tr></thead><tbody>${body}</tbody></table></div>`;
}

function home({ signedIn = false, ai = false, benchmarks = [] } = {}) {
    const tryIt = `<section class="vi-section vi-tasks-wrap" id="vi-try" aria-labelledby="vi-try-h">
<div class="vi-head-row"><h2 id="vi-try-h">Pick one thing to do</h2><span class="vi-count">${ai ? 'local first, AI when it helps' : 'local engines on this host'}</span></div>
<ul class="vi-tasklist">
<li><a href="/ask"><span class="vi-task-txt"><b>Look at a picture</b><span>Ask what it shows, read it, translate it or count something.</span></span><span class="vi-go" aria-hidden="true"><i data-ov-icon="arrow-right"></i></span></a></li>
<li><a href="/read"><span class="vi-task-txt"><b>Read a receipt or a sign</b><span>The words on this host, for nothing, with the picture not stored.</span></span><span class="vi-go" aria-hidden="true"><i data-ov-icon="arrow-right"></i></span></a></li>
<li><a href="/find"><span class="vi-task-txt"><b>Find your own picture</b><span>Describe it and search only your pictures. Nobody else sees the results.</span></span><span class="vi-go" aria-hidden="true"><i data-ov-icon="arrow-right"></i></span></a></li>
<li><a href="/watch"><span class="vi-task-txt"><b>Watch a camera still</b><span>Name a package, a delivery, a person or a car in a picture.</span></span><span class="vi-go" aria-hidden="true"><i data-ov-icon="arrow-right"></i></span></a></li>
<li><a href="/people"><span class="vi-task-txt"><b>Choose what faces may do</b><span>Four separate choices, each off until you sign it. Never a stranger lookup.</span></span><span class="vi-go" aria-hidden="true"><i data-ov-icon="arrow-right"></i></span></a></li>
</ul>
<div class="vi-more-row"><span>Need more?</span> <a href="/compare">Compare models</a> <span aria-hidden="true">·</span> <a href="/ui-check">Check a page</a> <span aria-hidden="true">·</span> <a href="/ocr">Raw OCR</a></div>
${signedIn ? '' : '<p class="vi-fine">Reading, watching and the page check work without an account. Saving answers, your picture search and faces need <a href="/auth/login?next=%2F">an OpenVibe sign-in</a>.</p>'}
<p class="vi-fine"><a href="/people">Your face choices</a> · <a href="/people/privacy">How faces are kept</a></p>
</section>
<section class="vi-section vi-net-wrap" aria-labelledby="vi-net-h"><div class="vi-head-row"><h2 id="vi-net-h">Works across OpenVibe</h2><a class="vi-more" href="/developers">The API</a></div>
<ul class="vi-net"><li><b>Pics and Media</b><span>alt text for every image</span></li><li><b>Food</b><span>a receipt becomes your pantry</span></li><li><b>Deals</b><span>photograph it, compare offers</span></li><li><b>Cam</b><span>alerts on your own cameras</span></li><li><b>Live</b><span>scene changes and moments</span></li><li><b>Design</b><span>the page check</span></li><li><b>Search</b><span>search by picture</span></li><li><b>Bench</b><span>which model sees best, per dollar</span></li></ul></section>`;
    const room = sc.room({
        room: 'vision',
        hero: {
            title: 'See it. Use it everywhere.',
            lede: 'Point Vision at a picture and get something done: read a receipt, find a photo by words, or hear when your camera sees a delivery. Every answer says what it cost.',
            start: { href: '/ask', label: 'Look at a picture' },
            chips: [{ label: 'Read', href: '/read' }, { label: 'Find', href: '/find' }, { label: 'Watch', href: '/watch' }, { label: 'People', href: '/people' }],
            motif: motif(),
        },
        proof: [{ value: 'Free', label: 'a read on our own engines' }, { value: '8', label: 'tools, one place' }],
        scenes: [
            {
                title: 'A receipt, read for nothing',
                text: 'The local reader (Tesseract, on this host) reads the words a receipt actually needs: merchant, date, lines, total. No image leaves the machine and no model is called. Only when the local pass finds no usable text does a signed-in person\'s AI fallback run, and the answer says so.',
                html: `<div class="vi-demo-receipt"><span class="vi-demo-kicker">Example · local OCR</span><b>OPENVIBE MARKET</b><span>a date</span><span>Oat milk 3.40</span><span>Bread 2.10</span><strong>TOTAL 5.50</strong><small>example values · not a measured result</small></div>`,
                action: { href: '/ocr', label: 'Read a picture' },
            },
            {
                title: 'The same image, side by side',
                text: 'A compare sends one image to the local reader and to OpenVibe.AI. AI\'s router is the authority: the provider and model shown are the ones that answered, never the hint. Cost comes from AI\'s own run, latency is measured here.',
                html: compareScene(benchmarks),
                action: { href: '/compare', label: 'Run a compare' },
            },
            {
                title: 'The UI check catches the overflow',
                text: 'Drop in HTML, a page URL or a screenshot. The static pass reads the boxes and the colours: a container wider than the viewport, nowrap text clipped by its box, body text under 4.5:1, positioned boxes on top of each other, a z-index with no effect. Arena calls the same API after it generates a page.',
                html: `<div class="vi-demo-check"><span class="vi-demo-kicker">Example</span><div class="vi-demo-page"><span class="vi-demo-overflow">this card is 1400px wide</span><span class="vi-demo-clip">a headline that gets cut off at the edge</span></div><ul><li class="is-bad"><b>overflow</b><span>1400px in a 390px view</span></li><li class="is-bad"><b>cut off</b><span>nowrap inside 120px</span></li><li class="is-bad"><b>contrast</b><span>2.4:1, needs 4.5:1</span></li></ul></div>`,
                action: { href: '/ui-check', label: 'Check a page' },
            },
            {
                title: 'Faces, only with consent',
                text: 'Each face feature is its own switch with its own consent: verify yourself, find yourself in your own pictures, tag co-streamers who enrolled, or group the people in your own library. Matching runs on this host; templates are encrypted and erased the moment you switch a feature off. Detecting, counting and blurring identify nobody. Vision never identifies a stranger.',
                html: `<ul class="vi-demo-consent"><li><span class="vi-demo-switch is-on" aria-hidden="true"></span><b>Verify yourself</b><small>your face, your account</small></li><li><span class="vi-demo-switch is-on" aria-hidden="true"></span><b>Find yourself</b><small>in your own pictures</small></li><li><span class="vi-demo-switch" aria-hidden="true"></span><b>Cast tags</b><small>co-streamers who enrolled</small></li><li><span class="vi-demo-switch" aria-hidden="true"></span><b>Library people</b><small>off unless you turn it on</small></li></ul>`,
                action: { href: '/people', label: 'Your choices' },
            },
        ],
        faq: { items: [
            ['Does Vision recognise faces?', 'Only for a person who separately opts into a specific purpose: self verification, self search, cast tagging or private library grouping. Detect and blur never identify anyone. AI may describe what it sees, people included, but it never names a stranger or uses a face as identity.'],
            ['Which model answers?', 'Every answer names the model and provider that actually answered and the reason it was chosen. Local OCR is first for a read question; otherwise OpenVibe.AI routes the run and its provenance is what Vision reports.'],
            ['Are my images stored?', 'General answers keep no image bytes. An opt-in face library stores encrypted uploads and vectors privately; turning its purposes off erases derived data. Account export and deletion include those rows.'],
        ] },
    });
    // The short home (the owner's rule, 2026-10-30): the four scenes are one pick block, a row of chips picks one
    // of them, and the parts a reader rarely needs are folds.
    const sceneTitles = ['A receipt, read for nothing', 'The same image, side by side', 'The UI check catches the overflow', 'Faces, only with consent'];
    const arts = [...room.matchAll(/<article class="sc-scene[\s\S]*?<\/article>/g)];
    let html = room;
    if (arts.length) {
        const first = arts[0];
        const last = arts[arts.length - 1];
        const start = html.lastIndexOf('<section class="sc-room-scenes"', first.index);
        const end = html.indexOf('</section>', last.index + last[0].length) + '</section>'.length;
        const pick = pickBlock({
            key: 'scenes',
            label: 'What Vision does',
            head: 'What Vision does',
            panes: arts.map((a, i) => ({ id: `vi-scene-${i}`, label: sceneTitles[i] || `Scene ${i + 1}`, html: a[0] })),
        });
        // The section stays: its scenes are the pick block's panes, and a wide screen shows them as they were.
        html = start > 0 && end > 0 ? html.slice(0, start) + html.slice(start, html.indexOf('>', start) + 1) + pick + '</section>' + html.slice(end) : html;
    }
    const at = html.indexOf('<div class="pick" id="pick-scenes">');
    html = at < 0 ? html : html.slice(0, at) + tryIt + html.slice(at);
    html = foldAround(html, '>Works across OpenVibe</h2>', 'net', '<h2 id="vi-net-h">Works across OpenVibe</h2>');
    html = foldAround(html, '>Questions</h2>', 'faq', '<h2 id="vi-faq-h">Questions</h2>');
    return {
        body: `<div class="vi-wrap vi-home" id="vi-home">${html}</div>`,
        // The rule that shows the picked scene of the pick block: one per scene, written for this page.
    };
}

function signIn({ title, text, next }) {
    return `<div class="vi-wrap vi-page-pad vi-narrow"><div class="vi-empty" id="vi-sign-in"><h1>${esc(title)}</h1><p>${esc(text)}</p><a class="vi-btn" href="/auth/login?next=${encodeURIComponent(next)}">Sign in with OpenVibe</a></div></div>`;
}

function formError(message) {
    return `<div class="vi-wrap vi-page-pad vi-narrow"><div class="vi-empty" id="vi-form-error"><h1>That did not go through</h1><p>${esc(message)}</p><a class="vi-btn" href="/">Back to Vision</a></div></div>`;
}

function imageFields({ imageUrl = '', values = {} } = {}) {
    return `<fieldset class="vi-picture"><legend>Picture</legend><div class="vi-field-grid vi-picture-grid">
<div class="vi-picture-cell"><label class="vi-field"><span>Upload an image</span><input type="file" name="image" accept="image/png,image/jpeg,image/webp,image/gif,image/bmp,image/tiff,image/avif"></label></div>
<div class="vi-picture-cell"><label class="vi-field"><span>…or a public image URL</span><input type="url" name="image_url" value="${esc(imageUrl || values.image_url || '')}" placeholder="https://openvibe.media/o/med_…" maxlength="2048"></label></div>
</div></fieldset>`;
}

function ask({ signedIn = false, ai = false, problem = null, values = {} } = {}) {
    const v = { task: 'ask', mode: 'auto', ...values };
    return `<div class="vi-wrap" id="vi-ask">
<header class="vi-page-h"><p class="vi-kicker">Ask a picture</p><h1>What does the image show?</h1>
<p class="vi-lede">Describe, read, translate, identify or count; name a plant or a place, list what is in a meal, describe your surroundings, or break a screenshot into components. A read question goes to the local OCR reader first; the answer says which engine answered and why. Face matching has separate consent controls on <a href="/people">People</a>.</p></header>
${problem ? `<p class="vi-note is-bad" role="alert">${esc(problem)}</p>` : ''}
${signedIn ? '' : `<p class="vi-note">Ask saves the answer to an account. <a href="/auth/login?next=%2Fask">Sign in with OpenVibe</a> to ask; <a href="/ocr">OCR</a> and the <a href="/ui-check">UI check</a> work without one.</p>`}
${ai ? '' : '<p class="vi-note is-warm">OpenVibe.AI is not configured on this host. A read question still runs on the local OCR engine.</p>'}
<form class="vi-form vi-card" id="vi-ask-form" method="post" action="/ask" enctype="multipart/form-data">
${imageFields({ values: v })}
<div class="vi-field-grid">
<label class="vi-field"><span>Task</span><select name="task">
${[['ask', 'Ask a question'], ['describe', 'Describe the image'], ['identify', 'Identify what it is'], ['count', 'Count something'], ['translate', 'Read and translate'], ['ocr', 'Read the text'],
    ['meal', 'What is in this meal'], ['surroundings', 'Describe my surroundings'], ['plant', 'Name this plant'], ['landmark', 'Name this place'], ['components', 'Screenshot to components']].map(([k, label]) => `<option value="${k}"${v.task === k ? ' selected' : ''}>${label}</option>`).join('')}
</select></label>
<label class="vi-field"><span>Mode</span><select name="mode">
${[['auto', 'Auto: cheapest engine first'], ['local', 'Local only: no model call'], ['ai', 'AI directly']].map(([k, label]) => `<option value="${k}"${v.mode === k ? ' selected' : ''}>${label}</option>`).join('')}
</select></label>
</div>
<label class="vi-field"><span>Question</span><input name="question" type="text" maxlength="2000" value="${esc(v.question || '')}" placeholder="What does the sign say? How many bottles are there?"></label>
<div class="vi-actions"><button class="vi-btn" type="submit"${signedIn ? '' : ' disabled'}>Ask</button><a class="vi-btn vi-btn-quiet" href="/ocr">Just read the text</a></div>
${signedIn ? '' : '<p class="vi-fine">The Ask button needs a signed-in account; the other pages do not.</p>'}
</form>
</div>`;
}

function ocr({ signedIn = false, ai = false, problem = null, result = null } = {}) {
    return `<div class="vi-wrap" id="vi-ocr">
<header class="vi-page-h"><p class="vi-kicker">Local first</p><h1>Read text from a picture</h1>
<p class="vi-lede">Tesseract 5 runs on this host. Nothing is sent to a model unless you are signed in, tick the fallback, and the local pass finds no usable text. The reading is stored as text; the image is not.</p></header>
${problem ? `<p class="vi-note is-bad" role="alert">${esc(problem)}</p>` : ''}
<div class="vi-two-col">
<form class="vi-form vi-card" id="vi-ocr-form" method="post" action="/ocr" enctype="multipart/form-data">
${imageFields()}
<label class="vi-field"><span>Language</span><input name="lang" type="text" value="eng" maxlength="15" pattern="[a-z]{3}(\\+[a-z]{3}){0,3}"></label>
<label class="vi-check"><input type="checkbox" name="fallback" value="1"><span>If the local reader finds no text, ask OpenVibe.AI${signedIn ? '' : ' (needs a sign-in)'}</span></label>
<div class="vi-actions"><button class="vi-btn" type="submit">Read locally</button><a class="vi-btn vi-btn-quiet" href="/ask">Ask a question instead</a></div>
${ai ? '' : '<p class="vi-fine">AI fallback is off on this host.</p>'}
</form>
${result ? `<aside class="vi-card vi-result" id="vi-ocr-result"><h2>Reading</h2><pre class="vi-ocr-text">${esc(result.text || 'No text was found.')}</pre><dl class="vi-facts"><div><dt>Engine</dt><dd>${esc(result.model || result.engine || 'local')}</dd></div><div><dt>Confidence</dt><dd>${result.confidence == null ? '—' : esc(result.confidence)}</dd></div><div><dt>Time</dt><dd>${Number(result.latency_ms) || 0} ms</dd></div><div><dt>Cost</dt><dd>${esc(Number(result.cost_usd) || 0)} USD</dd></div></dl><p class="vi-fine">${esc(result.reason || 'The local reader answered first.')}</p></aside>` : '<aside class="vi-card vi-result vi-muted" id="vi-ocr-empty"><h2>No image yet</h2><p>Upload a PNG, JPEG, WebP, GIF, BMP, TIFF or AVIF and press Read locally. The words come back in reading order.</p></aside>'}
</div>
</div>`;
}

function compare({ signedIn = false, ai = false, models = [], configured = [], problem = null, values = {} } = {}) {
    const v = { task: 'ask', ...values };
    // Each hint says what it is (12-16, UI note #1334: the boxes read "shared:" and "stub:", no model at all): a model by
    // its name, a provider that lets OpenVibe pick by saying so; the test provider (stub) is never offered.
    const options = [];
    const seen = new Set();
    const named = (x) => {
        const model = x.model ? String(x.model) : '';
        const provider = x.provider && x.provider !== 'ai' ? String(x.provider) : '';
        const value = provider ? `${provider}:${model}` : (model || 'openvibe');
        const who = provider === 'shared' ? 'Shared models' : provider ? provider.charAt(0).toUpperCase() + provider.slice(1) : 'OpenVibe';
        return { value, label: model ? (provider && provider !== 'shared' ? `${model} (${who})` : model) : `${who} (OpenVibe picks one)` };
    };
    const hints = [...models.filter((x) => x && x.provider !== 'stub').map(named), ...configured.map((m) => ({ value: m, label: m }))];
    for (const o of hints) if (o.value && !seen.has(o.value)) { seen.add(o.value); options.push(o); }
    if (!options.length) options.push({ value: 'openvibe', label: 'OpenVibe (picks the model)' });
    return `<div class="vi-wrap" id="vi-compare">
<header class="vi-page-h"><p class="vi-kicker">Side by side</p><h1>Compare models on one image</h1>
<p class="vi-lede">The local OCR reader runs first and is free. Each AI hint is one OpenVibe.AI run; the provider and model that answer are the ones AI reports, never the hint. Cost and latency are measured per engine.</p></header>
${problem ? `<p class="vi-note is-bad" role="alert">${esc(problem)}</p>` : ''}
${signedIn ? '' : '<p class="vi-note">A compare spends an AI run, so it needs <a href="/auth/login?next=%2Fcompare">an OpenVibe sign-in</a>.</p>'}
${ai ? '' : '<p class="vi-note is-warm">OpenVibe.AI is not configured: a compare would show the local reader only.</p>'}
<form class="vi-form vi-card" id="vi-compare-form" method="post" action="/compare" enctype="multipart/form-data">
${imageFields({ values: v })}
<label class="vi-field"><span>Question</span><input name="question" type="text" maxlength="2000" value="${esc(v.question || '')}" placeholder="Read and describe this image."></label>
<label class="vi-field"><span>Task</span><select name="task">${[['ask', 'Ask'], ['describe', 'Describe'], ['ocr', 'Read'], ['count', 'Count'], ['identify', 'Identify'], ['translate', 'Translate']].map(([k, label]) => `<option value="${k}"${v.task === k ? ' selected' : ''}>${label}</option>`).join('')}</select></label>
<fieldset class="vi-models"><legend>AI model hints <span class="vi-fine">(up to three; AI may route elsewhere)</span></legend>
${options.map((m) => `<label class="vi-check"><input type="checkbox" name="models" value="${esc(m.value)}" checked><span>${esc(m.label)}</span></label>`).join('')}
</fieldset>
<div class="vi-actions"><button class="vi-btn" type="submit"${signedIn ? '' : ' disabled'}>Compare on this image</button><a class="vi-btn vi-btn-quiet" href="/ask">Ask one model</a></div>
</form>
</div>`;
}

function uiCheck({ signedIn = false, problem = null, result = null, values = {} } = {}) {
    return `<div class="vi-wrap" id="vi-ui-check">
<header class="vi-page-h"><p class="vi-kicker">The UI check</p><h1>Find what a person would see</h1>
<p class="vi-lede">Overflow, cut-off text, low contrast, overlapping boxes and layering faults. Paste generated HTML, name a public page URL, or upload a screenshot. The static pass does not execute JavaScript and does not fetch remote stylesheets; it says so in the result.</p></header>
${problem ? `<p class="vi-note is-bad" role="alert">${esc(problem)}</p>` : ''}
<div class="vi-two-col">
<form class="vi-form vi-card" id="vi-ui-form" method="post" action="/ui-check" enctype="multipart/form-data">
<label class="vi-field"><span>HTML</span><textarea name="html" rows="10" maxlength="2000000" placeholder="&lt;!doctype html&gt;…">${esc(values.html || '')}</textarea></label>
<label class="vi-field"><span>…or a public page URL</span><input type="url" name="url" value="${esc(values.url || '')}" placeholder="https://openvibe.vision/" maxlength="2048"></label>
<div class="vi-field-grid">
<label class="vi-field"><span>…or a screenshot</span><input type="file" name="image" accept="image/*"></label>
<label class="vi-field"><span>Viewport width</span><input type="number" name="viewport_w" min="160" max="10000" value="${esc(values.viewport_w || 1280)}"></label>
<label class="vi-field"><span>Viewport height</span><input type="number" name="viewport_h" min="160" max="10000" value="${esc(values.viewport_h || 800)}"></label>
</div>
<div class="vi-actions"><button class="vi-btn" type="submit">Check it</button><a class="vi-btn vi-btn-quiet" href="/developers">Use the API</a></div>
<p class="vi-fine">${signedIn ? 'The result is saved to your account.' : 'The result is shown here and not saved. <a href="/auth/login?next=%2Fui-check">Sign in</a> to keep it.'}</p>
</form>
${result ? resultPanel(result) : '<aside class="vi-card vi-result vi-muted" id="vi-ui-empty"><h2>No page checked yet</h2><p>Start with a screenshot at 390 px wide, or paste a generated HTML document. Findings are returned as data: kind, severity, selector, detail and evidence.</p></aside>'}
</div>
</div>`;
}

function resultPanel(r) {
    return `<aside class="vi-card vi-result" id="vi-ui-result">
<h2>${esc(r.summary || (r.findings && r.findings.length ? `${r.findings.length} findings` : 'No faults found'))}</h2>
<dl class="vi-facts"><div><dt>Engine</dt><dd>${esc(r.engine || 'static-html')}</dd></div><div><dt>Viewport</dt><dd>${Number(r.viewport && r.viewport.w) || 0} × ${Number(r.viewport && r.viewport.h) || 0}</dd></div><div><dt>Findings</dt><dd>${Number(r.findings && r.findings.length) || 0}</dd></div><div><dt>Source</dt><dd>${esc(r.source || 'html')}</dd></div></dl>
${findingsTable(r.findings || [])}
${(r.warnings || []).length ? `<ul class="vi-warnings">${r.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
</aside>`;
}

function findingsTable(findings = []) {
    if (!findings.length) return '<p class="vi-note is-good" role="status">No overflow, cut-off text, low contrast, overlap or layering fault was found by this pass.</p>';
    return `<div class="vi-table-wrap"><table class="vi-table" id="vi-findings"><thead><tr><th scope="col">Fault</th><th scope="col">Severity</th><th scope="col">Selector</th><th scope="col">What</th></tr></thead><tbody>${findings.slice(0, 200).map((f) => `<tr class="vi-finding vi-finding-${esc(f.kind)} is-${esc(f.severity)}"><td><b>${esc(f.kind)}</b></td><td>${esc(f.severity)}</td><td><code>${esc(f.selector)}</code></td><td>${esc(f.detail)}</td></tr>`).join('')}</tbody></table></div>`;
}

function answer({ a, mine = false } = {}) {
    const samples = a.answer && Array.isArray(a.answer.samples) ? a.answer.samples : null;
    const words = a.answer && Array.isArray(a.answer.words) ? a.answer.words : null;
    return `<div class="vi-wrap" id="vi-answer" data-answer="${esc(a.id)}">
<header class="vi-page-h"><p class="vi-kicker">${esc(a.task)} · ${mine ? 'yours' : 'staff view'}</p><h1>${esc(a.model ? MODEL_LABEL(a) : 'The local reader')}</h1>
${a.question ? `<p class="vi-question">${esc(a.question)}</p>` : ''}</header>
<section class="vi-answer-card vi-card">
${a.text ? `<pre class="vi-answer-text">${esc(a.text)}</pre>` : '<p class="vi-muted">No answer text was stored.</p>'}
<dl class="vi-facts">
<div><dt>Engine</dt><dd>${esc(a.answer && a.answer.engine ? a.answer.engine : 'local')}</dd></div>
<div><dt>Model</dt><dd>${esc(MODEL_LABEL(a))}</dd></div>
<div><dt>Why</dt><dd>${esc(a.reason || '—')}</dd></div>
<div><dt>Cost</dt><dd>${esc(Number(a.cost_usd) || 0)} USD</dd></div>
<div><dt>Time</dt><dd>${Number(a.latency_ms) || 0} ms</dd></div>
<div><dt>Image</dt><dd><code>${esc(a.image_sha256)}</code> · ${esc(a.image_mime)} · ${Number(a.image_bytes) || 0} bytes</dd></div>
<div><dt>Asked</dt><dd>${time(a.created_at)}</dd></div>
</dl>
</section>
${samples ? `<section class="vi-section" id="vi-compare-result"><h2>Side by side</h2><div class="vi-table-wrap"><table class="vi-table"><thead><tr><th scope="col">Engine</th><th scope="col">Requested</th><th scope="col">Answered by</th><th scope="col">Cost</th><th scope="col">Time</th><th scope="col">Answer</th></tr></thead><tbody>${samples.map((s) => `<tr><td>${esc(s.engine)}</td><td>${esc(s.requested_model || '—')}</td><td>${esc(s.model ? `${s.provider || ''}:${s.model}` : '—')}</td><td>${esc(Number(s.cost_usd) || 0)}</td><td>${Number(s.latency_ms) || 0} ms</td><td>${s.ok ? `<span class="vi-sample-text">${esc(s.text || '')}</span>` : `<span class="vi-note is-bad">${esc(s.error_code || 'failed')}</span>`}</td></tr>`).join('')}</tbody></table></div></section>` : ''}
${words && words.length ? `<section class="vi-section" id="vi-words"><h2>Word boxes</h2><p class="vi-fine">${words.length} words with their confidence and position; the screenshot UI check uses the same boxes.</p><div class="vi-table-wrap"><table class="vi-table"><thead><tr><th scope="col">Word</th><th scope="col">Confidence</th><th scope="col">x, y</th><th scope="col">w × h</th></tr></thead><tbody>${words.slice(0, 200).map((w) => `<tr><td>${esc(w.text)}</td><td>${esc(w.conf)}</td><td>${Number(w.x) || 0}, ${Number(w.y) || 0}</td><td>${Number(w.w) || 0} × ${Number(w.h) || 0}</td></tr>`).join('')}</tbody></table></div></section>` : ''}
<div class="vi-actions"><a class="vi-btn" href="/ask">Ask another</a><a class="vi-btn vi-btn-quiet" href="/compare">Compare models</a></div>
</div>`;
}

function uiCheckResult({ c, mine = false } = {}) {
    return `<div class="vi-wrap" id="vi-check" data-check="${esc(c.id)}">
<header class="vi-page-h"><p class="vi-kicker">UI check · ${mine ? 'yours' : 'staff view'}</p><h1>${esc(c.summary && c.summary.summary ? c.summary.summary : 'A UI check')}</h1>
<p class="vi-lede">${esc(c.engine)} · ${Number(c.viewport.w)} × ${Number(c.viewport.h)} · ${esc(c.source)}${c.url ? ` · <a href="${esc(c.url)}" rel="nofollow noopener">${esc(c.url)}</a>` : ''}</p></header>
${findingsTable(c.findings)}
${(c.summary && c.summary.warnings || []).length ? `<ul class="vi-warnings">${c.summary.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
<div class="vi-actions"><a class="vi-btn" href="/ui-check">Check another</a><a class="vi-btn vi-btn-quiet" href="/developers">Use the API</a></div>
</div>`;
}

function developers({ ai = false, models = [] } = {}) {
    const ep = (m, p, d) => `<div><dt><code>${esc(m)} ${esc(p)}</code></dt><dd>${d}</dd></div>`;
    return `<div class="vi-wrap" id="vi-developers">
<header class="vi-page-h"><p class="vi-kicker">Developers</p><h1>The Vision API</h1>
<p class="vi-lede">JSON under <code>/api/v1</code>, with <code>application/problem+json</code> errors. To call it as yourself, send your OpenVibe.Network token in an <code>Authorization: Bearer</code> header; in the browser, signing in to Vision does it for you (the <code>vision_at</code> cookie). A service calls with its own token, which needs the capability each route names: Design's Arena runs UI checks with <code>vision.ui.check</code>.</p></header>
<section><h2>Ask, read, compare</h2><dl class="vi-eps">
${ep('POST', '/api/v1/ask (alias /api/v1/describe)', 'One image and a question: <code>{ task, question, mode, image_url }</code>, a multipart <code>image</code>, or an <code>image</code> data URL. Local OCR answers a read question first, otherwise OpenVibe.AI. Capability: <code>vision.image.ask</code>.')}
${ep('POST', '/api/v1/ocr', 'The local Tesseract reader. <code>fallback=1</code> asks AI only when no text is found and the caller is signed in or holds <code>vision.text.read</code>. <code>retain=false</code> returns an ephemeral result without saving a row or publishing a result event; a confirmed empty local read is then a 201 with <code>blank: true</code> and <code>empty: true</code>. Non-retaining OCR is local-only: <code>fallback=1</code> with <code>retain=false</code> is refused (400 <code>vision.invalid_request</code>) because OpenVibe.AI stores the text it answers. A <code>svc:live</code> token holding <code>vision.text.read</code> is refused here with 403 <code>capability.denied</code> before image load, OCR, AI, store or event; Live\'s grant is scoped to the private non-retaining <code>/api/v1/ocr/ephemeral</code> WebSocket.')}
${ep('POST', '/api/v1/compare', 'The same image through local OCR and one to three AI hints (<code>models</code>). Returns each engine\'s answer, provider, model, cost and latency. Capability: <code>vision.model.compare</code>.')}
${ep('POST', '/api/v1/ui-check', 'HTML, URL or screenshot with <code>viewport</code>. Returns <code>findings</code>: overflow, cut_off, contrast, overlap and layering. Capability: <code>vision.ui.check</code>.')}
${ep('POST', '/api/v1/alt', 'Pics, Media and Chat send an image for short editable alt text. Capability: <code>vision.alt.write</code>.')}
${ep('POST', '/api/v1/index; GET or POST /api/v1/find', 'Media and Search index an owner image and find it by words or image. Requires the owner user token. Capability: <code>vision.media.find</code>.')}
${ep('POST', '/api/v1/receipt', 'Food sends a receipt image; Tesseract reads store, items and total first. Capability: <code>vision.receipt.read</code>.')}
${ep('POST', '/api/v1/product', 'Deals sends a product image for description, CLIP vector and configured offer candidates. Capability: <code>vision.product.match</code>.')}
${ep('POST', '/api/v1/watch', 'Cam sends an owner-provided still and watched classes. Requires the owner user token. Capability: <code>vision.camera.watch</code>.')}
${ep('POST', '/api/v1/moments', 'Live or Media sends timestamped frames for scenes and candidate moments. Requires the owner user token. Capability: <code>vision.video.moments</code>.')}
${ep('GET', '/api/v1/answers/:id', 'One saved answer, for its owner or a service holding the route capability.')}
${ep('GET', '/api/v1/ui-checks/:id', 'One saved UI check, for its owner or a service holding <code>vision.ui.check</code>.')}
${ep('GET', '/api/v1/models', 'The AI route\'s offered provider:model hints and the local engine. No subject data.')}
${ep('GET', '/api/v1/benchmarks?task=&limit=', 'Aggregate compare samples: task, engine, provider, model, samples, mean latency and mean cost. No subject data.')}
</dl></section>
<section id="vi-faces"><h2>Faces, by consent</h2><dl class="vi-eps">
${ep('POST', '/api/v1/faces/detect', 'Anyone. YuNet boxes and a count; no template, identity or cross-frame tracking.')}
${ep('POST', '/api/v1/faces/blur', 'Anyone. The same YuNet boxes drive an image/png redaction. Both open routes are rate-limited.')}
${ep('GET', '/api/v1/faces/consents/text', 'The four signed texts and their versions. A person signs one purpose with <code>signed_name</code> and <code>text_version</code> at <code>POST /api/v1/faces/consents/:feature</code>; <code>DELETE</code> revokes and erases.')}
${ep('POST', '/api/v1/faces/enrol/:feature', 'A person, after that purpose\'s consent: exactly one face into an AES-GCM encrypted SFace template.')}
${ep('POST', '/api/v1/faces/verify', 'A person. Returns <code>{ score, match, threshold, liveness: "not_checked" }</code> against their own template, never an identity. A match alone unlocks nothing.')}
${ep('POST', '/api/v1/faces/media', 'A person with find or library consent. Stores an encrypted Vision upload; <code>GET /api/v1/faces/media/:id</code> is owner-only.')}
${ep('POST', '/api/v1/faces/find', 'A person with self-search consent. Matches only their own template in their own Vision uploads and returns private links.')}
${ep('POST', '/api/v1/faces/cast/match', 'Live with <code>vision.face.cast.match</code> and a signed <code>channel_id</code> claim that must match the <code>channel</code> field in the request body. Reads only that channel\'s adult, consenting roster.')}
${ep('GET', '/api/v1/faces/cast/tags', 'A person\'s own cast tags; revoking a grant deletes them.')}
${ep('POST', '/api/v1/faces/library/cluster', 'A person with library consent in an allowed region. Private clusters; unknown faces stay unlabelled.')}
${ep('GET', '/api/v1/faces/library/groups', 'A person\'s own groups. No subject or public index.')}
${ep('POST', '/api/v1/faces/library/correct', 'A person\'s own group correction: <code>exclude</code>, <code>merge</code> or <code>split</code>.')}
</dl>
<p class="vi-fine"><a href="/people">Manage choices</a> · <a href="/people/privacy">Retention and privacy</a></p></section>
<section id="vi-capabilities"><h2>Capabilities and grants</h2>
<p class="vi-fine">Vision calls OpenVibe.AI with <code>ai.run.create</code>, audience <code>openvibe.ai</code> and namespace <code>ai.*</code>. The twenty Vision capability manifests cover image questions, text, comparison, UI checks, network tools and consent-scoped face operations. A service token needs the capability named on its route; a person manages only their own face consent. Vision also offers eleven tools on <code>/mcp</code>, with Network token discovery at <code>/.well-known/oauth-protected-resource</code>.</p>
<p class="vi-fine"><strong>Grant to route:</strong> <code>vision.image.ask</code> covers <code>POST /api/v1/ask</code> and <code>POST /api/v1/describe</code> and <code>GET /api/v1/answers/:id</code>; <code>vision.text.read</code> covers <code>POST /api/v1/ocr</code>; <code>vision.model.compare</code> covers <code>POST /api/v1/compare</code> and <code>POST /api/v1/ui-review</code>; <code>vision.ui.check</code> covers <code>POST /api/v1/ui-check</code> and <code>GET /api/v1/ui-checks/:id</code>; <code>vision.face.cast.match</code> covers <code>POST /api/v1/faces/cast/match</code> only for a <code>svc:live</code> service principal with a signed <code>channel_id</code> claim that must match the <code>channel</code> field in the request body. The other machine routes name their own capability below (<code>vision.alt.write</code>, <code>vision.media.find</code>, <code>vision.receipt.read</code>, <code>vision.product.match</code>, <code>vision.camera.watch</code>, <code>vision.video.moments</code>, <code>vision.models.read</code>, <code>vision.benchmarks.read</code>).</p>
<p class="vi-fine"><strong>Service scope limits:</strong> a service token must be issued for Vision\'s audience and carry the exact route capability grant; holding one grant does not satisfy another route, and owner-only user routes still require the owner. Live\'s scope limits are separate from other services: a <code>svc:live</code> token\'s <code>vision.text.read</code> grant is socket-only, while another service token\'s <code>vision.text.read</code> covers ordinary OCR, and separately granted Live capabilities (for example <code>vision.image.review</code>) keep their own route, audience and scope rules.</p>
<p class="vi-fine"><strong>Live OCR exception:</strong> the Live OCR grant is socket-only: a <code>svc:live</code> service principal holding <code>vision.text.read</code> may use that OCR capability only through the private non-retaining <code>/api/v1/ocr/ephemeral</code> WebSocket receiver (a prepared-ready socket with no retention or AI fallback). Ordinary <code>POST /api/v1/ocr</code> (retaining or <code>retain=false</code>, local or <code>fallback=1</code>) and the MCP <code>vision.read_text</code> tool refuse <code>svc:live</code> for OCR with 403 <code>capability.denied</code> or an MCP tool error. Separately granted Live capabilities are not restricted to this socket: each keeps its own scope, audience and route rules (for example, <code>vision.image.review</code> remains governed by its own grant). Other service principals, signed-in people and anonymous local OCR callers keep the behavior documented above.</p>
<pre class="vi-code">POST /api/v1/ui-check
Authorization: Bearer &lt;Network service token for openvibe.vision&gt;
Content-Type: application/json

{ "html": "&lt;!doctype html&gt;…", "viewport": { "w": 390, "h": 844 } }</pre>
</section>
<section id="vi-limits"><h2>What leaves this host</h2>
<p class="vi-fine">The local OCR engine, UI check and all face tools run on this host. Only an ask, compare or OCR fallback sends the normalised image to OpenVibe.AI; face images and templates never go there. General answers store no image bytes; opt-in face uploads are encrypted and private. AI may describe people, including how they look; it never names a stranger or uses a face as identity.</p>
<p class="vi-fine">AI on this host: ${ai ? 'configured' : 'not configured (local engines only)'}. Model hints: ${esc((models || []).join(', ') || 'from AI\'s routes at request time')}.</p>
</section>
<section id="vi-search"><h2>Search</h2><p class="vi-fine">v1 has no public objects: answers and UI checks belong to the caller and are not indexed, so Vision writes no Search document and has no outbox. The v2 Arena's public leaderboards are where public records will begin.</p></section>
</div>`;
}

function notFound() {
    return `<div class="vi-wrap vi-page-pad vi-narrow"><div class="vi-empty" id="vi-not-found"><p class="vi-kicker">404</p><h1>This answer is not here</h1><p>It may belong to another person, or the address was never one of ours.</p><a class="vi-btn" href="/">Back to Vision</a></div></div>`;
}

module.exports = {
    home, ask, ocr, compare, uiCheck, answer, uiCheckResult, developers, notFound, signIn, formError,
    resultPanel, findingsTable, motif,
};
