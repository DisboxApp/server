'use strict';

// Runtime configuration read from environment variables.
// Every variable is optional: the defaults reproduce the behavior of the original server
// (same port, same database path, CORS open to every origin, 100 kB JSON bodies).

const DEFAULT_PORT = 8080;
const DEFAULT_DB_URL = 'disbox.db';
const DEFAULT_BODY_LIMIT = '100kb';
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const DEFAULT_RATE_LIMIT_MAX = 600;

class ConfigError extends Error {}

function readInteger(env, name, defaultValue, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') {
        return defaultValue;
    }
    if (!/^\d+$/.test(raw.trim())) {
        throw new ConfigError(`${name} must be a whole number, got "${raw}"`);
    }
    const value = Number(raw.trim());
    if (value < min || value > max) {
        throw new ConfigError(`${name} must be between ${min} and ${max}, got ${value}`);
    }
    return value;
}

// CORS_ORIGINS: "*" (default) or a comma-separated list of origins such as
// "https://disboxapp.github.io,http://localhost:3000".
// Entries are parsed with the URL parser and reduced to their serialized origin, so values
// with a path, a trailing slash or an explicit default port still match the browser's
// Origin header. Opaque origins ("null", data: and file: URLs) are rejected.
function readCorsOrigins(env) {
    const raw = (env.CORS_ORIGINS ?? '').trim();
    if (raw === '' || raw === '*') {
        return '*';
    }
    const origins = new Set();
    for (const entry of raw.split(',').map((part) => part.trim()).filter(Boolean)) {
        if (entry === '*') {
            return '*';
        }
        let origin;
        try {
            origin = new URL(entry).origin;
        } catch {
            throw new ConfigError(`CORS_ORIGINS contains an invalid origin: "${entry}"`);
        }
        if (origin === 'null') {
            throw new ConfigError(`CORS_ORIGINS cannot contain an opaque origin: "${entry}"`);
        }
        origins.add(origin);
    }
    return origins.size === 0 ? '*' : origins;
}

// TRUST_PROXY follows Express' "trust proxy" setting: "true", "false", a number of hops,
// or a comma-separated list of addresses/subnets. When unset, the server trusts exactly one
// proxy hop on fly.io (detected through FLY_APP_NAME, which fly.io sets on every machine) so
// rate limiting sees the real client address, and trusts nothing elsewhere.
function readTrustProxy(env) {
    const raw = (env.TRUST_PROXY ?? '').trim();
    if (raw === '') {
        return env.FLY_APP_NAME ? 1 : false;
    }
    if (raw === 'true') {
        return true;
    }
    if (raw === 'false') {
        return false;
    }
    if (/^\d+$/.test(raw)) {
        return Number(raw);
    }
    return raw;
}

function readBodyLimit(env) {
    const raw = (env.BODY_LIMIT ?? '').trim();
    if (raw === '') {
        return DEFAULT_BODY_LIMIT;
    }
    if (!/^\d+(\.\d+)?\s*(b|kb|mb)?$/i.test(raw)) {
        throw new ConfigError(`BODY_LIMIT must look like "100kb" or "1mb", got "${raw}"`);
    }
    return raw;
}

function loadConfig(env = process.env) {
    return {
        port: readInteger(env, 'PORT', DEFAULT_PORT, { min: 0, max: 65535 }),
        dbUrl: env.DB_URL || DEFAULT_DB_URL,
        corsOrigins: readCorsOrigins(env),
        trustProxy: readTrustProxy(env),
        bodyLimit: readBodyLimit(env),
        rateLimit: {
            windowMs: readInteger(env, 'RATE_LIMIT_WINDOW_MS', DEFAULT_RATE_LIMIT_WINDOW_MS, { min: 1000 }),
            // 0 disables rate limiting.
            max: readInteger(env, 'RATE_LIMIT_MAX', DEFAULT_RATE_LIMIT_MAX),
        },
    };
}

module.exports = {
    ConfigError,
    loadConfig,
};
