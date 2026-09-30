'use strict';

const { createLogger } = require('../shared/logger');
const { CONSTANTS } = require('../shared/config');
const { PROTOCOL_VERSION } = require('../shared/protocol');
const { CODES } = require('../shared/errors');
const { createRegistry } = require('./slaveRegistry');
const { createSessions } = require('./sessions');
const { createIpPool } = require('./ipPool');
const { createAuth } = require('./auth');
const { createStreamBridge } = require('./streamBridge');
const { createProxyServer } = require('./proxyServer');
const { createTunnelServer } = require('./tunnelServer');
const { startHealthServer } = require('./healthServer');

// Constructs and wires the master components. start() opens the three listeners, shutdown() drains.
function createMaster(config, options) {
    const opts = options || {};
    const logger = opts.logger || createLogger('master', { level: config.LOG_LEVEL, json: config.LOG_JSON });
    const startedAt = Date.now();

    const registry = createRegistry({ livenessSeconds: config.SLAVE_LIVENESS_SECONDS, logger });
    const sessions = createSessions({ ttlSeconds: config.SESSION_TTL_SECONDS, logger });
    const ipPool = createIpPool({ registry, sessions, sessionTtlSeconds: config.SESSION_TTL_SECONDS, logger });
    const auth = createAuth({ config, logger });
    const streamBridge = createStreamBridge({ config, logger, registry });
    const proxyServer = createProxyServer({ config, logger, auth, ipPool, registry, streamBridge });
    const tunnelServer = createTunnelServer({ config, logger, registry, sessions, streamBridge, auth });

    let health = null;
    let shuttingDown = false;

    function getState() {
        const stats = registry.stats();
        return {
            uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
            slavesAlive: stats.alive,
            slavesTotal: stats.total,
            addresses: stats.addresses,
            streams: streamBridge.count(),
            sessions: sessions.size(),
            openProxy: config.ALLOW_INSECURE_OPEN_PROXY === true
        };
    }

    async function start() {
        const tunnel = await tunnelServer.listen();
        logger.info('tunnel listening', { host: config.WS_HOST, port: tunnel.port, tls: !!config.TUNNEL_TLS_CERT_FILE });
        const proxy = await proxyServer.listen();
        logger.info('proxy listening', { host: config.PROXY_HOST, port: proxy.port, tls: !!config.TLS_CERT_FILE });
        health = await startHealthServer('master', getState, { host: config.HEALTH_HOST, port: config.HEALTH_PORT, logger });
        logger.info('health listening', { host: config.HEALTH_HOST, port: health.address.port });
        return { proxyPort: proxy.port, tunnelPort: tunnel.port, healthPort: health.address.port };
    }

    // Stop accepting, give in-flight streams DRAIN_TIMEOUT_MS, destroy the rest, close everything.
    async function shutdown() {
        if (shuttingDown) return;
        shuttingDown = true;
        logger.info('shutting down', { streams: streamBridge.count() });
        await Promise.all([proxyServer.close(), tunnelServer.stopAccepting()]);
        await streamBridge.drain(CONSTANTS.DRAIN_TIMEOUT_MS);
        if (streamBridge.count() > 0) {
            logger.warn('destroying streams still open after drain', { streams: streamBridge.count() });
            streamBridge.destroyAll(CODES.TUNNEL_DISCONNECTED, 'master is shutting down');
        }
        await tunnelServer.close();
        if (health) await health.close();
        registry.stop();
        sessions.stop();
        auth.stop();
    }

    return {
        config, logger, registry, sessions, ipPool, auth, streamBridge, proxyServer, tunnelServer,
        getState, start, shutdown, protocolVersion: PROTOCOL_VERSION
    };
}

module.exports = { createMaster };
