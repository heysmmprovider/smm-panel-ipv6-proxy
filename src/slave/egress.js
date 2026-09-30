'use strict';

const net = require('net');
const { EVENTS } = require('../shared/protocol');
const { CODES } = require('../shared/errors');
const { CONSTANTS } = require('../shared/config');

const DNS_ERRORS = ['ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME'];
const RESET_ERRORS = ['ECONNRESET', 'EPIPE'];

// Maps a socket error to { code, message }; messages name the address and the errno.
function mapError(err, ctx) {
    const errno = (err && (err.code || err.message)) || 'UNKNOWN';
    const { ipv6Address, host, port, slaveName } = ctx;
    if (errno === 'EADDRNOTAVAIL') {
        return { code: CODES.ADDRESS_NOT_LOCAL, message: ipv6Address + ' not assigned to any interface on ' + slaveName + ' (EADDRNOTAVAIL)' };
    }
    if (DNS_ERRORS.includes(errno)) {
        return { code: CODES.UPSTREAM_DNS_FAILED, message: ipv6Address + ' could not resolve ' + host + ' (' + errno + ')' };
    }
    if (RESET_ERRORS.includes(errno)) {
        return { code: CODES.UPSTREAM_RESET, message: 'connection from ' + ipv6Address + ' to ' + host + ':' + port + ' was reset (' + errno + ')' };
    }
    return { code: CODES.UPSTREAM_CONNECT_FAILED, message: ipv6Address + ' could not connect to ' + host + ':' + port + ' (' + errno + ')' };
}

