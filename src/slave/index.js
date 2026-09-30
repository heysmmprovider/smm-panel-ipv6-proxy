'use strict';

const { createLogger } = require('../shared/logger');
const { CONSTANTS } = require('../shared/config');
const { createDiscovery } = require('./addressDiscovery');
const { createTunnelClient, resolveSlaveId } = require('./tunnelClient');
const { createEgress } = require('./egress');
const { startHealthServer } = require('./healthServer');

// Constructs and wires the slave components. start() opens the health listener, shutdown() drains.
function createSlave(config, options) {
    const opts = options || {};
    const logger = opts.logger || createLogger('slave', { level: config.LOG_LEVEL, json: config.LOG_JSON });
    const startedAt = Date.now();

    const slaveId = resolveSlaveId(config, logger);
    logger.info('slave identity', { slaveId, slaveName: config.SLAVE_NAME });

    const discovery = createDiscovery(config, logger);
    discovery.start();

    let egress = null;
    const tunnel = createTunnelClient({
        config, logger, discovery, slaveId,
        getActiveStreams: () => (egress ? egress.count() : 0)
    });
    egress = createEgress({ config, logger, ws: tunnel.ws, discovery });

    let health = null;

    function getState() {
        return {
            uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
            slaveId,
            slaveName: config.SLAVE_NAME,
            masterConnected: tunnel.state.connected && tunnel.state.accepted,
            addresses: discovery.current().length,
            streams: egress.count()
        };
    }

    async function start() {
        health = await startHealthServer('slave', getState, { host: config.HEALTH_HOST, port: config.HEALTH_PORT, logger });
        logger.info('health listening', { host: config.HEALTH_HOST, port: health.address.port });
        return { healthPort: health.address.port };
    }

    // Refuse new streams, give in-flight streams DRAIN_TIMEOUT_MS, destroy the rest, disconnect.
    async function shutdown() {
        logger.info('shutting down', { streams: egress.count() });
        await egress.drain(CONSTANTS.DRAIN_TIMEOUT_MS);
        if (egress.count() > 0) {
            logger.warn('destroying streams still open after drain', { streams: egress.count() });
            egress.closeAll();
        }
        tunnel.stop();
        discovery.stop();
        if (health) await health.close();
    }

    return { config, logger, slaveId, discovery, tunnel, egress, getState, start, shutdown };
}

module.exports = { createSlave };
