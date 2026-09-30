'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { io } = require('socket.io-client');
const { EVENTS, PROTOCOL_VERSION } = require('../shared/protocol');
const { UUID_RE } = require('../shared/config');

// SLAVE_ID, else the id stored in SLAVE_ID_FILE, else a new UUID persisted there.
// An unwritable path falls back to an ephemeral id and says so.
function resolveSlaveId(config, logger) {
    if (config.SLAVE_ID) return config.SLAVE_ID;
    const file = path.resolve(config.SLAVE_ID_FILE);
    try {
        const stored = fs.readFileSync(file, 'utf8').trim();
        if (UUID_RE.test(stored)) return stored.toLowerCase();
        logger.warn('slave id file does not contain a UUID, generating a new one', { file });
    } catch (e) {
        if (e.code !== 'ENOENT') logger.warn('cannot read slave id file, generating a new one', { file, error: e.code });
    }
    const id = crypto.randomUUID();
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, id + '\n', { mode: 0o600 });
    } catch (e) {
        logger.warn('cannot write slave id file ' + file + '; using an ephemeral id, the slave identity will change on restart', {
            file,
            error: e.code || e.message
        });
    }
    return id;
}

// The outbound socket.io connection to the master: hello handshake, heartbeat, reconnects.
function createTunnelClient({ config, logger, discovery, slaveId, getActiveStreams }) {
    const options = {
        transports: ['websocket'],
        timeout: 5000,
        reconnection: true,
        reconnectionAttempts: Infinity,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 5000,
        randomizationFactor: 0.5
    };
    if (config.PROXY_SERVER.startsWith('wss:') && config.TUNNEL_TLS_CA_FILE) {
        options.ca = [fs.readFileSync(config.TUNNEL_TLS_CA_FILE)];
    }

    const state = { connected: false, accepted: false };
    let heartbeat = null;
    let retryTimer = null;
    let stopped = false;

    const ws = io(config.PROXY_SERVER, options);

    function stopHeartbeat() {
        if (heartbeat) clearInterval(heartbeat);
        heartbeat = null;
    }

    function sendHello() {
        ws.emit(EVENTS.SLAVE_HELLO, {
            protocolVersion: PROTOCOL_VERSION,
            slaveId,
            slaveName: config.SLAVE_NAME,
            secret: config.TUNNEL_SECRET,
            ips: discovery.current()
        });
    }

    ws.on('connect', () => {
        state.connected = true;
        state.accepted = false;
        logger.info('connected', { master: config.PROXY_SERVER });
        sendHello();
    });

    ws.on(EVENTS.SLAVE_HELLO_ACK, (ack) => {
        if (!ack || ack.accepted !== true) {
            logger.error('master rejected the hello', { reason: ack && ack.reason });
            return;
        }
        state.accepted = true;
        logger.info('registered with master', { slaveName: config.SLAVE_NAME, slaveId, addresses: discovery.current().length });
        stopHeartbeat();
        heartbeat = setInterval(() => {
            if (ws.connected && state.accepted) {
                ws.emit(EVENTS.SLAVE_HEARTBEAT, { time: Date.now(), activeStreams: getActiveStreams() });
            }
        }, ack.heartbeatIntervalMs);
        heartbeat.unref();
        ws.emit(EVENTS.SLAVE_IPS_UPDATED, { slaveId, ips: discovery.current() });
    });

    ws.on(EVENTS.SLAVE_HEARTBEAT_ACK, (data) => {
        logger.debug('heartbeat acknowledged', { latencyMs: Date.now() - data.time });
    });

    ws.on('disconnect', (reason) => {
        state.connected = false;
        state.accepted = false;
        stopHeartbeat();
        logger.warn('disconnected from master', { reason });
        if (reason === 'io server disconnect' && !stopped) {
            // The master closed the socket on purpose; socket.io will not reconnect by itself.
            retryTimer = setTimeout(() => ws.connect(), 1000);
            retryTimer.unref();
        }
    });

    ws.on('connect_error', (error) => {
        logger.warn('cannot reach master', { master: config.PROXY_SERVER, error: error.message });
    });

    ws.on('error', (error) => {
        logger.warn('tunnel error', { error: error && error.message });
    });

    discovery.onChange((ips) => {
        if (ws.connected && state.accepted) ws.emit(EVENTS.SLAVE_IPS_UPDATED, { slaveId, ips });
    });

    function stop() {
        stopped = true;
        stopHeartbeat();
        if (retryTimer) clearTimeout(retryTimer);
        ws.disconnect();
    }

    return { ws, state, slaveId, stop };
}

module.exports = { createTunnelClient, resolveSlaveId };
