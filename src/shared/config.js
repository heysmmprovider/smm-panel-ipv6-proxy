'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const ipv6 = require('./ipv6');
const { createLogger } = require('./logger');

// Fixed constants: not configurable.
const CONSTANTS = Object.freeze({
    MAX_REQUEST_HEAD_BYTES: 65536,
    MAX_HTTP_MESSAGE_SIZE: 2 * 1024 * 1024,
    STREAM_PAUSE_BYTES: 4 * 1024 * 1024,
    STREAM_RESUME_BYTES: 1 * 1024 * 1024,
    STREAM_ABORT_BYTES: 32 * 1024 * 1024,
    CONN_PAUSE_BYTES: 64 * 1024 * 1024,
    CONN_RESUME_BYTES: 16 * 1024 * 1024,
    LIVENESS_SWEEP_MS: 15000,
    SESSION_SWEEP_MS: 30000,
    AUTH_FAIL_WINDOW_MS: 60000,
    AUTH_FAIL_MAX: 10,
    AUTH_FAIL_BAN_MS: 600000,
    DRAIN_TIMEOUT_MS: 10000,
    IPV6_PER_PREFIX_COUNT_MAX: 4096
});

const ACCOUNT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SLAVE_NAME_RE = /^[A-Za-z0-9._-]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOSTNAME_RE = /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/;

const OPEN_PROXY_WARNING = [
    '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!',
    '!! ALLOW_INSECURE_OPEN_PROXY=true — the proxy port has NO   !!',
    '!! authentication. Anyone who can reach it can use your     !!',
    '!! IPv6 addresses. Only do this behind a firewall.          !!',
    '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!'
];

class ConfigError extends Error {}

function fail(message) {
    throw new ConfigError(message);
}

function raw(env, name) {
    const v = env[name];
    if (v === undefined || v === null) return undefined;
    return String(v).trim();
}

function present(env, name) {
    const v = raw(env, name);
    return v !== undefined && v !== '';
}

function readInt(env, name, def, min, max) {
    if (!present(env, name)) return def;
    const text = raw(env, name);
    if (!/^-?\d+$/.test(text)) fail(name + ' must be an integer ' + min + '-' + max + ' (got "' + text + '")');
    const n = Number(text);
    if (n < min || n > max) fail(name + ' must be an integer ' + min + '-' + max + ' (got ' + n + ')');
    return n;
}

function readBool(env, name, def) {
    if (!present(env, name)) return def;
    const text = raw(env, name).toLowerCase();
    if (text === 'true') return true;
    if (text === 'false') return false;
    fail(name + ' must be true or false (got "' + raw(env, name) + '")');
    return def;
}

function readIp(env, name, def) {
    const v = present(env, name) ? raw(env, name) : def;
    if (!net.isIP(v)) fail(name + ' must be a valid IP address (got "' + v + '")');
    return v;
}

function readHost(env, name, def) {
    const v = present(env, name) ? raw(env, name) : def;
    if (!net.isIP(v) && !HOSTNAME_RE.test(v)) fail(name + ' must be a valid IP address or hostname (got "' + v + '")');
    return v;
}

function readFileVar(env, name) {
    if (!present(env, name)) return null;
    const file = raw(env, name);
    try {
        if (!fs.statSync(file).isFile()) fail(name + ' must be a readable file (' + file + ' is not a file)');
        fs.accessSync(file, fs.constants.R_OK);
    } catch (e) {
        if (e instanceof ConfigError) throw e;
        fail(name + ' must be a readable file (' + file + ': ' + e.code + ')');
    }
    return file;
}

function readFilePair(env, certName, keyName) {
    const hasCert = present(env, certName);
    const hasKey = present(env, keyName);
    if (hasCert !== hasKey) fail(certName + ' and ' + keyName + ' must be set together');
    return [readFileVar(env, certName), readFileVar(env, keyName)];
}

