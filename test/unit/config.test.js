'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { parse, redactConfig, OPEN_PROXY_WARNING } = require('../../src/shared/config');

const SECRET = 'a-tunnel-secret-of-16plus';
const masterEnv = (extra) => Object.assign({ TUNNEL_SECRET: SECRET, PROXY_AUTH_USERS: 'john:password-1' }, extra || {});
const slaveEnv = (extra) => Object.assign({ TUNNEL_SECRET: SECRET, PROXY_SERVER: 'ws://127.0.0.1:3000', SLAVE_NAME: 'node-1' }, extra || {});

function assertFails(role, env, needle) {
    const r = parse(role, env);
    assert.equal(r.ok, false, 'expected a failure mentioning ' + needle);
    assert.ok(r.error.includes(needle), 'error "' + r.error + '" does not mention ' + needle);
}

describe('config: master', () => {
    it('applies every default', () => {
        const r = parse('master', masterEnv());
        assert.equal(r.ok, true);
        const c = r.config;
        assert.equal(c.LOG_LEVEL, 'info');
        assert.equal(c.LOG_JSON, false);
        assert.equal(c.HEALTH_HOST, '127.0.0.1');
        assert.equal(c.HEALTH_PORT, 9090);
        assert.equal(c.PROXY_HOST, '0.0.0.0');
        assert.equal(c.PROXY_PORT, 8080);
        assert.equal(c.WS_HOST, '0.0.0.0');
        assert.equal(c.WS_PORT, 3000);
        assert.equal(c.SESSION_TTL_SECONDS, 1800);
        assert.equal(c.MAX_CONCURRENT_STREAMS, 2000);
        assert.equal(c.STREAM_IDLE_TIMEOUT_SECONDS, 120);
        assert.equal(c.HANDSHAKE_TIMEOUT_MS, 15000);
        assert.equal(c.SLAVE_LIVENESS_SECONDS, 90);
        assert.equal(c.HEARTBEAT_INTERVAL_MS, 30000);
        assert.equal(c.ALLOW_INSECURE_OPEN_PROXY, false);
        assert.deepEqual(c.PROXY_AUTH_USERS, [{ user: 'john', pass: 'password-1' }]);
        assert.equal(Object.isFrozen(c), true);
    });

    it('requires TUNNEL_SECRET of 16-256 characters', () => {
        assertFails('master', { PROXY_AUTH_USERS: 'john:password-1' }, 'TUNNEL_SECRET');
        assertFails('master', masterEnv({ TUNNEL_SECRET: 'short' }), 'TUNNEL_SECRET');
        assertFails('master', masterEnv({ TUNNEL_SECRET: 'x'.repeat(257) }), 'TUNNEL_SECRET');
        assert.equal(parse('master', masterEnv({ TUNNEL_SECRET: 'x'.repeat(16) })).ok, true);
        assert.equal(parse('master', masterEnv({ TUNNEL_SECRET: 'x'.repeat(256) })).ok, true);
    });

    it('requires PROXY_AUTH_USERS unless ALLOW_INSECURE_OPEN_PROXY=true (D8)', () => {
        assertFails('master', { TUNNEL_SECRET: SECRET }, 'PROXY_AUTH_USERS');
        const open = parse('master', { TUNNEL_SECRET: SECRET, ALLOW_INSECURE_OPEN_PROXY: 'TRUE' });
        assert.equal(open.ok, true);
        assert.equal(open.config.ALLOW_INSECURE_OPEN_PROXY, true);
        assert.deepEqual(open.config.PROXY_AUTH_USERS, []);
    });

    it('validates PROXY_AUTH_USERS entries', () => {
        assertFails('master', masterEnv({ PROXY_AUTH_USERS: 'john' }), 'PROXY_AUTH_USERS');
        assertFails('master', masterEnv({ PROXY_AUTH_USERS: 'jo!hn:password-1' }), 'PROXY_AUTH_USERS');
        assertFails('master', masterEnv({ PROXY_AUTH_USERS: 'john:short' }), 'PROXY_AUTH_USERS');
        assertFails('master', masterEnv({ PROXY_AUTH_USERS: 'john:' + 'x'.repeat(129) }), 'PROXY_AUTH_USERS');
        assertFails('master', masterEnv({ PROXY_AUTH_USERS: 'john:pass:word1' }), 'PROXY_AUTH_USERS');
        assertFails('master', masterEnv({ PROXY_AUTH_USERS: 'john:password-1,john:password-2' }), 'twice');
        assertFails('master', masterEnv({ PROXY_AUTH_USERS: ',' }), 'PROXY_AUTH_USERS');
        const many = parse('master', masterEnv({ PROXY_AUTH_USERS: 'john:password-1,mary_2:another-pass' }));
        assert.equal(many.ok, true);
        assert.equal(many.config.PROXY_AUTH_USERS.length, 2);
    });

    it('validates ranges and types', () => {
        assertFails('master', masterEnv({ PROXY_PORT: '0' }), 'PROXY_PORT');
        assertFails('master', masterEnv({ PROXY_PORT: '65536' }), 'PROXY_PORT');
        assertFails('master', masterEnv({ WS_PORT: 'abc' }), 'WS_PORT');
        assertFails('master', masterEnv({ HEALTH_PORT: '-1' }), 'HEALTH_PORT');
        assertFails('master', masterEnv({ PROXY_HOST: 'localhost' }), 'PROXY_HOST');
        assertFails('master', masterEnv({ SESSION_TTL_SECONDS: '59' }), 'SESSION_TTL_SECONDS');
        assertFails('master', masterEnv({ SESSION_TTL_SECONDS: '86401' }), 'SESSION_TTL_SECONDS');
        assertFails('master', masterEnv({ MAX_CONCURRENT_STREAMS: '0' }), 'MAX_CONCURRENT_STREAMS');
        assertFails('master', masterEnv({ STREAM_IDLE_TIMEOUT_SECONDS: '9' }), 'STREAM_IDLE_TIMEOUT_SECONDS');
        assertFails('master', masterEnv({ HANDSHAKE_TIMEOUT_MS: '999' }), 'HANDSHAKE_TIMEOUT_MS');
        assertFails('master', masterEnv({ SLAVE_LIVENESS_SECONDS: '14' }), 'SLAVE_LIVENESS_SECONDS');
        assertFails('master', masterEnv({ HEARTBEAT_INTERVAL_MS: '4999' }), 'HEARTBEAT_INTERVAL_MS');
        assertFails('master', masterEnv({ LOG_LEVEL: 'verbose' }), 'LOG_LEVEL');
        assertFails('master', masterEnv({ LOG_JSON: 'yes' }), 'LOG_JSON');
        assertFails('master', masterEnv({ HEALTH_HOST: 'not a host' }), 'HEALTH_HOST');
        assert.equal(parse('master', masterEnv({ HEALTH_HOST: 'localhost', LOG_LEVEL: 'debug', LOG_JSON: 'True' })).ok, true);
    });

    it('requires TLS files in pairs and readable', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-'));
        const file = path.join(dir, 'x.pem');
        fs.writeFileSync(file, 'x');
        assertFails('master', masterEnv({ TLS_CERT_FILE: file }), 'TLS_CERT_FILE');
        assertFails('master', masterEnv({ TUNNEL_TLS_KEY_FILE: file }), 'TUNNEL_TLS_KEY_FILE');
        assertFails('master', masterEnv({ TLS_CERT_FILE: file, TLS_KEY_FILE: path.join(dir, 'missing') }), 'TLS_KEY_FILE');
        assert.equal(parse('master', masterEnv({ TLS_CERT_FILE: file, TLS_KEY_FILE: file })).ok, true);
        fs.rmSync(dir, { recursive: true });
    });

    it('redactConfig hides the secret and every password', () => {
        const c = parse('master', masterEnv()).config;
        const text = JSON.stringify(redactConfig(c));
        assert.ok(!text.includes(SECRET));
        assert.ok(!text.includes('password-1'));
        assert.ok(text.includes('[redacted]'));
        assert.ok(text.includes('john'));
    });
});

