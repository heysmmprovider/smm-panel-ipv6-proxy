'use strict';

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const REDACTED = '[redacted]';

const HEADER_KEYS = ['proxy-authorization', 'authorization', 'cookie', 'set-cookie', 'x-api-key'];

// Context keys whose values are never printed, at any nesting depth.
const SECRET_KEYS = new Set([
    'secret', 'tunnel_secret', 'password', 'pass', 'proxy_auth_users',
    'proxy-authorization', 'authorization', 'cookie', 'set-cookie', 'x-api-key'
]);

function redact() {
    return REDACTED;
}

function redactHeaders(headers) {
    const out = {};
    for (const key of Object.keys(headers || {})) {
        const lower = key.toLowerCase();
        out[lower] = HEADER_KEYS.includes(lower) ? REDACTED : headers[key];
    }
    return out;
}

function sanitize(value, depth) {
    if (value === null || value === undefined) return value;
    if (Buffer.isBuffer(value)) return '[Buffer ' + value.length + ' bytes]';
    if (value instanceof Error) return value.message;
    if (typeof value !== 'object') return value;
    if (depth > 6) return '[deep]';
    if (Array.isArray(value)) return value.map((v) => sanitize(v, depth + 1));
    const out = {};
    for (const key of Object.keys(value)) {
        out[key] = SECRET_KEYS.has(key.toLowerCase()) ? REDACTED : sanitize(value[key], depth + 1);
    }
    return out;
}

function formatValue(value) {
    if (typeof value === 'string') return /^[^\s"=]+$/.test(value) ? value : JSON.stringify(value);
    if (typeof value === 'object' && value !== null) return JSON.stringify(value);
    return String(value);
}

// createLogger(role[, { level, json, sink }]) -> { error, warn, info, debug }
// Level and format come from LOG_LEVEL / LOG_JSON unless overridden by options.
function createLogger(role, options) {
    const opts = options || {};
    const envLevel = String(process.env.LOG_LEVEL || 'info').toLowerCase();
    const levelName = Object.prototype.hasOwnProperty.call(LEVELS, opts.level || envLevel) ? (opts.level || envLevel) : 'info';
    const threshold = LEVELS[levelName];
    const json = opts.json !== undefined ? opts.json : String(process.env.LOG_JSON || 'false').toLowerCase() === 'true';
    const sink = opts.sink || ((line, level) => {
        (LEVELS[level] <= LEVELS.warn ? process.stderr : process.stdout).write(line + '\n');
    });

    function emit(level, msg, ctx) {
        if (LEVELS[level] > threshold) return;
        const ts = new Date().toISOString();
        const clean = ctx ? sanitize(ctx, 0) : null;
        let line;
        if (json) {
            line = JSON.stringify(Object.assign({ ts, role, level, msg: String(msg) }, clean || {}));
        } else {
            line = ts + ' [' + role + '] ' + level.toUpperCase().padEnd(5) + ' ' + msg;
            if (clean) {
                for (const key of Object.keys(clean)) line += ' ' + key + '=' + formatValue(clean[key]);
            }
        }
        sink(line, level);
    }

    return {
        error: (msg, ctx) => emit('error', msg, ctx),
        warn: (msg, ctx) => emit('warn', msg, ctx),
        info: (msg, ctx) => emit('info', msg, ctx),
        debug: (msg, ctx) => emit('debug', msg, ctx)
    };
}

module.exports = { createLogger, redact, redactHeaders };
