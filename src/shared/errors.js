'use strict';

// Single source of truth for error codes, their HTTP status and their default message.
const CODES = Object.freeze({
    AUTH_REQUIRED: 'auth-required',
    AUTH_INVALID: 'auth-invalid',
    SELECTOR_INVALID: 'selector-invalid',
    MODE_INVALID: 'mode-invalid',
    BAD_REQUEST: 'bad-request',
    HEAD_TOO_LARGE: 'head-too-large',
    HANDSHAKE_TIMEOUT: 'handshake-timeout',
    NO_SLAVES_CONNECTED: 'no-slaves-connected',
    SLAVE_NOT_FOUND: 'slave-not-found',
    POOL_EMPTY: 'pool-empty',
    ADDRESS_NOT_IN_POOL: 'address-not-in-pool',
    ADDRESS_SLAVE_DEAD: 'address-slave-dead',
    CAPACITY_EXCEEDED: 'capacity-exceeded',
    INTERNAL_ERROR: 'internal-error',
    TUNNEL_DISCONNECTED: 'tunnel-disconnected',
    STREAM_BUFFER_OVERFLOW: 'stream-buffer-overflow',
    ADDRESS_NOT_LOCAL: 'address-not-local',
    UPSTREAM_CONNECT_FAILED: 'upstream-connect-failed',
    UPSTREAM_DNS_FAILED: 'upstream-dns-failed',
    UPSTREAM_RESET: 'upstream-reset',
    UPSTREAM_TIMEOUT: 'upstream-timeout',
    PROTOCOL_MISMATCH: 'protocol-mismatch'
});

const TABLE = {
    'auth-required':           { status: 407,  message: 'proxy authentication required' },
    'auth-invalid':            { status: 407,  message: 'invalid credentials' },
    'selector-invalid':        { status: 407,  message: 'invalid username selector' },
    'mode-invalid':            { status: 407,  message: 'unknown routing mode' },
    'bad-request':             { status: 400,  message: 'malformed proxy request' },
    'head-too-large':          { status: 431,  message: 'request head too large' },
    'handshake-timeout':       { status: 408,  message: 'request head not received in time' },
    'no-slaves-connected':     { status: 503,  message: 'no slave is connected' },
    'slave-not-found':         { status: 503,  message: 'requested slave is not connected' },
    'pool-empty':              { status: 503,  message: 'slave advertises no IPv6 addresses' },
    'address-not-in-pool':     { status: 503,  message: 'requested address is not advertised by any slave' },
    'address-slave-dead':      { status: 503,  message: 'slave went away before dispatch' },
    'capacity-exceeded':       { status: 503,  message: 'proxy is at capacity' },
    'internal-error':          { status: 500,  message: 'internal error' },
    'tunnel-disconnected':     { status: 502,  message: 'tunnel to slave lost' },
    'stream-buffer-overflow':  { status: 502,  message: 'stream buffer overflow' },
    'address-not-local':       { status: 502,  message: 'address is not assigned on the slave' },
    'upstream-connect-failed': { status: 502,  message: 'upstream connection failed' },
    'upstream-dns-failed':     { status: 502,  message: 'upstream DNS lookup failed' },
    'upstream-reset':          { status: 502,  message: 'upstream connection reset' },
    'upstream-timeout':        { status: 502,  message: 'upstream idle timeout' },
    'protocol-mismatch':       { status: null, message: 'protocol version mismatch' }
};

// HTTP status for a code; null for protocol-mismatch and for unknown codes.
function httpStatus(code) {
    const row = Object.prototype.hasOwnProperty.call(TABLE, code) ? TABLE[code] : null;
    return row ? row.status : null;
}

// One-line human message for a code.
function describe(code) {
    const row = Object.prototype.hasOwnProperty.call(TABLE, code) ? TABLE[code] : null;
    return row ? row.message : '';
}

module.exports = { CODES, httpStatus, describe };