describe('config: slave', () => {
    it('applies every default', () => {
        const r = parse('slave', slaveEnv());
        assert.equal(r.ok, true);
        const c = r.config;
        assert.equal(c.SLAVE_NAME, 'node-1');
        assert.equal(c.SLAVE_ID, null);
        assert.equal(c.SLAVE_ID_FILE, './.smm-proxy/slave-id');
        assert.equal(c.IPV6_MODE, 'auto');
        assert.equal(c.IPV6_PER_PREFIX_COUNT, 8);
        assert.deepEqual(c.IPV6_EXCLUDE, ['fe80:0:0:0:0:0:0:0/10', '0:0:0:0:0:0:0:1']);
        assert.equal(c.IPV6_REDISCOVER_SECONDS, 60);
        assert.equal(c.MAX_CONCURRENT_STREAMS, 2000);
        assert.equal(c.STREAM_IDLE_TIMEOUT_SECONDS, 120);
        assert.equal(c.DOCTOR_EGRESS_URL, 'https://ifconfig.co/ip');
    });

    it('defaults SLAVE_NAME to the hostname', () => {
        const env = slaveEnv();
        delete env.SLAVE_NAME;
        const r = parse('slave', env);
        if (/^[A-Za-z0-9._-]+$/.test(os.hostname())) assert.equal(r.config.SLAVE_NAME, os.hostname().slice(0, 128));
    });

    it('requires PROXY_SERVER as a ws: or wss: URL', () => {
        assertFails('slave', { TUNNEL_SECRET: SECRET, SLAVE_NAME: 'n' }, 'PROXY_SERVER');
        assertFails('slave', slaveEnv({ PROXY_SERVER: 'http://x:3000' }), 'PROXY_SERVER');
        assertFails('slave', slaveEnv({ PROXY_SERVER: 'not a url' }), 'PROXY_SERVER');
        assert.equal(parse('slave', slaveEnv({ PROXY_SERVER: 'wss://m.example.com:3000' })).ok, true);
    });

    it('validates SLAVE_NAME and SLAVE_ID', () => {
        assertFails('slave', slaveEnv({ SLAVE_NAME: 'bad name' }), 'SLAVE_NAME');
        assertFails('slave', slaveEnv({ SLAVE_NAME: 'x'.repeat(129) }), 'SLAVE_NAME');
        assertFails('slave', slaveEnv({ SLAVE_ID: 'not-a-uuid' }), 'SLAVE_ID');
        assert.equal(parse('slave', slaveEnv({ SLAVE_ID: '123e4567-e89b-42d3-a456-426614174000' })).config.SLAVE_ID, '123e4567-e89b-42d3-a456-426614174000');
    });

    it('accepts exactly three IPV6_MODE values', () => {
        assertFails('slave', slaveEnv({ IPV6_MODE: 'prefixes' }), 'IPV6_MODE');
        assertFails('slave', slaveEnv({ IPV6_MODE: 'list' }), 'IPV6_ADDRESSES');
        assertFails('slave', slaveEnv({ IPV6_MODE: 'count' }), 'IPV6_PREFIXES');
    });

    it('list mode normalizes IPV6_ADDRESSES and rejects bad entries', () => {
        const r = parse('slave', slaveEnv({ IPV6_MODE: 'list', IPV6_ADDRESSES: '2a13:3380::2, 2a13:3380::3' }));
        assert.deepEqual(r.config.IPV6_ADDRESSES, ['2a13:3380:0:0:0:0:0:2', '2a13:3380:0:0:0:0:0:3']);
        assertFails('slave', slaveEnv({ IPV6_MODE: 'list', IPV6_ADDRESSES: '2a13:3380::2,1.2.3.4' }), 'IPV6_ADDRESSES');
        assertFails('slave', slaveEnv({ IPV6_MODE: 'list', IPV6_ADDRESSES: '::ffff:1.2.3.4' }), 'IPV6_ADDRESSES');
    });

    it('count mode validates IPV6_PREFIXES and IPV6_PER_PREFIX_COUNT', () => {
        const r = parse('slave', slaveEnv({ IPV6_MODE: 'count', IPV6_PREFIXES: '2a13:3380::/29' }));
        assert.deepEqual(r.config.IPV6_PREFIXES, ['2a13:3380:0:0:0:0:0:0/29']);
        assertFails('slave', slaveEnv({ IPV6_MODE: 'count', IPV6_PREFIXES: '2a13:3380::' }), 'IPV6_PREFIXES');
        assertFails('slave', slaveEnv({ IPV6_MODE: 'count', IPV6_PREFIXES: '2a13:3380::/0' }), 'IPV6_PREFIXES');
        assertFails('slave', slaveEnv({ IPV6_MODE: 'count', IPV6_PREFIXES: '2a13:3380::/129' }), 'IPV6_PREFIXES');
        assertFails('slave', slaveEnv({ IPV6_MODE: 'count', IPV6_PREFIXES: '2a13:3380::/29', IPV6_PER_PREFIX_COUNT: '4097' }), 'IPV6_PER_PREFIX_COUNT');
        assertFails('slave', slaveEnv({ IPV6_MODE: 'count', IPV6_PREFIXES: '2a13:3380::/29', IPV6_PER_PREFIX_COUNT: '0' }), 'IPV6_PER_PREFIX_COUNT');
    });

    it('validates IPV6_EXCLUDE, IPV6_REDISCOVER_SECONDS and DOCTOR_EGRESS_URL', () => {
        assertFails('slave', slaveEnv({ IPV6_EXCLUDE: 'nope' }), 'IPV6_EXCLUDE');
        assertFails('slave', slaveEnv({ IPV6_REDISCOVER_SECONDS: '9' }), 'IPV6_REDISCOVER_SECONDS');
        assertFails('slave', slaveEnv({ DOCTOR_EGRESS_URL: 'http://x/ip' }), 'DOCTOR_EGRESS_URL');
        assert.deepEqual(parse('slave', slaveEnv({ IPV6_EXCLUDE: '2a13:3380::/29,::1' })).config.IPV6_EXCLUDE, ['2a13:3380:0:0:0:0:0:0/29', '0:0:0:0:0:0:0:1']);
    });

    it('requires TUNNEL_TLS_CA_FILE to be a readable file when set', () => {
        assertFails('slave', slaveEnv({ TUNNEL_TLS_CA_FILE: '/definitely/not/here.pem' }), 'TUNNEL_TLS_CA_FILE');
    });
});

