'use strict';

require('dotenv').config();

const net = require('net');
const https = require('https');
const http = require('http');
const { parse, redactConfig } = require('../src/shared/config');
const { createDiscovery } = require('../src/slave/addressDiscovery');
const ipv6 = require('../src/shared/ipv6');

const silent = { error() {}, warn() {}, info() {}, debug() {} };
const CHECK_TIMEOUT_MS = 10000;
const MASTER_HINTS = ['PROXY_AUTH_USERS', 'ALLOW_INSECURE_OPEN_PROXY', 'PROXY_PORT', 'WS_PORT', 'PROXY_HOST', 'WS_HOST'];

const ERRNO_ANCHORS = {
    EADDRNOTAVAIL: 'eaddrnotavail',
    ENETUNREACH: 'enetunreach',
    EHOSTUNREACH: 'enetunreach',
    ECONNREFUSED: 'enetunreach',
    ETIMEDOUT: 'enetunreach'
};

let failures = 0;

function line(key, value) {
    process.stdout.write(key + ': ' + value + '\n');
}

function required(ok) {
    if (!ok) failures++;
}

function detectRole() {
    const arg = process.argv.slice(2).find((a) => a.startsWith('--role='));
    const fromArgs = arg ? arg.slice('--role='.length) : null;
    const index = process.argv.indexOf('--role');
    const fromSplit = index !== -1 ? process.argv[index + 1] : null;
    // npm run doctor --role=slave is swallowed by npm and re-exported as npm_config_role.
    const requested = fromArgs || fromSplit || process.env.npm_config_role || null;
    if (requested) return requested;
    if (process.env.PROXY_SERVER) return 'slave';
    if (MASTER_HINTS.some((name) => process.env[name])) return 'master';
    return null;
}

function usage() {
    process.stderr.write('usage: npm run doctor --role=master|slave\n' +
        '       (without --role the role is inferred: PROXY_SERVER set => slave, master variables set => master)\n');
    process.exit(2);
}

function checkIpv6Stack() {
    return new Promise((resolve) => {
        if (!net.isIPv6('::1')) {
            resolve({ ok: false, message: 'FAIL net.isIPv6 rejects ::1' });
            return;
        }
        const server = net.createServer();
        server.once('error', (err) => {
            resolve({
                ok: false,
                message: 'FAIL cannot bind ::1 (' + (err.code || err.message) + ') - IPv6 appears to be disabled on this host; see docs/IPV6_HOST_SETUP.md'
            });
        });
        server.listen(0, '::1', () => server.close(() => resolve({ ok: true, message: 'OK' })));
    });
}

// One HTTPS GET to DOCTOR_EGRESS_URL from a specific local IPv6 address.
function egressRequest(url, localAddress) {
    return new Promise((resolve) => {
        const req = https.get(url, { localAddress, family: 6, timeout: CHECK_TIMEOUT_MS }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ ok: true, body: Buffer.concat(chunks).toString('utf8').trim().slice(0, 100) }));
        });
        req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
        req.on('error', (err) => resolve({ ok: false, errno: err.code || err.message }));
    });
}

function checkTunnelReachable(serverUrl) {
    return new Promise((resolve) => {
        const url = new URL(serverUrl);
        const port = Number(url.port) || (url.protocol === 'wss:' ? 443 : 80);
        const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
        const socket = net.connect({ host, port });
        socket.setTimeout(CHECK_TIMEOUT_MS);
        socket.once('connect', () => {
            socket.destroy();
            resolve({ ok: true, message: 'OK ' + host + ':' + port });
        });
        socket.once('timeout', () => {
            socket.destroy();
            resolve({ ok: false, message: 'FAIL ' + host + ':' + port + ' timed out' });
        });
        socket.once('error', (err) => resolve({ ok: false, message: 'FAIL ' + host + ':' + port + ' (' + (err.code || err.message) + ')' }));
    });
}

function fetchHealth(host, port) {
    return new Promise((resolve) => {
        const target = host === '0.0.0.0' ? '127.0.0.1' : (host === '::' ? '::1' : host);
        const req = http.get({ host: target, port, path: '/healthz', timeout: CHECK_TIMEOUT_MS }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ ok: true, status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
        req.on('error', (err) => resolve({ ok: false, errno: err.code || err.message }));
    });
}

async function main() {
    const role = detectRole();
    if (role !== 'master' && role !== 'slave') usage();

    // 1. node version [required]
    const major = Number(process.versions.node.split('.')[0]);
    line('node version', 'v' + process.versions.node + (major >= 20 ? '' : ' - FAIL, Node 20 or newer is required'));
    required(major >= 20);

    // 2. role
    line('role', role);

    // 3. config (secrets redacted)
    const parsed = parse(role, process.env);
    if (parsed.ok) {
        line('config', JSON.stringify(redactConfig(parsed.config)));
    } else {
        line('config', 'FAIL ' + parsed.error);
        required(false);
    }
    const config = parsed.ok ? parsed.config : null;

    // 4. ipv6 stack [required]
    const stack = await checkIpv6Stack();
    line('ipv6 stack', stack.message);
    required(stack.ok);

    if (role === 'slave') {
        // 5. discovered addresses [required]
        let addresses = [];
        if (config) {
            try {
                addresses = createDiscovery(config, silent).scan();
            } catch (e) {
                addresses = [];
            }
            line('discovered addresses', addresses.length + ' [' + addresses.map((a) => a.address).join(', ') + ']');
            required(addresses.length > 0);
        } else {
            line('discovered addresses', 'skipped (config is invalid)');
        }

        // 6. egress test from every address (not required)
        if (config && addresses.length > 0) {
            for (const item of addresses) {
                const result = await egressRequest(config.DOCTOR_EGRESS_URL, item.address);
                if (!result.ok) {
                    const anchor = ERRNO_ANCHORS[result.errno];
                    line('egress test', item.address + ' -> FAILED ' + result.errno + (anchor ? ' (see docs/TROUBLESHOOTING.md#' + anchor + ')' : ' (see docs/TROUBLESHOOTING.md)'));
                    continue;
                }
                const seen = ipv6.parse(result.body);
                const same = seen.ok && seen.address === item.address;
                line('egress test', item.address + ' -> seen ' + result.body + (same ? ' OK' : ' MISMATCH (see docs/TROUBLESHOOTING.md#egress-mismatch)'));
            }
        }

        // 7. tunnel reachable [required]
        if (config) {
            const tunnel = await checkTunnelReachable(config.PROXY_SERVER);
            line('tunnel reachable', tunnel.message);
            required(tunnel.ok);
        } else {
            line('tunnel reachable', 'skipped (config is invalid)');
        }
    } else if (config) {
        // 8. master healthz (not required)
        const health = await fetchHealth(config.HEALTH_HOST, config.HEALTH_PORT);
        line('healthz', health.ok ? health.body : 'unreachable (' + health.errno + ') - is the master running?');
    } else {
        line('healthz', 'skipped (config is invalid)');
    }

    // 9. verdict
    line('verdict', failures === 0 ? 'PASS' : 'FAIL: ' + failures + ' required check(s) failed');
    process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
    process.stderr.write('doctor crashed: ' + (err && err.stack ? err.stack : err) + '\n');
    process.exit(1);
});
