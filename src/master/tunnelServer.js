'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');
const { EVENTS, PROTOCOL_VERSION } = require('../shared/protocol');
const { CODES } = require('../shared/errors');
const { CONSTANTS, SLAVE_NAME_RE, UUID_RE } = require('../shared/config');
const { normalizeIps } = require('./slaveRegistry');

// The socket.io server that slaves dial into: handshake state machine, liveness and slave events.
function createTunnelServer({ config, logger, registry, sessions, streamBridge, auth }) {
    let httpServer;
    if (config.TUNNEL_TLS_CERT_FILE && config.TUNNEL_TLS_KEY_FILE) {
        httpServer = https.createServer({
            cert: fs.readFileSync(config.TUNNEL_TLS_CERT_FILE),
            key: fs.readFileSync(config.TUNNEL_TLS_KEY_FILE)
        });
    } else {
        httpServer = http.createServer();
    }
    httpServer.on('error', (e) => logger.error('tunnel listener error', { error: e.message }));

    const io = new Server({
        transports: ['websocket'],
        maxHttpBufferSize: CONSTANTS.MAX_HTTP_MESSAGE_SIZE,
        pingInterval: 25000,
        pingTimeout: 20000,
        allowRequest: (req, cb) => {
            if (auth.isBanned(req.socket.remoteAddress)) {
                cb(null, false);
                return;
            }
            cb(null, true);
        }
    });
    io.attach(httpServer);

    // Everything that must happen when a slave leaves the registry, whatever the reason.
    registry.onEvict((entry, reason) => {
        streamBridge.failSlave(entry.slaveId, CODES.TUNNEL_DISCONNECTED, 'tunnel to slave ' + entry.slaveName + ' lost (' + reason + ')');
        sessions.dropForSlave(entry.slaveId);
        entry.socket.disconnect(true);
    });

    function sourceIp(socket) {
        return socket.request.socket.remoteAddress;
    }

    function ack(socket, accepted, reason) {
        socket.emit(EVENTS.SLAVE_HELLO_ACK, {
            accepted,
            reason,
            protocolVersion: PROTOCOL_VERSION,
            heartbeatIntervalMs: config.HEARTBEAT_INTERVAL_MS,
            sessionTtlSeconds: config.SESSION_TTL_SECONDS
        });
    }

    function rejectHello(socket, reason, level, extra) {
        logger[level]('slave hello rejected', Object.assign({ reason, ip: sourceIp(socket) }, extra || {}));
        socket.data.state = 'rejected';
        ack(socket, false, reason);
        socket.disconnect(true);
    }

    function onHello(socket, payload) {
        if (socket.data.state !== 'await-hello') return;
        clearTimeout(socket.data.helloTimer);

        if (!payload || typeof payload !== 'object') {
            rejectHello(socket, 'hello-invalid: payload', 'warn');
            return;
        }
        if (payload.protocolVersion !== PROTOCOL_VERSION) {
            rejectHello(socket, CODES.PROTOCOL_MISMATCH + ': master=' + PROTOCOL_VERSION + ' slave=' + payload.protocolVersion, 'warn');
            return;
        }
        if (!auth.verifyTunnelSecret(payload.secret)) {
            auth.recordTunnelFailure(sourceIp(socket));
            rejectHello(socket, CODES.AUTH_INVALID, 'warn');
            return;
        }
        if (typeof payload.slaveId !== 'string' || !UUID_RE.test(payload.slaveId)) {
            rejectHello(socket, 'hello-invalid: slaveId', 'warn');
            return;
        }
        if (typeof payload.slaveName !== 'string' || payload.slaveName.length > 128 || !SLAVE_NAME_RE.test(payload.slaveName)) {
            rejectHello(socket, 'hello-invalid: slaveName', 'warn');
            return;
        }
        const ips = normalizeIps(payload.ips);
        if (!ips.ok) {
            rejectHello(socket, 'hello-invalid: ' + ips.reason, 'warn');
            return;
        }

        const slaveId = payload.slaveId.toLowerCase();
        if (registry.get(slaveId)) {
            logger.warn('slave id registered again, replacing the old connection', { slaveId, slaveName: payload.slaveName });
        }
        const entry = registry.register({ slaveId, slaveName: payload.slaveName, ips: ips.ips, socket, lastSeen: Date.now() });
        socket.data.slaveId = slaveId;
        socket.data.state = 'live';
        ack(socket, true, null);
        logger.info('slave registered', { slaveName: entry.slaveName, slaveId, addresses: entry.addressesSorted.length });

        socket.on(EVENTS.SLAVE_HEARTBEAT, (beat) => {
            registry.touch(slaveId);
            socket.emit(EVENTS.SLAVE_HEARTBEAT_ACK, { time: Date.now() });
            logger.debug('heartbeat', { slaveId, activeStreams: beat && beat.activeStreams });
        });

        socket.on(EVENTS.SLAVE_IPS_UPDATED, (update) => {
            if (!update || update.slaveId !== slaveId) {
                logger.warn('ignoring ips update for another slave', { slaveId });
                return;
            }
            const result = registry.updateIps(slaveId, update.ips);
            if (!result.ok) {
                logger.warn('ignoring invalid ips update', { slaveId, reason: result.reason });
                return;
            }
            logger.info('slave addresses updated', { slaveName: entry.slaveName, slaveId, addresses: result.count });
        });

        streamBridge.attachSlave(socket);
    }

    io.on('connection', (socket) => {
        socket.data.state = 'await-hello';
        socket.data.helloTimer = setTimeout(() => {
            if (socket.data.state === 'await-hello') {
                logger.warn('slave handshake timed out', { ip: sourceIp(socket) });
                socket.disconnect(true);
            }
        }, config.HANDSHAKE_TIMEOUT_MS);
        socket.data.helloTimer.unref();

        socket.onAny((event) => {
            if (socket.data.state === 'await-hello' && event !== EVENTS.SLAVE_HELLO) {
                logger.warn('event before hello, dropping connection', { event, ip: sourceIp(socket) });
                socket.disconnect(true);
            }
        });
        socket.on(EVENTS.SLAVE_HELLO, (payload) => onHello(socket, payload));
        socket.on('error', (e) => logger.warn('tunnel socket error', { error: e.message }));

        socket.on('disconnect', (reason) => {
            clearTimeout(socket.data.helloTimer);
            const slaveId = socket.data.slaveId;
            if (!slaveId) return;
            const current = registry.get(slaveId);
            if (current && current.socket === socket) {
                logger.info('slave disconnected', { slaveName: current.slaveName, slaveId, reason });
                registry.remove(slaveId, 'disconnect');
            }
        });
    });

    function listen() {
        return new Promise((resolve, reject) => {
            httpServer.once('error', reject);
            httpServer.listen(config.WS_PORT, config.WS_HOST, () => {
                httpServer.removeListener('error', reject);
                resolve(httpServer.address());
            });
        });
    }

    // Stop accepting new slave connections at once; existing tunnels stay up for in-flight streams.
    function stopAccepting() {
        if (httpServer.listening) httpServer.close();
        return Promise.resolve();
    }

    function close() {
        return new Promise((resolve) => {
            io.close(() => resolve());
        });
    }

    return { io, httpServer, listen, stopAccepting, close };
}

module.exports = { createTunnelServer };
