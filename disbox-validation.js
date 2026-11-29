'use strict';

// Input validation for the REST API.
//
// Only data that the official clients never send is rejected: unknown or read-only fields,
// values of the wrong type, and names that would corrupt the folder tree. Rows that are already
// stored are never validated, so legacy data stays readable exactly as before.

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.name = 'HttpError';
        this.status = status;
    }
}

const FILE_TYPES = new Set(['file', 'directory']);

// Columns a client may set. "id" and "user_id" are always server controlled.
const CREATE_FIELDS = new Set(['parent_id', 'name', 'type', 'size', 'content', 'created_at', 'updated_at']);
const UPDATE_FIELDS = new Set(['parent_id', 'name', 'size', 'content', 'updated_at']);

const MAX_USER_ID_LENGTH = 256;
const MAX_NAME_LENGTH = 1024;
const MAX_TIMESTAMP_LENGTH = 64;
const MAX_MESSAGE_ID_LENGTH = 64;

// Names that cannot be represented in the folder tree: "/" is the path separator used by the
// web client, "." and ".." are path segments, and "__proto__" cannot be stored as a key of the
// plain objects that hold folder children (the entry would silently disappear).
const RESERVED_NAMES = new Set(['.', '..', '__proto__']);

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function badRequest(message) {
    return new HttpError(400, message);
}

function parseUserId(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_USER_ID_LENGTH
        || CONTROL_CHARACTERS.test(value)) {
        throw badRequest('Invalid user id');
    }
    return value;
}

// Accepts JSON numbers and canonical decimal strings ("42"), like SQLite's INTEGER affinity did.
function toInteger(value) {
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) ? value : null;
    }
    if (typeof value === 'string' && /^-?\d{1,16}$/.test(value)) {
        const number = Number(value);
        return Number.isSafeInteger(number) ? number : null;
    }
    return null;
}

function parseFileId(value) {
    const id = toInteger(value);
    if (id === null) {
        throw badRequest('Invalid file id');
    }
    return id;
}

function parseParentId(value) {
    if (value === null) {
        return null;
    }
    const id = toInteger(value);
    if (id === null) {
        throw badRequest('parent_id must be an integer or null');
    }
    return id;
}

function parseName(value) {
    if (typeof value !== 'string') {
        throw badRequest('name must be a string');
    }
    if (value.length === 0 || value.length > MAX_NAME_LENGTH) {
        throw badRequest(`name must contain between 1 and ${MAX_NAME_LENGTH} characters`);
    }
    if (value.includes('/')) {
        throw badRequest('name must not contain "/"');
    }
    if (value.includes('\u0000')) {
        throw badRequest('name must not contain null characters');
    }
    if (RESERVED_NAMES.has(value)) {
        throw badRequest(`"${value}" cannot be used as a name`);
    }
    return value;
}

function parseType(value) {
    if (!FILE_TYPES.has(value)) {
        throw badRequest('type must be "file" or "directory"');
    }
    return value;
}

function parseSize(value) {
    if (value === null) {
        return null;
    }
    const size = toInteger(value);
    if (size === null || size < 0) {
        throw badRequest('size must be a non-negative integer or null');
    }
    return size;
}

// content holds the JSON-encoded array of Discord message ids that store the file chunks.
function parseContent(value) {
    if (value === null) {
        return null;
    }
    if (typeof value !== 'string') {
        throw badRequest('content must be a JSON string or null');
    }
    let ids;
    try {
        ids = JSON.parse(value);
    } catch {
        throw badRequest('content must be a JSON array of message ids');
    }
    const valid = Array.isArray(ids) && ids.every((id) => typeof id === 'string'
        && id.length > 0 && id.length <= MAX_MESSAGE_ID_LENGTH);
    if (!valid) {
        throw badRequest('content must be a JSON array of message ids');
    }
    return value;
}

function parseTimestamp(value, field) {
    if (value === null) {
        return null;
    }
    if (typeof value !== 'string' || value.length > MAX_TIMESTAMP_LENGTH || Number.isNaN(Date.parse(value))) {
        throw badRequest(`${field} must be a date string or null`);
    }
    return value;
}

const FIELD_PARSERS = {
    parent_id: parseParentId,
    name: parseName,
    type: parseType,
    size: parseSize,
    content: parseContent,
    created_at: (value) => parseTimestamp(value, 'created_at'),
    updated_at: (value) => parseTimestamp(value, 'updated_at'),
};

function parseFields(body, allowedFields) {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        throw badRequest('Request body must be a JSON object');
    }
    const fields = {};
    for (const [key, value] of Object.entries(body)) {
        if (!allowedFields.has(key)) {
            throw badRequest(`Unknown or read-only field: ${JSON.stringify(key).slice(0, 80)}`);
        }
        fields[key] = FIELD_PARSERS[key](value);
    }
    return fields;
}

// Body of POST /files/create/:userId. Root entries omit parent_id (or send null).
function parseCreateBody(body) {
    const fields = parseFields(body, CREATE_FIELDS);
    if (!('name' in fields)) {
        throw badRequest('name is required');
    }
    if (!('type' in fields)) {
        throw badRequest('type is required');
    }
    const now = new Date().toISOString();
    return {
        parent_id: fields.parent_id ?? null,
        name: fields.name,
        type: fields.type,
        size: fields.size ?? null,
        content: fields.content ?? null,
        created_at: 'created_at' in fields ? fields.created_at : now,
        updated_at: 'updated_at' in fields ? fields.updated_at : now,
    };
}

// Body of POST /files/update/:userId/:id. Only the fields present are changed.
function parseUpdateBody(body) {
    const fields = parseFields(body, UPDATE_FIELDS);
    if (Object.keys(fields).length === 0) {
        throw badRequest('No fields to update');
    }
    return fields;
}

module.exports = {
    HttpError,
    UPDATE_FIELDS,
    parseUserId,
    parseFileId,
    parseCreateBody,
    parseUpdateBody,
};