// Opens the upstream sockets from a chosen local IPv6 address and relays their bytes over the tunnel.
function createEgress({ config, logger, ws, discovery }) {
    const streams = new Map();
    const conn = { bytes: 0, paused: false };
    const idleMs = config.STREAM_IDLE_TIMEOUT_SECONDS * 1000;
    let opened = 0;
    let draining = false;

    function reportError(correlationId, code, message) {
        if (ws.connected) ws.emit(EVENTS.CONNECTION_ERROR, { correlationId, code, message });
    }

    // ---- idle timer ----

    function armIdle(stream) {
        if (stream.closed) return;
        if (stream.idleTimer) {
            stream.idleTimer.refresh();
            return;
        }
        stream.idleTimer = setTimeout(() => {
            closeStream(stream, CODES.UPSTREAM_TIMEOUT, 'no traffic for ' + config.STREAM_IDLE_TIMEOUT_SECONDS + ' seconds');
        }, idleMs);
        stream.idleTimer.unref();
    }

    // ---- backpressure (upstream -> master) ----

    function applyFlow(stream) {
        if (stream.closed) return;
        const wantPaused = stream.streamPaused || conn.paused;
        if (wantPaused && !stream.socketPaused) {
            stream.socketPaused = true;
            stream.socket.pause();
        } else if (!wantPaused && stream.socketPaused) {
            stream.socketPaused = false;
            stream.socket.resume();
        }
    }

    function applyFlowAll() {
        for (const stream of streams.values()) applyFlow(stream);
    }

    function addBuffered(stream, n) {
        stream.bufferedBytes += n;
        conn.bytes += n;
        if (stream.bufferedBytes >= CONSTANTS.STREAM_ABORT_BYTES) {
            closeStream(stream, CODES.STREAM_BUFFER_OVERFLOW, 'more than ' + CONSTANTS.STREAM_ABORT_BYTES + ' bytes waiting for the master');
            return;
        }
        if (stream.bufferedBytes >= CONSTANTS.STREAM_PAUSE_BYTES) stream.streamPaused = true;
        if (conn.bytes >= CONSTANTS.CONN_PAUSE_BYTES) conn.paused = true;
        if (conn.paused) applyFlowAll();
        else applyFlow(stream);
    }

    function releaseBuffered(stream, n) {
        if (stream.closed) return;
        stream.bufferedBytes = Math.max(0, stream.bufferedBytes - n);
        conn.bytes = Math.max(0, conn.bytes - n);
        if (stream.streamPaused && stream.bufferedBytes <= CONSTANTS.STREAM_RESUME_BYTES) stream.streamPaused = false;
        if (conn.paused && conn.bytes <= CONSTANTS.CONN_RESUME_BYTES) {
            conn.paused = false;
            applyFlowAll();
        } else {
            applyFlow(stream);
        }
    }

    // ---- teardown: idempotent, synchronous, always destroys the socket ----

    // code/message set => the master is told (proxy:connection-error); otherwise the master already knows.
    function closeStream(stream, code, message) {
        if (stream.closed) return;
        stream.closed = true;
        if (stream.idleTimer) clearTimeout(stream.idleTimer);
        stream.idleTimer = null;
        streams.delete(stream.correlationId);
        conn.bytes = Math.max(0, conn.bytes - stream.bufferedBytes);
        stream.bufferedBytes = 0;
        if (conn.paused && conn.bytes <= CONSTANTS.CONN_RESUME_BYTES) {
            conn.paused = false;
            applyFlowAll();
        }
        stream.socket.destroy();
        if (code) reportError(stream.correlationId, code, message || '');
    }

    function closeAll() {
        for (const stream of Array.from(streams.values())) closeStream(stream);
    }

    // ---- opening a stream ----

    function valid(payload, isRequest) {
        return payload && typeof payload === 'object' &&
            typeof payload.correlationId === 'string' &&
            typeof payload.host === 'string' && payload.host !== '' &&
            Number.isInteger(payload.port) && payload.port >= 1 && payload.port <= 65535 &&
            typeof payload.ipv6Address === 'string' &&
            (!isRequest || Buffer.isBuffer(payload.head));
    }

    function open(payload, isRequest) {
        if (!valid(payload, isRequest)) {
            if (payload && typeof payload.correlationId === 'string') {
                reportError(payload.correlationId, CODES.UPSTREAM_CONNECT_FAILED, 'malformed tunnel request');
            }
            return;
        }
        const { correlationId, host, port, ipv6Address } = payload;
        const ctx = { ipv6Address, host, port, slaveName: config.SLAVE_NAME };

        if (draining || streams.size >= config.MAX_CONCURRENT_STREAMS) {
            reportError(correlationId, CODES.CAPACITY_EXCEEDED, draining ? 'slave is shutting down' : 'slave is at capacity');
            return;
        }
        if (!discovery.current().some((item) => item.address === ipv6Address)) {
            const mapped = mapError({ code: 'EADDRNOTAVAIL' }, ctx);
            reportError(correlationId, mapped.code, mapped.message);
            return;
        }

        let socket;
        try {
            socket = net.connect({ port, host, family: 6, localAddress: ipv6Address, allowHalfOpen: true });
        } catch (e) {
            const mapped = mapError(e, ctx);
            reportError(correlationId, mapped.code, mapped.message);
            return;
        }
        socket.setNoDelay(true);

        const stream = {
            correlationId, socket, closed: false, clientEnded: false, serverEnded: false,
            bufferedBytes: 0, streamPaused: false, socketPaused: false, idleTimer: null
        };
        streams.set(correlationId, stream);
        opened++;
        armIdle(stream);

        // The head goes out immediately; Node queues pre-connect writes, so it precedes any later client data.
        if (isRequest) socket.write(payload.head);

        socket.on('connect', () => {
            armIdle(stream);
            if (!isRequest && ws.connected) ws.emit(EVENTS.CONNECTED, { correlationId });
        });

        socket.on('data', (chunk) => {
            if (stream.closed) return;
            armIdle(stream);
            if (!ws.connected) {
                closeStream(stream);
                return;
            }
            const length = chunk.length;
            ws.emit(EVENTS.SERVER_DATA, { correlationId, data: chunk }, () => releaseBuffered(stream, length));
            addBuffered(stream, length);
        });

        socket.on('end', () => {
            if (stream.closed) return;
            stream.serverEnded = true;
            if (ws.connected) ws.emit(EVENTS.SERVER_END, { correlationId });
            if (stream.clientEnded) closeStream(stream);
        });

        socket.on('error', (err) => {
            if (stream.closed) return;
            const mapped = mapError(err, ctx);
            logger.debug('upstream error', { correlationId, code: mapped.code, error: err.code || err.message });
            closeStream(stream, mapped.code, mapped.message);
        });

        socket.on('close', () => {
            if (stream.closed) return;
            if (!stream.serverEnded && ws.connected) ws.emit(EVENTS.SERVER_END, { correlationId });
            closeStream(stream);
        });
    }

    ws.on(EVENTS.CREATE_CONNECTION, (payload) => open(payload, false));
    ws.on(EVENTS.REQUEST, (payload) => open(payload, true));

    ws.on(EVENTS.CLIENT_DATA, (payload, ack) => {
        const reply = typeof ack === 'function' ? ack : () => {};
        const stream = payload && streams.get(payload.correlationId);
        if (!stream || stream.closed || !Buffer.isBuffer(payload.data)) {
            reply({ ok: false });
            return;
        }
        armIdle(stream);
        stream.socket.write(payload.data, () => reply({ ok: true }));
        if (stream.socket.writableLength >= CONSTANTS.STREAM_ABORT_BYTES) {
            closeStream(stream, CODES.STREAM_BUFFER_OVERFLOW, 'more than ' + CONSTANTS.STREAM_ABORT_BYTES + ' bytes waiting for the upstream');
        }
    });

    ws.on(EVENTS.CLIENT_END, (payload) => {
        const stream = payload && streams.get(payload.correlationId);
        if (!stream || stream.closed) return;
        stream.clientEnded = true;
        stream.socket.end();
        if (stream.serverEnded) closeStream(stream);
    });

    ws.on(EVENTS.ABORT, (payload) => {
        const stream = payload && streams.get(payload.correlationId);
        if (!stream) return;
        logger.debug('stream aborted by master', { correlationId: stream.correlationId, code: payload.code, message: payload.message });
        closeStream(stream);
    });

    // Streams cannot outlive the tunnel: the master already failed them.
    ws.on('disconnect', () => closeAll());

    function drain(timeoutMs) {
        draining = true;
        return new Promise((resolve) => {
            if (streams.size === 0) {
                resolve();
                return;
            }
            const started = Date.now();
            const poll = setInterval(() => {
                if (streams.size === 0 || Date.now() - started >= timeoutMs) {
                    clearInterval(poll);
                    resolve();
                }
            }, 50);
        });
    }

    return {
        count: () => streams.size,
        stats: () => ({ opened, active: streams.size }),
        drain,
        closeAll
    };
}

module.exports = { createEgress, mapError };
