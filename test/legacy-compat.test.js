'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');
const { FileStore } = require('../disbox-file');
const {
    LEGACY_SCHEMA,
    legacyBuildFileTree,
    createTempDir,
    removeTempDir,
    seedLegacyDatabase,
    querySql,
    startServer,
    officialClient,
} = require('./helpers');

const USER = 'a'.repeat(64);
const OTHER_USER = 'b'.repeat(64);
const TIME = '2024-01-01T00:00:00.000Z';

// Legacy rows, including the anomalies that older server versions allowed to be stored.
const LEGACY_ROWS = [
    { id: 1, user_id: USER, parent_id: null, name: 'Docs', type: 'directory', created_at: TIME, updated_at: TIME },
    { id: 2, user_id: USER, parent_id: 1, name: 'a.txt', type: 'file', size: 123, content: '["111","222"]', created_at: TIME, updated_at: TIME },
    // Failed upload: no size and no content.
    { id: 3, user_id: USER, parent_id: null, name: 'b.bin', type: 'file', created_at: TIME, updated_at: TIME },
    // Child stored before its parent folder (moved into a newer folder).
    { id: 4, user_id: USER, parent_id: 6, name: 'early.txt', type: 'file', size: 1, content: '["333"]', created_at: TIME, updated_at: TIME },
    { id: 5, user_id: USER, parent_id: null, name: 'Empty', type: 'directory', created_at: TIME, updated_at: TIME },
    { id: 6, user_id: USER, parent_id: 1, name: 'Late', type: 'directory', created_at: TIME, updated_at: TIME },
    // Duplicate names in one folder: the row with the highest id wins.
    { id: 7, user_id: USER, parent_id: 1, name: 'dup.txt', type: 'file', size: 7, content: '["7"]', created_at: TIME, updated_at: TIME },
    { id: 8, user_id: USER, parent_id: 1, name: 'dup.txt', type: 'file', size: 8, content: '["8"]', created_at: TIME, updated_at: TIME },
    // Orphan, cycle and self-parent: hidden from the tree.
    { id: 9, user_id: USER, parent_id: 999, name: 'orphan.txt', type: 'file', created_at: TIME, updated_at: TIME },
    { id: 10, user_id: USER, parent_id: 11, name: 'cycleA', type: 'directory', created_at: TIME, updated_at: TIME },
    { id: 11, user_id: USER, parent_id: 10, name: 'cycleB', type: 'directory', created_at: TIME, updated_at: TIME },
    { id: 12, user_id: USER, parent_id: 12, name: 'self', type: 'directory', created_at: TIME, updated_at: TIME },
    // Names that are rejected for new data but must stay readable.
    { id: 13, user_id: USER, parent_id: null, name: 'slash/name.txt', type: 'file', created_at: TIME, updated_at: TIME },
    { id: 14, user_id: USER, parent_id: null, name: '__proto__', type: 'file', created_at: TIME, updated_at: TIME },
    { id: 15, user_id: USER, parent_id: null, name: 'constructor', type: 'file', created_at: TIME, updated_at: TIME },
    { id: 16, user_id: USER, parent_id: null, name: null, type: 'file' },
    // Child of a file.
    { id: 17, user_id: USER, parent_id: 2, name: 'under-a-file.txt', type: 'file', created_at: TIME, updated_at: TIME },
    // Other users.
    { id: 18, user_id: OTHER_USER, parent_id: null, name: 'secret.txt', type: 'file', size: 5, content: '["999"]', created_at: TIME, updated_at: TIME },
    { id: 19, user_id: 'legacy user id', parent_id: null, name: 'x', type: 'file', created_at: TIME, updated_at: TIME },
];

async function legacyResponseBody(dbPath, userId) {
    // Same query as the original server, run before the new index exists.
    const rows = await querySql(dbPath, 'SELECT * FROM files WHERE user_id = ?', [userId]);
    return JSON.stringify(legacyBuildFileTree(rows));
}