function parseAuthUsers(text) {
    const users = [];
    const seen = new Set();
    for (const entry of text.split(',')) {
        const colon = entry.indexOf(':');
        if (colon === -1) fail('PROXY_AUTH_USERS entries must look like user:password (got "' + entry.split(':')[0] + '")');
        const user = entry.slice(0, colon);
        const pass = entry.slice(colon + 1);
        if (!ACCOUNT_RE.test(user)) fail('PROXY_AUTH_USERS user "' + user + '" must match ' + ACCOUNT_RE);
        if (pass.indexOf(':') !== -1) fail('PROXY_AUTH_USERS password of "' + user + '" must not contain ":"');
        if (!/^[\x20-\x7e]{8,128}$/.test(pass)) fail('PROXY_AUTH_USERS password of "' + user + '" must be 8-128 printable ASCII characters');
        if (seen.has(user)) fail('PROXY_AUTH_USERS lists user "' + user + '" twice');
        seen.add(user);
        users.push({ user, pass });
    }
    if (users.length === 0) fail('PROXY_AUTH_USERS is empty');
    return users;
}

function parseList(text) {
    return text.split(',').map((s) => s.trim());
}

function parseCommon(env, out) {
    const level = (present(env, 'LOG_LEVEL') ? raw(env, 'LOG_LEVEL') : 'info');
    if (!['error', 'warn', 'info', 'debug'].includes(level)) fail('LOG_LEVEL must be one of error, warn, info, debug (got "' + level + '")');
    out.LOG_LEVEL = level;
    out.LOG_JSON = readBool(env, 'LOG_JSON', false);
    out.HEALTH_HOST = readHost(env, 'HEALTH_HOST', '127.0.0.1');
    out.HEALTH_PORT = readInt(env, 'HEALTH_PORT', 9090, 1, 65535);
    if (!present(env, 'TUNNEL_SECRET')) fail('TUNNEL_SECRET is required (16-256 characters)');
    const secret = raw(env, 'TUNNEL_SECRET');
    if (secret.length < 16 || secret.length > 256) fail('TUNNEL_SECRET must be 16-256 characters (got ' + secret.length + ')');
    out.TUNNEL_SECRET = secret;
}

function parseMaster(env, out) {
    out.PROXY_HOST = readIp(env, 'PROXY_HOST', '0.0.0.0');
    out.PROXY_PORT = readInt(env, 'PROXY_PORT', 8080, 1, 65535);
    out.WS_HOST = readIp(env, 'WS_HOST', '0.0.0.0');
    out.WS_PORT = readInt(env, 'WS_PORT', 3000, 1, 65535);
    out.ALLOW_INSECURE_OPEN_PROXY = readBool(env, 'ALLOW_INSECURE_OPEN_PROXY', false);
    if (present(env, 'PROXY_AUTH_USERS')) {
        out.PROXY_AUTH_USERS = parseAuthUsers(raw(env, 'PROXY_AUTH_USERS'));
    } else if (out.ALLOW_INSECURE_OPEN_PROXY) {
        out.PROXY_AUTH_USERS = [];
    } else {
        fail('PROXY_AUTH_USERS is required (user:password pairs) unless ALLOW_INSECURE_OPEN_PROXY=true');
    }
    out.SESSION_TTL_SECONDS = readInt(env, 'SESSION_TTL_SECONDS', 1800, 60, 86400);
    out.MAX_CONCURRENT_STREAMS = readInt(env, 'MAX_CONCURRENT_STREAMS', 2000, 1, 100000);
    out.STREAM_IDLE_TIMEOUT_SECONDS = readInt(env, 'STREAM_IDLE_TIMEOUT_SECONDS', 120, 10, 3600);
    out.HANDSHAKE_TIMEOUT_MS = readInt(env, 'HANDSHAKE_TIMEOUT_MS', 15000, 1000, 120000);
    out.SLAVE_LIVENESS_SECONDS = readInt(env, 'SLAVE_LIVENESS_SECONDS', 90, 15, 3600);
    out.HEARTBEAT_INTERVAL_MS = readInt(env, 'HEARTBEAT_INTERVAL_MS', 30000, 5000, 300000);
    [out.TLS_CERT_FILE, out.TLS_KEY_FILE] = readFilePair(env, 'TLS_CERT_FILE', 'TLS_KEY_FILE');
    [out.TUNNEL_TLS_CERT_FILE, out.TUNNEL_TLS_KEY_FILE] = readFilePair(env, 'TUNNEL_TLS_CERT_FILE', 'TUNNEL_TLS_KEY_FILE');
}

