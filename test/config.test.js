'use strict';

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const { ConfigError, loadConfig } = require('../disbox-config');

describe('configuration', () => {
    test('defaults match the original server', () => {
        assert.deepEqual(loadConfig({}), {
            port: 8080,
            dbUrl: 'disbox.db',
            corsOrigins: '*',
            trustProxy: false,
            bodyLimit: '100kb',
            rateLimit: { windowMs: 60000, max: 600 },
        });
    });

    test('reads the variables used by the Docker image', () => {
        const config = loadConfig({ PORT: '8080', DB_URL: '/data/sqlite.db' });
        assert.equal(config.port, 8080);
        assert.equal(config.dbUrl, '/data/sqlite.db');
    });

    test('trusts one proxy hop on fly.io unless TRUST_PROXY says otherwise', () => {
        assert.equal(loadConfig({ FLY_APP_NAME: 'disbox-server' }).trustProxy, 1);
        assert.equal(loadConfig({ FLY_APP_NAME: 'disbox-server', TRUST_PROXY: 'false' }).trustProxy, false);
        assert.equal(loadConfig({ TRUST_PROXY: 'true' }).trustProxy, true);
        assert.equal(loadConfig({ TRUST_PROXY: '2' }).trustProxy, 2);
        assert.equal(loadConfig({ TRUST_PROXY: 'loopback, 10.0.0.0/8' }).trustProxy, 'loopback, 10.0.0.0/8');
    });

    test('CORS_ORIGINS is parsed into normalized origins', () => {
        assert.equal(loadConfig({ CORS_ORIGINS: '*' }).corsOrigins, '*');
        assert.equal(loadConfig({ CORS_ORIGINS: ' ' }).corsOrigins, '*');
        assert.equal(loadConfig({ CORS_ORIGINS: 'https://a.example, *' }).corsOrigins, '*');
        assert.deepEqual(
            loadConfig({ CORS_ORIGINS: 'https://disboxapp.github.io/web/, https://a.example:443,http://localhost:3000' }).corsOrigins,
            new Set(['https://disboxapp.github.io', 'https://a.example', 'http://localhost:3000']),
        );
        assert.throws(() => loadConfig({ CORS_ORIGINS: 'not an origin' }), ConfigError);
        assert.throws(() => loadConfig({ CORS_ORIGINS: 'null' }), ConfigError);
        assert.throws(() => loadConfig({ CORS_ORIGINS: 'data:text/html,hi' }), ConfigError);
    });

    test('rejects invalid numbers and sizes', () => {
        assert.throws(() => loadConfig({ PORT: 'abc' }), ConfigError);
        assert.throws(() => loadConfig({ PORT: '70000' }), ConfigError);
        assert.throws(() => loadConfig({ RATE_LIMIT_MAX: '-1' }), ConfigError);
        assert.throws(() => loadConfig({ RATE_LIMIT_WINDOW_MS: '10' }), ConfigError);
        assert.throws(() => loadConfig({ BODY_LIMIT: 'lots' }), ConfigError);
        assert.equal(loadConfig({ BODY_LIMIT: '1mb' }).bodyLimit, '1mb');
        assert.equal(loadConfig({ RATE_LIMIT_MAX: '0' }).rateLimit.max, 0);
    });
});
