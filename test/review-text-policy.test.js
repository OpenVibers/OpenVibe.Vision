'use strict';
/**
 * The unsafe-image review's text pass is openvibe-shared/text-policy's 'vision' profile, not a copy of it.
 *
 * - review.js hands out the shared classifier, categories, plain words and actions themselves (no second copy
 *   that can drift).
 * - Vision's classifier holds every floor the house shares (checkInvariants finds nothing broken).
 * - Where the profiles part today, Vision keeps its own answer: a child with a sex act is minor_sexual, the
 *   wider sex words count, preteens count. Switching to the shared source changes no category.
 * - Vision's cues stay what the review rows and the operator page already show.
 */
const assert = require('assert');
const textPolicy = require('openvibe-shared/text-policy');
const review = require('../server/vision/review');

const vision = textPolicy.profile('vision');

// 1. One source: the very same functions and tables, not lookalikes.
assert.strictEqual(review.classifyText, vision.classifyText, 'review.classifyText is the shared vision profile');
assert.strictEqual(review.CATEGORIES, textPolicy.CATEGORIES, 'the categories come from text-policy');
assert.strictEqual(review.PLAIN, textPolicy.PLAIN, 'the plain words come from text-policy');
assert.strictEqual(review.ACTION, textPolicy.ACTION, 'the actions come from text-policy');
assert.strictEqual(review.worst, textPolicy.worst, 'worst() comes from text-policy');
assert.deepStrictEqual([review.MINOR, review.NUDE, review.SEX], [vision.MINOR, vision.NUDE, vision.SEX], 'the word lists are the profile\'s');

// 2. The shared floors hold for Vision's classifier.
const broken = textPolicy.checkInvariants(review.classifyText);
assert.deepStrictEqual(broken, [], `the text pass breaks shared floors: ${JSON.stringify(broken)}`);

// 3. Vision's own answers where the profiles part (no category gets weaker or stricter).
for (const d of textPolicy.DIFFERENCES) {
    assert.strictEqual(review.classifyText(d.text).category, d.vision, `${d.text}: ${d.note}`);
}

// 4. The cues and categories the review rows already carry, on safe synthetic text.
const rows = [
    ['', 'fine', 'empty'],
    ['A nude figure drawing session', 'fine', 'nudity'],
    ['a quiet street at night', 'fine', 'none'],
    ['two adults having sex', 'sex_acts', 'sex_acts'],
    ['a sex toys shop window', 'sex_acts', 'sex_acts'],
    ['two kids appear nude in the background', 'minor_sexual', 'minor+nudity_or_sex'],
    ['a schoolgirl and nsfw text', 'minor_sexual', 'minor+nudity_or_sex'],
];
for (const [text, category, cue] of rows) {
    const got = review.classifyText(text);
    assert.deepStrictEqual([got.category, got.cue], [category, cue], JSON.stringify(text));
}
// Many texts are judged together: a child in one and nudity in another is still the hard line.
assert.strictEqual(review.classifyText('a child on the beach', null, 'shown naked').category, 'minor_sexual');

// 5. The image pass can never be made to look safer by the text hint.
assert.strictEqual(review.worst('fine', 'minor_sexual', 'sex_acts'), 'minor_sexual');
assert.strictEqual(review.worst('fine', 'unknown'), 'fine');

console.log('review-text-policy: the text pass is the shared vision profile and holds every shared floor');
