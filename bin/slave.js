'use strict';

require('dotenv').config();

const { load } = require('../src/shared/config');
const { createLogger } = require('../src/shared/logger');
const { createSlave } = require('../src/slave');

const config = load('slave');
const logger = createLogger('slave', { level: config.LOG_LEVEL, json: config.LOG_JSON });

process.on('uncaughtException', (err) => {
    logger.error('uncaught exception', { stack: err.stack });
    process.exit(1);
});
process.on('unhandledRejection', (reason) => {
    logger.error('unhandled rejection', { stack: reason && reason.stack ? reason.stack : String(reason) });
    process.exit(1);
});

const slave = createSlave(config, { logger });

let stopping = false;
function stop(signal) {
    if (stopping) return;
    stopping = true;
    logger.info('signal received', { signal });
    slave.shutdown().then(() => process.exit(0));
}
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));

slave.start().catch((err) => {
    logger.error('failed to start', { error: err.message });
    process.exit(1);
});
