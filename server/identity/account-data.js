'use strict';

/**
 * Account export and deletion → Vision (ADR-033; openvibe-sdk/account-data). The rows a person owns are their
 * answers, compare samples, UI checks, face consents, encrypted templates/uploads, cast tags and library groups.
 * A general answer keeps no image bytes; the opt-in face rows export their ciphertext, never the server key. A row
 * written by a service token has no subject and is not a person's account data.
 *
 * The database stores bare usr_ ids in the subject columns; an exported file never includes another person's row.
 */
const { createAccountData, TOPICS } = require('openvibe-sdk/account-data');

const NAMED_REQUEST_COLUMNS = ['id', 'person_id', 'status', 'text_version', 'requested_at', 'decided_at', 'expires_at'];
const NAMED_PERSON_COLUMNS = ['id', 'library_id', 'name', 'status', 'consent_basis', 'created_at', 'updated_at', 'last_matched_at'];

/**
 * The task links uncovered() checks in the schema: a crop's and a request's person_id is a face_library_people id
 * (flp_, not an account), and the row goes with that name (ON DELETE CASCADE).
 */
const TASK_KEYED = [
    { table: 'face_library_crops', key: 'person_id', parent: 'face_library_people' },
    { table: 'face_consent_requests', key: 'person_id', parent: 'face_library_people' },
];

const TABLES = [
    // F1 familiar-face libraries. Crops and requests go before the people and the library they hang under.
    { table: 'face_library_crops', subject: 'owner', value: (usr) => usr, file: 'face-library-crops.json', erase: 'delete' },
    { table: 'face_consent_requests', subject: 'owner', value: (usr) => usr, file: 'face-consent-requests.json', erase: 'delete' },
    // The person an owner named (subject): the requests asking them and the names that hold their face in someone
    // else's library. They read only what is about them (never the owner, the token hash or a crop), and their
    // deletion removes the name with its crops (ON DELETE CASCADE) and, in eraseNamedTemplates, its template.
    { table: 'face_consent_requests', subject: 'subject', value: (usr) => usr, file: 'face-consent-requests-named.json', columns: NAMED_REQUEST_COLUMNS, erase: 'delete' },
    { table: 'face_templates', subject: 'subject', value: (usr) => usr, file: 'face-templates.json', erase: 'delete' },
    { table: 'face_library_people', subject: 'owner', value: (usr) => usr, file: 'face-library-people.json', erase: 'delete' },
    { table: 'face_library_people', subject: 'subject', value: (usr) => usr, file: 'face-library-named.json', columns: NAMED_PERSON_COLUMNS, erase: 'delete' },
    { table: 'face_libraries', subject: 'owner', value: (usr) => usr, file: 'face-libraries.json', erase: 'delete' },
    { table: 'face_tags', subject: 'subject', value: (usr) => usr, file: 'face-tags.json', erase: 'delete' },
    { table: 'face_clusters', subject: 'subject', value: (usr) => usr, file: 'face-clusters.json', erase: 'delete' },
    { table: 'face_media', subject: 'subject', value: (usr) => usr, file: 'face-media.json', erase: 'delete' },
    { table: 'face_consents', subject: 'subject', value: (usr) => usr, file: 'face-consents.json', erase: 'delete' },
    { table: 'vision_private_index', subject: 'owner', value: (usr) => usr, file: 'private-index.json', erase: 'delete' },
    // The review and its operator report (VIS-6). The report goes first: it references the review row.
    { table: 'vision_operator_reports', subject: 'owner_subject', value: (usr) => usr, file: 'operator-reports.json', erase: 'delete' },
    { table: 'vision_image_reviews', subject: 'owner_subject', value: (usr) => usr, file: 'image-reviews.json', erase: 'delete' },
    // Compare samples before their answer, so the deletion counts them itself rather than through the FK cascade.
    { table: 'vision_compare_samples', subject: 'subject', value: (usr) => usr, file: 'compare.json', erase: 'delete' },
    { table: 'vision_answers', subject: 'subject', value: (usr) => usr, file: 'answers.json', erase: 'delete' },
    { table: 'vision_ui_checks', subject: 'subject', value: (usr) => usr, file: 'ui-checks.json', erase: 'delete' },
];

/**
 * A familiar-face template is stored under the library owner with the name's id as its scope, so no table map entry
 * reaches it from the named person. Once their names are erased, the templates left without a name go too.
 */
async function eraseNamedTemplates(t, subjects, { erased, add }) {
    add(erased, 'face_templates', await t.exec(`DELETE FROM face_templates t
        WHERE t.feature = 'library' AND t.library_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM face_library_people p WHERE p.id = t.scope AND p.library_id = t.library_id)`));
}

function create({ db, log = console } = {}) {
    return createAccountData({
        db,
        service: 'vision',
        tables: TABLES,
        extraErase: eraseNamedTemplates,
        note: 'General answers keep no image bytes: an answer holds its cleaned text, a sha256 of the image and model provenance. Face templates and opt-in uploads are exported as AES-GCM ciphertext, never the server key.',
        log,
    });
}

module.exports = { create, TABLES, TASK_KEYED, TOPICS };
