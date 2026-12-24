'use strict';
// Find's own sign-in button brings a guest back to their search (plan 89, PRODUCT-04): a guest who typed words on
// /find?q=… and chose "Sign in with OpenVibe" came back to a bare /find and had to type them again. The whole trip
// runs here: the guest page, /auth/login, the Network's code, /auth/callback, and the signed-in page it lands on.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const cookieJar = (r) => (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')])
    .filter(Boolean).map((c) => c.split(';')[0]).join('; ');
const signInHref = (html) => {
    const box = /<section[^>]*id="vi-find-empty"[\s\S]*?<\/section>/.exec(html);
    assert.ok(box, 'the guest sees the sign-in box');
    const a = /<a class="vi-btn" href="([^"]+)">Sign in with OpenVibe<\/a>/.exec(box[0]);
    assert.ok(a, 'the box has its sign-in button');
    return a[1].replace(/&amp;/g, '&');
};

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim');
    try {
        await check('a guest signs in from /find?q= and comes back to the same words', async () => {
            const words = 'red bike & a dog';
            const guest = await t.get(`/find?q=${encodeURIComponent(words)}`);
            assert.strictEqual(guest.status, 200);
            const href = signInHref(guest.text);
            const want = `/find?q=${encodeURIComponent(words)}`;
            assert.strictEqual(href, `/auth/login?next=${encodeURIComponent(want)}`);

            const login = await t.get(href);
            assert.strictEqual(login.status, 302, login.text);
            const loc = new URL(login.headers.get('location'));
            assert.strictEqual(loc.origin + loc.pathname, `${t.network.url}/oauth/authorize`);
            assert.ok(!loc.search.includes('bike'), 'the words stay on Vision, never in the Network\'s URL');
            const code = t.network.issueCode(kim, loc.searchParams.get('code_challenge'));
            const back = await t.get(`/auth/callback?code=${code}&state=${loc.searchParams.get('state')}`, { cookie: cookieJar(login) });
            assert.strictEqual(back.status, 302, back.text);
            assert.strictEqual(back.headers.get('location'), want);

            const page = await t.get(want, { as: kim });
            assert.strictEqual(page.status, 200);
            assert.ok(page.text.includes('value="red bike &amp; a dog"'), 'the words are in the box');
            assert.ok(!page.text.includes('Your own pictures, never a public index'), 'no guest box once signed in');
        });

        await check('no words, only spaces, or a return too long to carry: plain /find', async () => {
            for (const p of ['/find', '/find?q=', '/find?q=%20%20', `/find?q=${'%E2%9C%93'.repeat(200)}`]) {
                const r = await t.get(p);
                assert.strictEqual(signInHref(r.text), '/auth/login?next=%2Ffind', p);
            }
        });

        await check('words cut at 500 inside an emoji still show the guest page, and a whole emoji comes back', async () => {
            // The page keeps the first 500 UTF-16 units: 499 letters and an emoji leave half of it, and the page was a 500.
            const cut = await t.get(`/find?q=${'a'.repeat(499)}${encodeURIComponent('\u{1F600}')}`);
            assert.strictEqual(cut.status, 200, cut.text.slice(0, 300));
            assert.strictEqual(signInHref(cut.text), '/auth/login?next=%2Ffind');
            const whole = await t.get(`/find?q=${encodeURIComponent('dog \u{1F600}')}`);
            assert.strictEqual(whole.status, 200);
            const next = new URL(signInHref(whole.text), 'https://openvibe.vision').searchParams.get('next');
            assert.strictEqual(new URL(next, 'https://openvibe.vision').searchParams.get('q'), 'dog \u{1F600}');
        });

        await check('the return is always this site\'s /find, whatever the words say', async () => {
            const r = await t.get(`/find?q=${encodeURIComponent('//evil.example/"><script>')}`);
            const href = signInHref(r.text);
            const next = new URL(href, 'https://openvibe.vision').searchParams.get('next');
            assert.ok(next.startsWith('/find?q='), next);
            assert.strictEqual(new URL(next, 'https://openvibe.vision').searchParams.get('q'), '//evil.example/"><script>');
            assert.ok(!r.text.includes('"><script>'), 'the words are escaped on the page');
        });
    } finally {
        await t.close();
    }
    done();
})();
