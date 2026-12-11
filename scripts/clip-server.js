#!/usr/bin/env node
'use strict';
// Vision's CLIP for the shared node (plan 3.3b): `npm run models:fetch` once, then `npm run clip-server`.
// Loopback only; CLIP_PORT (default 7997). Link's ai plugin forwards clip-vit-b-32 embeddings here.
const path = require('path');
const { createLocalModels } = require('../server/vision/local-models');
const { createClipServer } = require('../server/vision/clip-server');

const dir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'models');
const models = createLocalModels({ config: { models: { dir } } });
if (!models.clipReady()) { console.error(`[clip-server] no CLIP weights under ${dir}: run npm run models:fetch`); process.exit(1); }
const port = Number(process.env.CLIP_PORT || 7997);
createClipServer({ clip: models.clip }).listen(port, '127.0.0.1', () => console.log(`[clip-server] clip-vit-b-32 on http://127.0.0.1:${port}/v1`));
