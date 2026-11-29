'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { after, before, beforeEach, afterEach, describe, test } = require('node:test');
const {
    createTempDir,
    removeTempDir,
    querySql,
    startServer,
    officialClient,
} = require('./helpers');

const USER = 'a'.repeat(64);
const OTHER_USER = 'b'.repeat(64);

async function expectError(responsePromise, status, messagePattern) {
    const response = await responsePromise;
    assert.equal(response.status, status);
    assert.match(response.headers.get('content-type'), /^application\/json/);
    const body = await response.json();
    assert.equal(typeof body.error, 'string');
    if (messagePattern) {
        assert.match(body.error, messagePattern);
    }
    return body;
}

describe('REST API validation and integrity', () => {
    let dir;
    let dbPath;
    let server;
    let client;
    let dbCount = 0;

    before(async () => {
        dir = await createTempDir();
    });

    after(async () => {
        await removeTempDir(dir);
    });

    beforeEach(async () => {
        dbCount += 1;
        dbPath = path.join(dir, `api-${dbCount}.db`);
        server = await startServer({ dbPath });
        client = officialClient(server.baseUrl, USER);
    });

    afterEach(async () => {
        await server.close();
    });

    async function createItem(file, userClient = client) {
        const response = await userClient.create(file);
        assert.equal(response.status, 200, `create ${JSON.stringify(file)}`);
        return Number(await response.text());
    }

    async function allRows() {
        return querySql(dbPath, 'SELECT * FROM files ORDER BY id');
    }

    test('field names are never interpolated into SQL', async () => {
        const victim = officialClient(server.baseUrl, OTHER_USER);
        const victimFile = await createItem({ name: 'victim.txt', type: 'file' }, victim);
        const ownFile = await createItem({ name: 'own.txt', type: 'file' });
        const rowsBefore = await allRows();

        await expectError(client.update(ownFile, { "name = 'pwned', user_id = 'attacker' --": 1 }), 400, /Unknown/);
        await expectError(client.create({ name: 'x', type: 'file', 'type) VALUES ((SELECT 1))--': 1 }), 400, /Unknown/);
        await expectError(client.update(ownFile, { user_id: OTHER_USER }), 400, /read-only/);
        await expectError(client.update(ownFile, { id: victimFile }), 400, /read-only/);
        await expectError(client.create({ name: 'x', type: 'file', user_id: OTHER_USER }), 400);
        await expectError(client.update(ownFile, { type: 'directory' }), 400);
        await expectError(client.update(ownFile, { created_at: new Date().toISOString() }), 400);

        assert.deepEqual(await allRows(), rowsBefore);
    });

    test('values must have the expected JSON types', async () => {
        const fileId = await createItem({ name: 'f.txt', type: 'file' });
        // Objects with a toString key used to crash sqlite3 parameter binding (CVE-2022-21227).
        await expectError(client.create({ name: { toString: 1 }, type: 'file' }), 400, /name/);
        await expectError(client.update(fileId, { content: { toString: 1 } }), 400, /content/);
        await expectError(client.update(fileId, { size: [1] }), 400, /size/);
        await expectError(client.update(fileId, { size: -1 }), 400, /size/);
        await expectError(client.update(fileId, { size: 1.5 }), 400, /size/);
        await expectError(client.update(fileId, { parent_id: 'abc' }), 400, /parent_id/);
        await expectError(client.update(fileId, { updated_at: 'not a date' }), 400, /updated_at/);
        await expectError(client.update(fileId, { content: 'not json' }), 400, /content/);
        await expectError(client.update(fileId, { content: '{"a":1}' }), 400, /content/);
        await expectError(client.update(fileId, { content: '[1,2]' }), 400, /content/);
        await expectError(client.update(fileId, {}), 400, /No fields/);
        await expectError(client.create({ name: 'x', type: 'folder' }), 400, /type/);
        await expectError(client.create({ type: 'file' }), 400, /name is required/);
        await expectError(client.create({ name: 'x' }), 400, /type is required/);

        // Values the clients do send are accepted, including numeric strings and empty files.
        assert.equal((await client.update(fileId, { size: '10', content: '[]', updated_at: null })).status, 200);
        const [row] = await querySql(dbPath, 'SELECT size, content, updated_at FROM files WHERE id = ?', [fileId]);
        assert.deepEqual({ ...row }, { size: 10, content: '[]', updated_at: null });
    });

    test('names that break the folder tree are rejected', async () => {
        for (const name of ['', 'a/b', '/', '.', '..', '__proto__', 'nul\u0000l', 'x'.repeat(1025)]) {
            await expectError(client.create({ name, type: 'file' }), 400, /name|cannot be used/);
        }
        const fileId = await createItem({ name: 'ok.txt', type: 'file' });
        await expectError(client.update(fileId, { name: 'a/b' }), 400, /"\/"/);
        // Unusual but valid file names are accepted.
        for (const name of ['constructor', 'line\nbreak', ' spaced ', '...', 'ünïcødé \u{1F389}.txt']) {
            await createItem({ name, type: 'file' });
        }
    });

    test('request bodies must be JSON objects', async () => {
        const send = (body, contentType = 'application/json') => fetch(`${server.baseUrl}/files/create/${USER}`, {
            method: 'POST',
            headers: { 'Content-Type': contentType },
            body,
        });
        await expectError(send('{"name": "x", '), 400, /Malformed JSON/);
        await expectError(send('[1, 2]'), 400, /JSON object/);
        await expectError(send('"text"'), 400);
        await expectError(send('name=x&type=file', 'application/x-www-form-urlencoded'), 400, /JSON object/);
        await expectError(send(JSON.stringify({ name: 'x'.repeat(200 * 1024), type: 'file' })), 413, /too large/);
    });

    test('ids in the URL must be integers', async () => {
        await expectError(client.update('abc', { name: 'x' }), 400, /Invalid file id/);
        await expectError(client.remove('1.5'), 400, /Invalid file id/);
        await expectError(fetch(`${server.baseUrl}/files/get/${'x'.repeat(300)}`), 400, /Invalid user id/);
        await expectError(fetch(`${server.baseUrl}/files/get/a%0Ab`), 400, /Invalid user id/);
    });

    test('parent folders must exist, belong to the user and be folders', async () => {
        const fileId = await createItem({ name: 'f.txt', type: 'file' });
        const otherFolder = await createItem({ name: 'other', type: 'directory' }, officialClient(server.baseUrl, OTHER_USER));
        await expectError(client.create({ parent_id: 12345, name: 'x', type: 'file' }), 409, /Parent folder not found/);
        await expectError(client.create({ parent_id: fileId, name: 'x', type: 'file' }), 409, /Parent folder not found/);
        await expectError(client.create({ parent_id: otherFolder, name: 'x', type: 'file' }), 409, /Parent folder not found/);
        await expectError(client.update(fileId, { parent_id: otherFolder }), 409, /Parent folder not found/);
    });

    test('names must be unique within a folder', async () => {
        const folder = await createItem({ name: 'Folder', type: 'directory' });
        await createItem({ name: 'same.txt', type: 'file' });
        const inner = await createItem({ parent_id: folder, name: 'same.txt', type: 'file' });
        const other = await createItem({ name: 'other.txt', type: 'file' });

        await expectError(client.create({ name: 'same.txt', type: 'file' }), 409, /already exists/);
        await expectError(client.create({ name: 'Folder', type: 'directory' }), 409, /already exists/);
        await expectError(client.update(other, { name: 'same.txt' }), 409, /already exists/);
        await expectError(client.update(inner, { parent_id: null }), 409, /already exists/);
        // Names are case-sensitive, like the folder tree keys.
        await createItem({ name: 'SAME.txt', type: 'file' });
        // Another user may use the same names.
        await createItem({ name: 'same.txt', type: 'file' }, officialClient(server.baseUrl, OTHER_USER));
    });

    test('folders cannot be moved into themselves or their subfolders', async () => {
        const top = await createItem({ name: 'top', type: 'directory' });
        const middle = await createItem({ parent_id: top, name: 'middle', type: 'directory' });
        const bottom = await createItem({ parent_id: middle, name: 'bottom', type: 'directory' });

        await expectError(client.update(top, { parent_id: top }), 409, /into itself/);
        await expectError(client.update(top, { parent_id: bottom }), 409, /into itself/);
        await expectError(client.update(middle, { parent_id: bottom }), 409, /into itself/);

        // Valid moves, including back to the root with parent_id: null.
        assert.equal((await client.update(bottom, { parent_id: top })).status, 200);
        assert.equal((await client.update(middle, { parent_id: null })).status, 200);
        const tree = await (await client.getTree()).json();
        assert.deepEqual(Object.keys(tree.children).sort(), ['middle', 'top']);
        assert.deepEqual(Object.keys(tree.children.top.children), ['bottom']);
    });

    test('items cannot be attached to folders that are not reachable from the root', async () => {
        // A folder whose own parent no longer exists (left behind by the original server).
        const response = await client.create({ name: 'temp', type: 'directory' });
        const temp = Number(await response.text());
        const orphanParent = await createItem({ parent_id: temp, name: 'orphan-parent', type: 'directory' });
        await querySql(dbPath, 'DELETE FROM files WHERE id = ?', [temp]);
        await expectError(client.create({ parent_id: orphanParent, name: 'x', type: 'file' }), 409, /not reachable/);
    });

    test('only empty folders can be deleted', async () => {
        const folder = await createItem({ name: 'Folder', type: 'directory' });
        const child = await createItem({ parent_id: folder, name: 'child.txt', type: 'file' });
        await expectError(client.remove(folder), 409, /not empty/);

        assert.equal((await client.remove(child)).status, 200);
        const response = await client.remove(folder);
        assert.equal(response.status, 200);
        assert.equal(await response.json(), folder);
        assert.deepEqual(await allRows(), []);
    });

    test('missing items: deleting succeeds, updating returns 404', async () => {
        const response = await client.remove(777);
        assert.equal(response.status, 200);
        assert.equal(await response.json(), 777);
        await expectError(client.update(777, { name: 'x' }), 404, /not found/);
        // Another user's item behaves as missing and is left untouched.
        const otherFile = await createItem({ name: 'keep.txt', type: 'file' }, officialClient(server.baseUrl, OTHER_USER));
        await expectError(client.update(otherFile, { name: 'stolen.txt' }), 404);
        assert.equal((await client.remove(otherFile)).status, 200);
        assert.equal((await allRows()).length, 1);
    });

    test('unknown routes return a JSON 404', async () => {
        await expectError(fetch(`${server.baseUrl}/nope`), 404, /Not found/);
        await expectError(fetch(`${server.baseUrl}/files/get/`), 404);
    });

    test('health check reports the database status', async () => {
        const response = await fetch(`${server.baseUrl}/health`);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { status: 'ok' });
    });
});

describe('error handling', () => {
    test('unexpected errors return a generic message without internal details', async (t) => {
        const failingStore = {
            async ping() { throw new Error('disk I/O error'); },
            async getFileTree() { throw new Error('SQLITE_CORRUPT: secret internals'); },
        };
        const errors = [];
        t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
        const server = await startServer({ store: failingStore });
        try {
            const body = await expectError(fetch(`${server.baseUrl}/files/get/${USER}`), 500);
            assert.deepEqual(body, { error: 'Internal server error' });
            await expectError(fetch(`${server.baseUrl}/health`), 503, /Database unavailable/);
        } finally {
            await server.close();
        }
        assert.ok(errors.some((line) => line.includes('/files/get/:userId')), 'the route pattern is logged');
        assert.ok(errors.every((line) => !line.includes(USER)), 'the user id is never logged');
    });
});
