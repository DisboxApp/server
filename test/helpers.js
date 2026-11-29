'use strict';

const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const sqlite3 = require('sqlite3');
const { loadConfig } = require('../disbox-config');
const { FileStore } = require('../disbox-file');
const { createApp } = require('../disbox-app');

// Schema created by the original server (commit 25a5b65).
const LEGACY_SCHEMA = `
CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY,
    user_id TEXT,
    parent_id INTEGER,
    name TEXT,
    type TEXT,
    size INTEGER,
    content TEXT,
    created_at TEXT,
    updated_at TEXT
);`;

// Verbatim copy of the tree builder of the original server (getFileTree in commit 25a5b65),
// used as the reference implementation in compatibility tests.
function legacyBuildFileTree(rows) {
    const allDirectories = {};
    const root = {children:{}};
    rows.forEach(row => {
        let entry = row;
        row.user_id = undefined;
        if (row.type === 'directory') {
            if (!(row.id in allDirectories)) {
                allDirectories[row.id] = { ...row, children: {} };
            } else {
                allDirectories[row.id] = { ...allDirectories[row.id], ...row };
            }
            entry = allDirectories[row.id];
        }

        if (entry.parent_id === null) {
            root.children[entry.name] = entry;
        } else {
            if (!(entry.parent_id in allDirectories)) {
                allDirectories[entry.parent_id] = {
                    children: {}
                };
            }
            allDirectories[entry.parent_id].children[entry.name] = entry;
        }
    });
    return root;
}

async function createTempDir() {
    return fs.mkdtemp(path.join(os.tmpdir(), 'disbox-server-test-'));
}

async function removeTempDir(dir) {
    await fs.rm(dir, { recursive: true, force: true });
}

function openRawDatabase(filename) {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(filename, (err) => (err ? reject(err) : resolve(db)));
    });
}

function runSql(db, sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, (err) => (err ? reject(err) : resolve()));
    });
}

function allSql(db, sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
    });
}

function closeDb(db) {
    return new Promise((resolve, reject) => db.close((err) => (err ? reject(err) : resolve())));
}

// Creates a database the way the original server did and inserts rows with explicit ids.
async function seedLegacyDatabase(filename, rows, { schema = LEGACY_SCHEMA } = {}) {
    const db = await openRawDatabase(filename);
    try {
        await runSql(db, schema);
        for (const row of rows) {
            const columns = Object.keys(row);
            await runSql(
                db,
                `INSERT INTO files (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
                columns.map((column) => row[column]),
            );
        }
    } finally {
        await closeDb(db);
    }
}

// Runs a read-only query on a database file with a separate connection.
async function querySql(filename, sql, params = []) {
    const db = await openRawDatabase(filename);
    try {
        return await allSql(db, sql, params);
    } finally {
        await closeDb(db);
    }
}

// Starts the real application on an ephemeral port.
async function startServer({ dbPath, env = {}, store: providedStore } = {}) {
    const config = loadConfig({ RATE_LIMIT_MAX: '0', ...env });
    const store = providedStore ?? await FileStore.open(dbPath);
    const server = http.createServer(createApp({ store, config }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    return {
        baseUrl,
        store,
        async close() {
            await new Promise((resolve) => {
                server.close(resolve);
                server.closeAllConnections();
            });
            if (!providedStore) {
                await store.close();
            }
        },
    };
}

// Sends a request with exactly the given headers. fetch() cannot be used for Fetch Metadata
// tests because it always sends its own Sec-Fetch-Mode header.
function rawRequest(url, { method = 'GET', headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const request = http.request(url, { method, headers }, (response) => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => {
                body += chunk;
            });
            response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
        });
        request.on('error', reject);
        request.end();
    });
}

// Sends requests exactly like the official web client (src/disbox-file-manager.js).
function officialClient(baseUrl, userId) {
    const postJson = (url, body) => fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    return {
        getTree: () => fetch(`${baseUrl}/files/get/${userId}`),
        create: (file) => postJson(`${baseUrl}/files/create/${userId}`, file),
        update: (id, changes) => postJson(`${baseUrl}/files/update/${userId}/${id}`, changes),
        remove: (id) => fetch(`${baseUrl}/files/delete/${userId}/${id}`, { method: 'DELETE' }),
    };
}

module.exports = {
    LEGACY_SCHEMA,
    legacyBuildFileTree,
    createTempDir,
    removeTempDir,
    seedLegacyDatabase,
    querySql,
    rawRequest,
    startServer,
    officialClient,
};
