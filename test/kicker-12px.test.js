'use strict';
// The demo's kicker is 12 px (the owner's floor; 11-28 scan found it at .68rem, 10.9 px).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'vision.css'), 'utf8');
assert.ok(/\.vi-demo-kicker \{[^}]*font: 800 \.75rem\/1\.4 Inter/.test(css), 'the kicker is .75rem');
console.log('kicker-12px: the demo kicker meets the 12 px floor');
