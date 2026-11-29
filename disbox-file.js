'use strict';

const sqlite3 = require('sqlite3');
const { HttpError, UPDATE_FIELDS } = require('./disbox-validation');

// The table definition is unchanged from the original server so existing databases keep
// working as they are. Nothing here alters, rewrites or deletes existing rows or columns.
const CREATE_TABLE_SQL = `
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

// Additive, non-unique index: every query filters by user (and often by parent folder).
// It is not UNIQUE on purpose, so databases that already contain duplicate names stay valid.
const CREATE_INDEX_SQL = 'CREATE INDEX IF NOT EXISTS files_user_id_parent_id ON files (user_id, parent_id)';

// Builds the nested tree returned by GET /files/get/:userId.
// This is the original algorithm, kept as is so the response stays byte-for-byte identical,
// including for legacy anomalies: rows are processed in id order, later duplicates win,
// orphans and cycles stay hidden, and user_id is omitted from the output.
function buildFileTree(rows) {
    const allDirectories = {};
    const root = { children: {} };
    rows.forEach((row) => {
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
                    children: {},
                };
            }
            allDirectories[entry.parent_id].children[entry.name] = entry;
        }
    });
    return root;
}

function openDatabase(filename) {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(filename, (err) => (err ? reject(err) : resolve(db)));
    });
}

class FileStore {
    #db;
    #writeQueue = Promise.resolve();

    constructor(db) {
        this.#db = db;
    }

    static async open(filename) {
        const db = await openDatabase(filename);
        // Wait instead of failing when another process (for example a manual backup) holds a lock.
        db.configure('busyTimeout', 5000);
        const store = new FileStore(db);
        try {
            await store.#run(CREATE_TABLE_SQL);
        } catch (err) {
            await store.close().catch(() => {});
            throw err;
        }
        try {
            await store.#run(CREATE_INDEX_SQL);
        } catch (err) {
            // The index only speeds queries up; the server works without it.
            console.warn('Could not create the files index:', err.message);
        }
        return store;
    }

    #run(sql, params = []) {
        return new Promise((resolve, reject) => {
            this.#db.run(sql, params, function onRun(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ lastID: this.lastID, changes: this.changes });
                }
            });
        });
    }

    #get(sql, params = []) {
        return new Promise((resolve, reject) => {
            this.#db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
        });
    }

    #all(sql, params = []) {
        return new Promise((resolve, reject) => {
            this.#db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
        });
    }

    // Write operations run one at a time so their integrity checks (parent folder, duplicate
    // names, empty folders) cannot interleave with another write.
    #exclusive(task) {
        const result = this.#writeQueue.then(() => task());
        this.#writeQueue = result.catch(() => {});
        return result;
    }

    async ping() {
        await this.#get('SELECT 1');
    }

    async getFileTree(userId) {
        // ORDER BY id reproduces the order of the original full-table scan now that an index
        // exists, which keeps the generated tree (and the JSON key order) identical.
        const rows = await this.#all('SELECT * FROM files WHERE user_id = ? ORDER BY id', [userId]);
        return buildFileTree(rows);
    }

    // Ensures parentId is a folder of this user that is attached to the root of the tree,
    // and that it is not movingId itself or one of its descendants.
    async #assertValidParent(userId, parentId, movingId = null) {
        const visited = new Set();
        let currentId = parentId;
        while (currentId !== null) {
            if (currentId === movingId) {
                throw new HttpError(409, 'A folder cannot be moved into itself or one of its subfolders');
            }
            if (visited.has(currentId)) {
                throw new HttpError(409, 'Parent folder is not reachable from the root folder');
            }
            visited.add(currentId);
            const row = await this.#get(
                'SELECT parent_id, type FROM files WHERE user_id = ? AND id = ?',
                [userId, currentId],
            );
            if (!row || row.type !== 'directory') {
                throw new HttpError(409, currentId === parentId
                    ? 'Parent folder not found'
                    : 'Parent folder is not reachable from the root folder');
            }
            currentId = row.parent_id;
        }
    }

    async #assertNameAvailable(userId, parentId, name, ignoredId = null) {
        const existing = await this.#get(
            'SELECT id FROM files WHERE user_id = ? AND parent_id IS ? AND name = ? AND id IS NOT ? LIMIT 1',
            [userId, parentId, name, ignoredId],
        );
        if (existing) {
            throw new HttpError(409, 'An item with this name already exists in this folder');
        }
    }

    // Returns the id of the new row.
    createFile(userId, file) {
        return this.#exclusive(async () => {
            if (file.parent_id !== null) {
                await this.#assertValidParent(userId, file.parent_id);
            }
            await this.#assertNameAvailable(userId, file.parent_id, file.name);
            const { lastID } = await this.#run(
                `INSERT INTO files (user_id, parent_id, name, type, size, content, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [userId, file.parent_id, file.name, file.type, file.size, file.content, file.created_at, file.updated_at],
            );
            return lastID;
        });
    }

    updateFile(userId, id, changes) {
        return this.#exclusive(async () => {
            const row = await this.#get(
                'SELECT parent_id, name FROM files WHERE user_id = ? AND id = ?',
                [userId, id],
            );
            if (!row) {
                throw new HttpError(404, 'File not found');
            }
            const parentId = 'parent_id' in changes ? changes.parent_id : row.parent_id;
            const name = 'name' in changes ? changes.name : row.name;
            const parentChanged = parentId !== row.parent_id;
            if (parentChanged && parentId !== null) {
                await this.#assertValidParent(userId, parentId, id);
            }
            if (parentChanged || name !== row.name) {
                await this.#assertNameAvailable(userId, parentId, name, id);
            }

            const columns = Object.keys(changes);
            if (columns.some((column) => !UPDATE_FIELDS.has(column))) {
                throw new Error('Refusing to update a column outside the allowlist');
            }
            const assignments = columns.map((column) => `${column} = ?`).join(', ');
            await this.#run(
                `UPDATE files SET ${assignments} WHERE user_id = ? AND id = ?`,
                [...columns.map((column) => changes[column]), userId, id],
            );
        });
    }

    // Deleting an item that no longer exists succeeds, like before, so retries are harmless.
    deleteFile(userId, id) {
        return this.#exclusive(async () => {
            const row = await this.#get('SELECT type FROM files WHERE user_id = ? AND id = ?', [userId, id]);
            if (!row) {
                return;
            }
            if (row.type === 'directory') {
                const child = await this.#get(
                    'SELECT id FROM files WHERE user_id = ? AND parent_id = ? LIMIT 1',
                    [userId, id],
                );
                if (child) {
                    throw new HttpError(409, 'Folder is not empty');
                }
            }
            await this.#run('DELETE FROM files WHERE user_id = ? AND id = ?', [userId, id]);
        });
    }

    close() {
        return new Promise((resolve, reject) => {
            this.#db.close((err) => (err ? reject(err) : resolve()));
        });
    }
}

module.exports = {
    FileStore,
    buildFileTree,
};