function parseExcludes(env) {
    if (!present(env, 'IPV6_EXCLUDE')) {
        if (raw(env, 'IPV6_EXCLUDE') === '') return [];
        return ['fe80:0:0:0:0:0:0:0/10', '0:0:0:0:0:0:0:1'];
    }
    return parseList(raw(env, 'IPV6_EXCLUDE')).map((entry) => {
        if (entry.indexOf('/') !== -1) {
            const p = ipv6.parsePrefix(entry);
            if (!p.ok) fail('IPV6_EXCLUDE entry "' + entry + '" is not a valid IPv6 CIDR (' + p.reason + ')');
            return p.address + '/' + p.len;
        }
        const a = ipv6.parse(entry);
        if (!a.ok) fail('IPV6_EXCLUDE entry "' + entry + '" is not a valid IPv6 address (' + a.reason + ')');
        return a.address;
    });
}

function parseSlave(env, out) {
    if (!present(env, 'PROXY_SERVER')) fail('PROXY_SERVER is required (ws:// or wss:// URL of the master tunnel port)');
    const server = raw(env, 'PROXY_SERVER');
    let url;
    try {
        url = new URL(server);
    } catch (e) {
        fail('PROXY_SERVER must be a ws:// or wss:// URL (got "' + server + '")');
    }
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') fail('PROXY_SERVER must use ws: or wss: (got "' + url.protocol + '")');
    out.PROXY_SERVER = server;

    const name = present(env, 'SLAVE_NAME') ? raw(env, 'SLAVE_NAME') : os.hostname();
    if (!name) fail('SLAVE_NAME is not set and os.hostname() is empty');
    if (name.length > 128 || !SLAVE_NAME_RE.test(name)) fail('SLAVE_NAME must be 1-128 characters matching ' + SLAVE_NAME_RE + ' (got "' + name + '")');
    out.SLAVE_NAME = name;

    if (present(env, 'SLAVE_ID')) {
        if (!UUID_RE.test(raw(env, 'SLAVE_ID'))) fail('SLAVE_ID must be a UUID (got "' + raw(env, 'SLAVE_ID') + '")');
        out.SLAVE_ID = raw(env, 'SLAVE_ID').toLowerCase();
    } else {
        out.SLAVE_ID = null;
    }
    out.SLAVE_ID_FILE = present(env, 'SLAVE_ID_FILE') ? raw(env, 'SLAVE_ID_FILE') : './.smm-proxy/slave-id';

    const mode = present(env, 'IPV6_MODE') ? raw(env, 'IPV6_MODE') : 'auto';
    if (!['auto', 'list', 'count'].includes(mode)) fail('IPV6_MODE must be one of auto, list, count (got "' + mode + '")');
    out.IPV6_MODE = mode;

    out.IPV6_ADDRESSES = [];
    if (mode === 'list') {
        if (!present(env, 'IPV6_ADDRESSES')) fail('IPV6_ADDRESSES is required when IPV6_MODE=list');
        const entries = parseList(raw(env, 'IPV6_ADDRESSES'));
        if (entries.length < 1 || entries.length > 4096) fail('IPV6_ADDRESSES must list 1-4096 addresses (got ' + entries.length + ')');
        out.IPV6_ADDRESSES = entries.map((entry) => {
            const a = ipv6.parse(entry);
            if (!a.ok) fail('IPV6_ADDRESSES entry "' + entry + '" is not a valid IPv6 address (' + a.reason + ')');
            return a.address;
        });
    }

    out.IPV6_PREFIXES = [];
    if (mode === 'count') {
        if (!present(env, 'IPV6_PREFIXES')) fail('IPV6_PREFIXES is required when IPV6_MODE=count');
        const entries = parseList(raw(env, 'IPV6_PREFIXES'));
        if (entries.length < 1 || entries.length > 64) fail('IPV6_PREFIXES must list 1-64 CIDRs (got ' + entries.length + ')');
        out.IPV6_PREFIXES = entries.map((entry) => {
            const p = ipv6.parsePrefix(entry);
            if (!p.ok) fail('IPV6_PREFIXES entry "' + entry + '" is not a valid IPv6 CIDR (' + p.reason + ')');
            if (p.len < 1) fail('IPV6_PREFIXES entry "' + entry + '" must have a prefix length of 1-128');
            return p.address + '/' + p.len;
        });
    }

    out.IPV6_PER_PREFIX_COUNT = readInt(env, 'IPV6_PER_PREFIX_COUNT', 8, 1, CONSTANTS.IPV6_PER_PREFIX_COUNT_MAX);
    out.IPV6_EXCLUDE = parseExcludes(env);
    out.IPV6_REDISCOVER_SECONDS = readInt(env, 'IPV6_REDISCOVER_SECONDS', 60, 10, 3600);
    out.MAX_CONCURRENT_STREAMS = readInt(env, 'MAX_CONCURRENT_STREAMS', 2000, 1, 100000);
    out.STREAM_IDLE_TIMEOUT_SECONDS = readInt(env, 'STREAM_IDLE_TIMEOUT_SECONDS', 120, 10, 3600);
    out.TUNNEL_TLS_CA_FILE = readFileVar(env, 'TUNNEL_TLS_CA_FILE');

    const egress = present(env, 'DOCTOR_EGRESS_URL') ? raw(env, 'DOCTOR_EGRESS_URL') : 'https://ifconfig.co/ip';
    let egressUrl;
    try {
        egressUrl = new URL(egress);
    } catch (e) {
        fail('DOCTOR_EGRESS_URL must be an https:// URL (got "' + egress + '")');
    }
    if (egressUrl.protocol !== 'https:') fail('DOCTOR_EGRESS_URL must be an https:// URL (got "' + egress + '")');
    out.DOCTOR_EGRESS_URL = egress;
}

