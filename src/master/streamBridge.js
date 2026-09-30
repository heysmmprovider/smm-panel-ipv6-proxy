'use strict';

const crypto = require('crypto');
const { EVENTS } = require('../shared/protocol');
const { CODES } = require('../shared/errors');
const { CONSTANTS } = require('../shared/config');
const { writeErrorResponse } = require('./proxyServer');

// Owns every client stream on the master: the correlationId maps, relay to and from the
// slave tunnel, backpressure (fixes B9), teardown (fixes B8) and slave ownership (fixes B15).
function createStreamBridge({ config, logger, registry }) {
    const streams = new Map();   // correlationId -> stream
    const owners = new Map();    // correlationId -> slaveId
    const conns = new Map();     // slaveId -> { bytes, paused, streams:Set }
    const idleMs = config.STREAM_IDLE_TIMEOUT_SECONDS * 1000;

    function connFor(slaveId) {
        let conn = conns.get(slaveId);
        if (!conn) {
            conn = { bytes: 0, paused: false, streams: new Set() };
            conns.set(slaveId, conn);
        }
        return conn;
    }

    // ---- idle timer: reset on every byte in either direction ----

    function armIdleTimer(stream) {
        if (stream.closed) return;
        if (stream.idleTimer) {
            stream.idleTimer.refresh();
            return;
        }
        stream.idleTimer = setTimeout(() => {
            terminate(stream, {
                code: CODES.UPSTREAM_TIMEOUT,
                message: 'no traffic for ' + config.STREAM_IDLE_TIMEOUT_SECONDS + ' seconds',
                abort: true
            });
        }, idleMs);
        stream.idleTimer.unref();
    }

    function clearIdleTimer(stream) {
        if (stream.idleTimer) {
            clearTimeout(stream.idleTimer);
            stream.idleTimer = null;
        }
    }

    // ---- backpressure ----

    function applyFlow(stream) {
        if (stream.closed) return;
        const conn = conns.get(stream.slaveId);
        const wantPaused = stream.streamPaused || (!!conn && conn.paused);
        if (wantPaused && !stream.socketPaused) {
            stream.socketPaused = true;
            stream.tcpSocket.pause();
        } else if (!wantPaused && stream.socketPaused) {
            stream.socketPaused = false;
            stream.tcpSocket.resume();
        }
    }

    function applyFlowAll(conn) {
        for (const stream of conn.streams) applyFlow(stream);
    }

    function addBuffered(stream, n) {
        const conn = connFor(stream.slaveId);
        stream.bufferedBytes += n;
        conn.bytes += n;
        if (stream.bufferedBytes >= CONSTANTS.STREAM_ABORT_BYTES) {
            terminate(stream, {
                code: CODES.STREAM_BUFFER_OVERFLOW,
                message: 'more than ' + CONSTANTS.STREAM_ABORT_BYTES + ' bytes waiting for the slave',
                abort: true
            });
            return;
        }
        if (stream.bufferedBytes >= CONSTANTS.STREAM_PAUSE_BYTES) stream.streamPaused = true;
        if (conn.bytes >= CONSTANTS.CONN_PAUSE_BYTES) conn.paused = true;
        if (conn.paused) applyFlowAll(conn);
        else applyFlow(stream);
    }

    function releaseBuffered(stream, n) {
        if (stream.closed) return;
        const conn = connFor(stream.slaveId);
        stream.bufferedBytes = Math.max(0, stream.bufferedBytes - n);
        conn.bytes = Math.max(0, conn.bytes - n);
        if (stream.streamPaused && stream.bufferedBytes <= CONSTANTS.STREAM_RESUME_BYTES) stream.streamPaused = false;
        if (conn.paused && conn.bytes <= CONSTANTS.CONN_RESUME_BYTES) {
            conn.paused = false;
            applyFlowAll(conn);
        } else {
            applyFlow(stream);
        }
    }

    // ---- lifecycle ----

    // Registers a freshly accepted client socket as a stream (head phase).
    function open(tcpSocket) {
        const stream = {
            correlationId: crypto.randomUUID(),
            tcpSocket,
            slaveId: null,
            kind: null,
            dispatched: false,
            responded: false,
            closed: false,
            clientEnded: false,
            serverEnded: false,
            bufferedBytes: 0,
            streamPaused: false,
            socketPaused: false,
            idleTimer: null
        };
        streams.set(stream.correlationId, stream);
        tcpSocket.setNoDelay(true);

        tcpSocket.on('error', (err) => {
            logger.debug('client socket error', { correlationId: stream.correlationId, error: err.code || err.message });
            terminate(stream, { code: CODES.UPSTREAM_RESET, message: 'client connection error', abort: true, respond: false });
        });
        tcpSocket.on('close', () => {
            terminate(stream, { code: CODES.UPSTREAM_RESET, message: 'client closed the connection', abort: true, respond: false });
        });
        tcpSocket.on('end', () => {
            stream.clientEnded = true;
            if (!stream.dispatched) {
                terminate(stream, { respond: false });
                return;
            }
            emitToSlave(stream, EVENTS.CLIENT_END, { correlationId: stream.correlationId });
            if (stream.serverEnded) terminate(stream, { respond: false });
        });
        return stream;
    }

    function emitToSlave(stream, event, payload, ack) {
        const slave = registry.get(stream.slaveId);
        if (!slave) return false;
        if (ack) slave.socket.emit(event, payload, ack);
        else slave.socket.emit(event, payload);
        return true;
    }

    // Sends the tunnel request for a stream and starts relaying client bytes.
    function dispatch(stream, slave, event, payload, kind) {
        stream.slaveId = slave.slaveId;
        stream.kind = kind;
        stream.dispatched = true;
        owners.set(stream.correlationId, slave.slaveId);
        connFor(slave.slaveId).streams.add(stream);
        armIdleTimer(stream);
        slave.socket.emit(event, payload);
        stream.tcpSocket.on('data', (chunk) => relayClientData(stream, chunk));
    }

    function relayClientData(stream, chunk) {
        if (stream.closed || !chunk || chunk.length === 0) return;
        armIdleTimer(stream);
        const length = chunk.length;
        const sent = emitToSlave(stream, EVENTS.CLIENT_DATA, { correlationId: stream.correlationId, data: chunk }, () => {
            releaseBuffered(stream, length);
        });
        if (!sent) {
            terminate(stream, { code: CODES.TUNNEL_DISCONNECTED });
            return;
        }
        addBuffered(stream, length);
    }

    // Idempotent teardown. Options: code/message (error to report), respond (write the HTTP
    // error response if the client has not been answered yet), abort (tell the slave).
    function terminate(stream, opts) {
        if (stream.closed) return;
        const options = opts || {};
        stream.closed = true;
        clearIdleTimer(stream);
        streams.delete(stream.correlationId);
        owners.delete(stream.correlationId);

        const conn = stream.slaveId ? conns.get(stream.slaveId) : null;
        if (conn) {
            conn.streams.delete(stream);
            conn.bytes = Math.max(0, conn.bytes - stream.bufferedBytes);
            if (conn.paused && conn.bytes <= CONSTANTS.CONN_RESUME_BYTES) {
                conn.paused = false;
                applyFlowAll(conn);
            }
        }
        stream.bufferedBytes = 0;

        if (options.abort && stream.dispatched) {
            const slave = registry.get(stream.slaveId);
            if (slave) {
                slave.socket.emit(EVENTS.ABORT, {
                    correlationId: stream.correlationId,
                    code: options.code || CODES.UPSTREAM_RESET,
                    message: options.message || ''
                });
            }
        }

        const socket = stream.tcpSocket;
        if (options.code && options.respond !== false && !stream.responded) {
            stream.responded = true;
            writeErrorResponse(socket, options.code, options.message);
        } else if (!options.code && !socket.destroyed && socket.writableLength > 0) {
            // Normal completion with bytes still queued for a slow client: flush them, then destroy.
            if (socket.writableEnded) socket.once('finish', () => socket.destroy());
            else socket.end(() => socket.destroy());
        } else {
            socket.destroy();
        }
    }

    // ---- slave events ----

    // The stream a slave event refers to, or null. A slave touching a stream it does not own is evicted (B15).
    function owned(socket, payload) {
        if (!payload || typeof payload.correlationId !== 'string') return null;
        const owner = owners.get(payload.correlationId);
        if (owner === undefined) return null;
        if (owner !== socket.data.slaveId) {
            logger.warn('slave used a stream it does not own, evicting', {
                slaveId: socket.data.slaveId,
                ownerSlaveId: owner,
                correlationId: payload.correlationId
            });
            registry.remove(socket.data.slaveId, 'rogue');
            return null;
        }
        return streams.get(payload.correlationId) || null;
    }

    function attachSlave(socket) {
        socket.on(EVENTS.CONNECTED, (payload) => {
            const stream = owned(socket, payload);
            if (!stream || stream.closed || stream.kind !== 'connect' || stream.responded) return;
            stream.responded = true;
            armIdleTimer(stream);
            stream.tcpSocket.write('HTTP/1.1 200 Connection established\r\n\r\n');
        });

        socket.on(EVENTS.SERVER_DATA, (payload, ack) => {
            const reply = typeof ack === 'function' ? ack : () => {};
            const stream = owned(socket, payload);
            if (!stream || stream.closed || !Buffer.isBuffer(payload.data)) {
                reply({ ok: false });
                return;
            }
            stream.responded = true;
            armIdleTimer(stream);
            stream.tcpSocket.write(payload.data, () => reply({ ok: true }));
            if (stream.tcpSocket.writableLength >= CONSTANTS.STREAM_ABORT_BYTES) {
                terminate(stream, {
                    code: CODES.STREAM_BUFFER_OVERFLOW,
                    message: 'more than ' + CONSTANTS.STREAM_ABORT_BYTES + ' bytes waiting for the client',
                    abort: true
                });
            }
        });

        socket.on(EVENTS.SERVER_END, (payload) => {
            const stream = owned(socket, payload);
            if (!stream || stream.closed) return;
            stream.serverEnded = true;
            stream.responded = true;
            stream.tcpSocket.end();
            if (stream.clientEnded) terminate(stream, { respond: false });
        });

        socket.on(EVENTS.CONNECTION_ERROR, (payload) => {
            const stream = owned(socket, payload);
            if (!stream || stream.closed) return;
            logger.debug('slave reported stream error', {
                correlationId: stream.correlationId,
                code: payload.code,
                message: payload.message
            });
            terminate(stream, { code: String(payload.code || CODES.UPSTREAM_CONNECT_FAILED), message: String(payload.message || '') });
        });
    }

    // Fails every stream that was riding a slave tunnel (slave evicted or disconnected).
    function failSlave(slaveId, code, message) {
        const conn = conns.get(slaveId);
        if (conn) {
            for (const stream of Array.from(conn.streams)) terminate(stream, { code, message });
        }
        conns.delete(slaveId);
    }

    function count() {
        return streams.size;
    }

    function destroyAll(code, message) {
        for (const stream of Array.from(streams.values())) terminate(stream, { code, message, abort: true });
    }

    // Resolves once no stream is left, or after timeoutMs.
    function drain(timeoutMs) {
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
        open, dispatch, relayClientData, terminate, attachSlave, failSlave, count, destroyAll, drain,
        armIdleTimer, clearIdleTimer, streams
    };
}

module.exports = { createStreamBridge };
