'use strict';

/**
 * The "ask OpenVibe.AI if the local reader finds nothing" choice, shared by /read and /ocr (plan card 89, PRODUCT-04).
 *
 * Who can use it is said before the box, not after it. A guest, or anyone while AI is off on this host, sees the reason
 * first and a greyed-out box. A disabled box is never submitted, so the form cannot send a request the server refuses.
 * The server checks stay as they were: this changes what the page says, not who may use the fallback.
 */
const LABEL = '<span>If the local reader finds no text, ask OpenVibe.AI</span>';

function aiFallbackChoice({ signedIn = false, ai = false, next = '/read' } = {}) {
    if (!ai) {
        return `<p class="vi-note is-warm" id="vi-fallback-off">The AI fallback is off on this host. The local reader still works.</p>
<label class="vi-check"><input type="checkbox" name="fallback" value="1" disabled aria-describedby="vi-fallback-off">${LABEL}</label>`;
    }
    if (!signedIn) {
        return `<p class="vi-note" id="vi-fallback-signin">Asking OpenVibe.AI needs an OpenVibe account, because it runs AI in your name. <a href="/auth/login?next=${encodeURIComponent(next)}">Sign in</a> and you come back here. Reading on this host needs no account.</p>
<label class="vi-check"><input type="checkbox" name="fallback" value="1" disabled aria-describedby="vi-fallback-signin">${LABEL}</label>`;
    }
    return `<label class="vi-check"><input type="checkbox" name="fallback" value="1">${LABEL}</label>
<p class="vi-fine">The fallback runs only after the local pass finds no text.</p>`;
}

module.exports = { aiFallbackChoice };
