'use strict';

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const {
    HttpError,
    parseUserId,
    parseFileId,
    parseCreateBody,
    parseUpdateBody,
} = require('./disbox-validation');

// Browsers cap preflight caching at a few hours; this avoids one extra OPTIONS request
// for most API calls made by the web app.
const PREFLIGHT_MAX_AGE_SECONDS = 2 * 60 * 60;

// Fetch Metadata resource isolation policy, adapted to an API that is called cross-site by
// design (the web app is served from another origin). CORS requests are allowed because CORS
// decides what a page may read and the API uses no cookies. Cross-site requests that cannot be
// legitimate API calls are rejected before any database access: no-cors subresource loads
// (<script>, <img>, ...), plugin embeds and non-GET navigations such as form posts.
// "same-site" is treated like "cross-site" because other apps can share the hosting domain.
function resourceIsolationPolicy(req, res, next) {
    res.vary('Sec-Fetch-Dest');
    res.vary('Sec-Fetch-Mode');
    res.vary('Sec-Fetch-Site');

    const site = req.get('Sec-Fetch-Site');
    // Requests without Fetch Metadata come from older browsers and non-browser clients.
    if (!site || site === 'same-origin' || site === 'none') {
        return next();
    }
    const mode = req.get('Sec-Fetch-Mode');
    if (mode === 'cors') {
        return next();
    }
    const dest = req.get('Sec-Fetch-Dest');
    const isSafeNavigation = mode === 'navigate'
        && (req.method === 'GET' || req.method === 'HEAD')
        && dest !== 'object' && dest !== 'embed';
    if (isSafeNavigation) {
        return next();
    }
    return res.status(403).json({ error: 'Cross-site request blocked' });
}

function buildCorsOptions(corsOrigins) {
    const options = {
        maxAge: PREFLIGHT_MAX_AGE_SECONDS,
        // Lets the web app read the back-off delay of rate-limited responses.
        exposedHeaders: ['Retry-After'],
    };
    if (corsOrigins === '*') {
        return { ...options, origin: '*' };
    }
    return {
        ...options,
        // Parse the Origin header instead of comparing raw strings, and never accept the
        // opaque "null" origin sent by sandboxed frames and data: URLs.
        origin(requestOrigin, callback) {
            let allowed = false;
            if (requestOrigin) {
                try {
                    const { origin } = new URL(requestOrigin);
                    allowed = origin !== 'null' && corsOrigins.has(origin);
                } catch {
                    allowed = false;
                }
            }
            callback(null, allowed);
        },
    };
}

function sendJsonError(res, status, message) {
    res.status(status).json({ error: message });
}

function errorHandler(err, req, res, next) {
    if (res.headersSent) {
        return next(err);
    }
    if (err instanceof HttpError) {
        return sendJsonError(res, err.status, err.message);
    }
    // Errors raised by the JSON body parser (malformed JSON, body too large, bad charset...).
    if (err.type && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
        let message = 'Invalid request body';
        if (err.type === 'entity.parse.failed') {
            message = 'Malformed JSON body';
        } else if (err.type === 'entity.too.large') {
            message = 'Request body is too large';
        }
        return sendJsonError(res, err.status, message);
    }
    // Request URLs are never logged: they contain the user id, which acts as a secret.
    console.error(`${req.method} ${req.route?.path ?? '(no route)'} failed:`, err);
    return sendJsonError(res, 500, 'Internal server error');
}

function createApp({ store, config }) {
    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', config.trustProxy);

    // Security headers for a JSON API that is never rendered as a page or framed.
    app.use(helmet({
        contentSecurityPolicy: {
            useDefaults: false,
            directives: {
                defaultSrc: ["'none'"],
                frameAncestors: ["'none'"],
            },
        },
        // Only blocks no-cors cross-origin reads; CORS requests from the web app are not affected.
        crossOriginResourcePolicy: { policy: 'same-origin' },
        frameguard: { action: 'deny' },
    }));
    app.use(resourceIsolationPolicy);
    if (config.corsOrigins !== '*') {
        // The cors package only adds "Vary: Origin" when the origin is allowed. Responses
        // depend on the Origin header either way, so caches must always key on it.
        app.use((req, res, next) => {
            res.vary('Origin');
            next();
        });
    }
    app.use(cors(buildCorsOptions(config.corsOrigins)));

    // Health check for the hosting platform; not rate limited.
    app.get('/health', async (req, res) => {
        try {
            await store.ping();
        } catch (err) {
            console.error('Health check failed:', err);
            return sendJsonError(res, 503, 'Database unavailable');
        }
        return res.json({ status: 'ok' });
    });

    if (config.rateLimit.max > 0) {
        app.use(rateLimit({
            windowMs: config.rateLimit.windowMs,
            limit: config.rateLimit.max,
            standardHeaders: 'draft-8',
            legacyHeaders: false,
            message: { error: 'Too many requests, please try again later' },
        }));
    }

    app.use(express.json({ limit: config.bodyLimit }));

    // Success bodies are unchanged: the tree object, or the id as a bare number
    // (clients read it with response.text() or response.json()).
    app.get('/files/get/:userId', async (req, res) => {
        const userId = parseUserId(req.params.userId);
        res.json(await store.getFileTree(userId));
    });

    app.post('/files/create/:userId', async (req, res) => {
        const userId = parseUserId(req.params.userId);
        const file = parseCreateBody(req.body);
        res.json(await store.createFile(userId, file));
    });

    app.post('/files/update/:userId/:id', async (req, res) => {
        const userId = parseUserId(req.params.userId);
        const id = parseFileId(req.params.id);
        const changes = parseUpdateBody(req.body);
        await store.updateFile(userId, id, changes);
        res.json(id);
    });

    app.delete('/files/delete/:userId/:id', async (req, res) => {
        const userId = parseUserId(req.params.userId);
        const id = parseFileId(req.params.id);
        await store.deleteFile(userId, id);
        res.json(id);
    });

    app.use((req, res) => sendJsonError(res, 404, 'Not found'));
    app.use(errorHandler);

    return app;
}

module.exports = {
    createApp,
};
