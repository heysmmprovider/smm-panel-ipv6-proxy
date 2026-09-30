'use strict';

require('dotenv').config();

const { load } = require('../src/shared/config');
const { createLogger } = require('../src/shared/logger');
const { createMaster } = require('../src/master');

const config = load('master');
const logger = createLogger('master', { level: config.LOG_LEVEL, json: config.LOG_JSON });

process.on('uncaughtException', (err) => {
    logger.error('uncaught exception', { stack: err.stack });
    process.exit(1);
});
process.on('unhandledRejection', (reason) => {
    logger.error('unhandled rejection', { stack: reason && reason.stack ? reason.stack : String(reason) });
    process.exit(1);
});

const master = createMaster(config, { logger });

let stopping = false;
function stop(signal) {
    if (stopping) return;
    stopping = true;
    logger.info('signal received', { signal });
    master.shutdown().then(() => process.exit(0));
}
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));

master.start().catch((err) => {
    logger.error('failed to start', { error: err.message });
    process.exit(1);
});