describe('config: load() exits', () => {
    const script = (role, env) => 'require("./src/shared/config").load(' + JSON.stringify(role) + ', ' + JSON.stringify(env) + ');';
    const run = (role, env) => spawnSync(process.execPath, ['-e', script(role, env)], {
        cwd: path.resolve(__dirname, '..', '..'), encoding: 'utf8'
    });

    it('exits 1 with a message naming TUNNEL_SECRET when it is missing', () => {
        const r = run('master', { PROXY_AUTH_USERS: 'john:password-1' });
        assert.equal(r.status, 1);
        assert.match(r.stderr, /ERROR \[?.*config: TUNNEL_SECRET/);
    });

    it('exits 1 when PROXY_SERVER is missing on a slave', () => {
        const r = run('slave', { TUNNEL_SECRET: SECRET });
        assert.equal(r.status, 1);
        assert.match(r.stderr, /config: PROXY_SERVER/);
    });

    it('prints the exact five-line warning when ALLOW_INSECURE_OPEN_PROXY=true', () => {
        const r = run('master', { TUNNEL_SECRET: SECRET, ALLOW_INSECURE_OPEN_PROXY: 'true' });
        assert.equal(r.status, 0);
        assert.equal(OPEN_PROXY_WARNING.length, 5);
        const lines = r.stderr.trim().split('\n');
        assert.equal(lines.length, 5);
        lines.forEach((line, i) => assert.ok(line.endsWith(' WARN  ' + OPEN_PROXY_WARNING[i]), line));
    });

    it('a valid configuration loads and returns silently', () => {
        const r = run('master', { TUNNEL_SECRET: SECRET, PROXY_AUTH_USERS: 'john:password-1' });
        assert.equal(r.status, 0);
        assert.equal(r.stderr, '');
    });
});
