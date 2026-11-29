'use strict';

const http = require('node:http');
const { loadConfig } = require('./disbox-config');
const { FileStore } = require('./disbox-file');
const { createApp } = require('./disbox-app');

// Time allowed for in-flight requests to finish when the platform stops the machine.
const SHUTDOWN_TIMEOUT_MS = 10 * 1000;

async function main() {
    const config = loadConfig();
    const store = await FileStore.open(config.dbUrl);
    const server = http.createServer(createApp({ store, config }));

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, resolve);
    });
    console.log(`Disbox server listening on port ${server.address().port}`);

    let shuttingDown = false;
    const shutdown = (signal) => {
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;
        console.log(`${signal} received, closing the server`);
        setTimeout(() => {
            console.error('Shutdown timed out, exiting');
            process.exit(1);
        }, SHUTDOWN_TIMEOUT_MS).unref();

        server.close(async (serverError) => {
            try {
                await store.close();
            } catch (databaseError) {
                console.error('Could not close the database:', databaseError);
                process.exitCode = 1;
            }
            process.exit(serverError ? 1 : process.exitCode ?? 0);
        });
        server.closeIdleConnections();
    };
    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
    console.error('Failed to start the Disbox server:', err);
    process.exit(1);
});
