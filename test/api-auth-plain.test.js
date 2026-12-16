'use strict';
// The developers page says how to call the API in plain words (12-16, Codex's UI note #1463: "A person is the
// vision_at session cookie or a Network user token as a Bearer").
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'views', 'index.js'), 'utf8');
assert.ok(!/A person is the/.test(src), 'no "a person is a cookie"');
assert.ok(src.includes('To call it as yourself, send your OpenVibe.Network token in an <code>Authorization: Bearer</code> header'));
assert.ok(src.includes('A service calls with its own token, which needs the capability each route names'));
console.log('api-auth-plain: the developers page says how to authenticate');