describe('compatibility with existing databases', () => {
    let dir;

    before(async () => {
        dir = await createTempDir();
    });

    after(async () => {
        await removeTempDir(dir);
    });

    test('GET /files/get returns the same bytes as the original server', async () => {
        const dbPath = path.join(dir, 'tree.db');
        await seedLegacyDatabase(dbPath, LEGACY_ROWS);
        const expected = {
            [USER]: await legacyResponseBody(dbPath, USER),
            [OTHER_USER]: await legacyResponseBody(dbPath, OTHER_USER),
            'legacy user id': await legacyResponseBody(dbPath, 'legacy user id'),
            [`${'c'.repeat(64)}`]: await legacyResponseBody(dbPath, 'c'.repeat(64)),
        };

        const server = await startServer({ dbPath });
        try {
            for (const [userId, body] of Object.entries(expected)) {
                const response = await fetch(`${server.baseUrl}/files/get/${encodeURIComponent(userId)}`);
                assert.equal(response.status, 200);
                assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
                assert.equal(await response.text(), body, `tree of ${userId}`);
            }
        } finally {
            await server.close();
        }
        assert.equal(expected['c'.repeat(64)], '{"children":{}}');
        assert.ok(!expected[USER].includes('user_id'));
        assert.ok(!expected[USER].includes('secret.txt'));
    });

    test('extra columns added to the table by hand are still returned', async () => {
        const dbPath = path.join(dir, 'extra-column.db');
        const schema = LEGACY_SCHEMA.replace('updated_at TEXT', 'updated_at TEXT,\n    note TEXT');
        await seedLegacyDatabase(dbPath, [
            { id: 1, user_id: USER, parent_id: null, name: 'n.txt', type: 'file', note: 'kept', created_at: TIME, updated_at: TIME },
        ], { schema });
        const expected = await legacyResponseBody(dbPath, USER);

        const server = await startServer({ dbPath });
        try {
            const response = await fetch(`${server.baseUrl}/files/get/${USER}`);
            assert.equal(await response.text(), expected);
            assert.ok(expected.includes('"note":"kept"'));
        } finally {
            await server.close();
        }
    });

    test('opening a database never changes the table or its rows, it only adds an index', async () => {
        const dbPath = path.join(dir, 'schema.db');
        await seedLegacyDatabase(dbPath, LEGACY_ROWS);
        const columnsBefore = await querySql(dbPath, 'PRAGMA table_info(files)');
        const rowsBefore = await querySql(dbPath, 'SELECT * FROM files ORDER BY id');

        for (let i = 0; i < 2; i++) {
            const store = await FileStore.open(dbPath);
            await store.close();
        }

        assert.deepEqual(await querySql(dbPath, 'PRAGMA table_info(files)'), columnsBefore);
        assert.deepEqual(await querySql(dbPath, 'SELECT * FROM files ORDER BY id'), rowsBefore);
        const objects = await querySql(dbPath, "SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'files' ORDER BY name");
        assert.deepEqual(objects.map(({ type, name }) => `${type}:${name}`), ['table:files', 'index:files_user_id_parent_id']);
        assert.ok(!/unique/i.test(objects[1].sql), 'the index must not be UNIQUE');
    });

    test('a new database gets the original table definition', async () => {
        const dbPath = path.join(dir, 'fresh.db');
        const store = await FileStore.open(dbPath);
        await store.close();
        const legacyPath = path.join(dir, 'fresh-legacy.db');
        await seedLegacyDatabase(legacyPath, []);
        assert.deepEqual(
            await querySql(dbPath, 'PRAGMA table_info(files)'),
            await querySql(legacyPath, 'PRAGMA table_info(files)'),
        );
    });

    test('requests shaped like the official web client keep working', async () => {
        const dbPath = path.join(dir, 'client.db');
        const server = await startServer({ dbPath });
        const client = officialClient(server.baseUrl, USER);
        try {
            // createDirectory at the root: the client omits parent_id.
            let response = await client.create({ name: 'Photos', type: 'directory', created_at: TIME, updated_at: TIME });
            assert.equal(response.status, 200);
            const folderId = Number(await response.text());
            assert.ok(Number.isInteger(folderId) && folderId > 0);

            // uploadFile: create the row, then store size and chunk message ids.
            response = await client.create({ parent_id: folderId, name: 'cat.png', type: 'file', created_at: TIME, updated_at: TIME });
            assert.equal(response.status, 200);
            const fileId = Number(await response.text());
            response = await client.update(fileId, { size: 42, content: JSON.stringify(['1234567890123456789']), updated_at: TIME });
            assert.equal(response.status, 200);
            assert.equal(await response.text(), String(fileId));

            // renameFile and moveFile.
            response = await client.update(fileId, { name: 'kitten.png', updated_at: TIME });
            assert.equal(response.status, 200);
            response = await client.create({ name: 'Archive', type: 'directory', created_at: TIME, updated_at: TIME });
            const archiveId = Number(await response.text());
            response = await client.update(fileId, { parent_id: archiveId, updated_at: TIME });
            assert.equal(response.status, 200);
            // Moving to the root with the original client sends parent_id: undefined (dropped by JSON).
            response = await client.update(fileId, { parent_id: undefined, updated_at: TIME });
            assert.equal(response.status, 200);

            response = await client.getTree();
            const tree = await response.json();
            assert.deepEqual(Object.keys(tree.children), ['Photos', 'Archive']);
            assert.deepEqual(tree.children.Archive.children['kitten.png'], {
                id: fileId,
                parent_id: archiveId,
                name: 'kitten.png',
                type: 'file',
                size: 42,
                content: '["1234567890123456789"]',
                created_at: TIME,
                updated_at: TIME,
            });

            // deleteFile parses the response with response.json().
            response = await client.remove(fileId);
            assert.equal(response.status, 200);
            assert.equal(await response.json(), fileId);
            response = await client.remove(folderId);
            assert.equal(response.status, 200);
            assert.equal(await response.json(), folderId);

            response = await client.getTree();
            assert.deepEqual(Object.keys((await response.json()).children), ['Archive']);
        } finally {
            await server.close();
        }
    });

    test('legacy rows can still be renamed, moved and deleted', async () => {
        const dbPath = path.join(dir, 'legacy-edit.db');
        await seedLegacyDatabase(dbPath, LEGACY_ROWS);
        const server = await startServer({ dbPath });
        const client = officialClient(server.baseUrl, USER);
        try {
            // Rename the winning duplicate to its own name (no change) and then to a free name.
            assert.equal((await client.update(8, { name: 'dup.txt' })).status, 200);
            assert.equal((await client.update(8, { name: 'dup-2.txt' })).status, 200);
            // The hidden duplicate is now visible and can be handled normally.
            const tree = await (await client.getTree()).json();
            assert.equal(tree.children.Docs.children['dup.txt'].id, 7);
            // A legacy name containing "/" can be renamed to a valid one.
            assert.equal((await client.update(13, { name: 'slash-name.txt' })).status, 200);
            // Files without content (failed uploads) can be deleted.
            assert.equal((await client.remove(3)).status, 200);
        } finally {
            await server.close();
        }
    });
});
