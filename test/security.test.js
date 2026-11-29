'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');
const { createTempDir, removeTempDir, rawRequest, startServer } = require('./helpers');

const USER = 'a'.repeat(64);
const WEB_ORIGIN = 'https://disboxapp.github.io';

describe('security headers and cross-origin policies', () => {
    let dir;
    let count = 0;

    before(async () => {
        dir = await createTempDir();
    });

    after(async () => {
        await removeTempDir(dir);
    });

    async function withServer(env, run) {
        count += 1;
        const server = await startServer({ dbPath: path.join(dir, `security-${count}.db`), env });
        try {
            await run(server.baseUrl);
        } finally {
            await server.close();
        }
    }

    test('API responses carry hardening headers', async () => {
        await withServer({}, async (baseUrl) => {
            for (const url of [`${baseUrl}/files/get/${USER}`, `${baseUrl}/nope`, `${baseUrl}/health`]) {
                const response = await fetch(url);
                const header = (name) => response.headers.get(name);
                assert.equal(header('content-security-policy'), "default-src 'none';frame-ancestors 'none'");
                assert.equal(header('x-content-type-options'), 'nosniff');
                assert.equal(header('x-frame-options'), 'DENY');
                assert.equal(header('cross-origin-resource-policy'), 'same-origin');
                assert.equal(header('cross-origin-opener-policy'), 'same-origin');
                assert.equal(header('referrer-policy'), 'no-referrer');
                assert.match(header('strict-transport-security'), /^max-age=\d+/);
                assert.equal(header('x-powered-by'), null);
                assert.match(header('content-type'), /^application\/json/);
            }
        });
    });

    test('CORS stays open to every origin by default (no credentials)', async () => {
        await withServer({}, async (baseUrl) => {
            let response = await fetch(`${baseUrl}/files/get/${USER}`, { headers: { Origin: WEB_ORIGIN } });
            assert.equal(response.headers.get('access-control-allow-origin'), '*');
            assert.equal(response.headers.get('access-control-allow-credentials'), null);
            assert.equal(response.headers.get('access-control-expose-headers'), 'Retry-After');

            response = await fetch(`${baseUrl}/files/create/${USER}`, {
                method: 'OPTIONS',
                headers: {
                    Origin: WEB_ORIGIN,
                    'Access-Control-Request-Method': 'POST',
                    'Access-Control-Request-Headers': 'content-type',
                    'Sec-Fetch-Site': 'cross-site',
                    'Sec-Fetch-Mode': 'cors',
                    'Sec-Fetch-Dest': 'empty',
                },
            });
            assert.equal(response.status, 204);
            assert.equal(response.headers.get('access-control-allow-origin'), '*');
            assert.match(response.headers.get('access-control-allow-methods'), /POST/);
            assert.match(response.headers.get('access-control-allow-methods'), /DELETE/);
            assert.equal(response.headers.get('access-control-allow-headers'), 'content-type');
            assert.equal(response.headers.get('access-control-max-age'), '7200');
        });
    });

    test('CORS_ORIGINS restricts the allowed origins after URL normalization', async () => {
        const env = { CORS_ORIGINS: 'https://disboxapp.github.io/web/, http://localhost:3000' };
        await withServer(env, async (baseUrl) => {
            const originHeader = async (origin) => {
                const response = await fetch(`${baseUrl}/files/get/${USER}`, { headers: { Origin: origin } });
                assert.equal(response.status, 200);
                assert.match(response.headers.get('vary'), /Origin/);
                return response.headers.get('access-control-allow-origin');
            };
            assert.equal(await originHeader(WEB_ORIGIN), WEB_ORIGIN);
            assert.equal(await originHeader('http://localhost:3000'), 'http://localhost:3000');
            assert.equal(await originHeader('https://disboxapp.github.io.attacker.example'), null);
            assert.equal(await originHeader('http://disboxapp.github.io'), null);
            assert.equal(await originHeader('null'), null);
        });
    });

    test('Fetch Metadata policy blocks cross-site requests that are not API calls', async () => {
        await withServer({}, async (baseUrl) => {
            const request = (method, metadata, url = `${baseUrl}/files/get/${USER}`) => rawRequest(url, {
                method,
                headers: {
                    'Sec-Fetch-Site': metadata[0],
                    'Sec-Fetch-Mode': metadata[1],
                    'Sec-Fetch-Dest': metadata[2],
                },
            });
            // The web app's fetch() calls and their preflights.
            assert.equal((await request('GET', ['cross-site', 'cors', 'empty'])).status, 200);
            // Opening an API URL in a tab.
            assert.equal((await request('GET', ['cross-site', 'navigate', 'document'])).status, 200);
            assert.equal((await request('GET', ['none', 'navigate', 'document'])).status, 200);
            assert.equal((await request('GET', ['same-origin', 'same-origin', 'empty'])).status, 200);

            // Subresource loads (<script>, <img>), plugin embeds and cross-site form posts.
            const blocked = [
                ['GET', ['cross-site', 'no-cors', 'script']],
                ['GET', ['cross-site', 'no-cors', 'image']],
                ['GET', ['same-site', 'no-cors', 'script']],
                ['GET', ['cross-site', 'navigate', 'embed']],
                ['POST', ['cross-site', 'navigate', 'document']],
            ];
            for (const [method, metadata] of blocked) {
                const response = await request(method, metadata, method === 'POST'
                    ? `${baseUrl}/files/create/${USER}`
                    : `${baseUrl}/files/get/${USER}`);
                assert.equal(response.status, 403, metadata.join(' '));
                assert.deepEqual(JSON.parse(response.body), { error: 'Cross-site request blocked' });
            }

            const response = await rawRequest(`${baseUrl}/files/get/${USER}`);
            assert.equal(response.status, 200);
            assert.match(response.headers.vary, /Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site/);
        });
    });

    test('rate limiting answers 429 with Retry-After and skips the health check', async () => {
        await withServer({ RATE_LIMIT_MAX: '3', RATE_LIMIT_WINDOW_MS: '60000' }, async (baseUrl) => {
            for (let i = 0; i < 3; i++) {
                const response = await fetch(`${baseUrl}/files/get/${USER}`);
                assert.equal(response.status, 200);
                assert.ok(response.headers.get('ratelimit'));
            }
            const limited = await fetch(`${baseUrl}/files/get/${USER}`, { headers: { Origin: WEB_ORIGIN } });
            assert.equal(limited.status, 429);
            assert.match(limited.headers.get('retry-after'), /^\d+$/);
            assert.equal(limited.headers.get('access-control-allow-origin'), '*');
            assert.deepEqual(await limited.json(), { error: 'Too many requests, please try again later' });

            for (let i = 0; i < 5; i++) {
                assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
            }
        });
    });

    test('RATE_LIMIT_MAX=0 disables rate limiting', async () => {
        await withServer({ RATE_LIMIT_MAX: '0' }, async (baseUrl) => {
            for (let i = 0; i < 20; i++) {
                const response = await fetch(`${baseUrl}/files/get/${USER}`);
                assert.equal(response.status, 200);
                assert.equal(response.headers.get('ratelimit'), null);
            }
        });
    });
});