// parse(role, env) -> { ok:true, config } | { ok:false, error }
function parse(role, env) {
    if (role !== 'master' && role !== 'slave') throw new Error('unknown role: ' + role);
    const source = env || process.env;
    const out = { ROLE: role };
    try {
        parseCommon(source, out);
        if (role === 'master') parseMaster(source, out);
        else parseSlave(source, out);
    } catch (e) {
        if (e instanceof ConfigError) return { ok: false, error: e.message };
        throw e;
    }
    return { ok: true, config: Object.freeze(out) };
}

// load(role[, env]) -> frozen config. Any validation failure logs and exits 1.
function load(role, env) {
    const source = env || process.env;
    const result = parse(role, source);
    if (!result.ok) {
        const level = present(source, 'LOG_LEVEL') ? raw(source, 'LOG_LEVEL') : 'info';
        createLogger(role, { level: ['error', 'warn', 'info', 'debug'].includes(level) ? level : 'info' })
            .error('config: ' + result.error);
        process.exit(1);
    }
    const config = result.config;
    if (config.ROLE === 'master' && config.ALLOW_INSECURE_OPEN_PROXY) {
        const logger = createLogger(role, { level: config.LOG_LEVEL, json: config.LOG_JSON });
        for (const line of OPEN_PROXY_WARNING) logger.warn(line);
    }
    return config;
}

// A copy of the config that is safe to print.
function redactConfig(config) {
    const copy = Object.assign({}, config);
    if (copy.TUNNEL_SECRET !== undefined) copy.TUNNEL_SECRET = '[redacted]';
    if (Array.isArray(copy.PROXY_AUTH_USERS)) {
        copy.PROXY_AUTH_USERS = copy.PROXY_AUTH_USERS.map((u) => ({ user: u.user, pass: '[redacted]' }));
    }
    return copy;
}

module.exports = { load, parse, redactConfig, CONSTANTS, ACCOUNT_RE, SLAVE_NAME_RE, UUID_RE, OPEN_PROXY_WARNING };
