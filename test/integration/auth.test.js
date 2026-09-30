'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const tls = require('tls');
const { io } = require('socket.io-client');
const {
    USER, PASS, ECHO_BODY, TEST_CERT, TUNNEL_SECRET, sleep, waitFor, freePort, slaveIdFor, mustParse,
    startPair, startEchoHttp, startTcpServer, proxyRequest, connectTunnel
} = require('./helpers');
const { createSlave } = require('../../src/slave');
const { createAuth } = require('../../src/master/auth');
const { EVENTS, PROTOCOL_VERSION } = require('../../src/shared/protocol');

const silent = { error() {}, warn() {}, info() {}, debug() {} };

function getHealth(port) {
    return new Promise((resolve, reject) => {
        http.get({ host: '::1', port, path: '/healthz' }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        }).on('error', reject);
    });
}

// A raw tunnel client that speaks the hello handshake by hand.
function rawTunnel(port) {
    return io('ws://[::1]:' + port, { transports: ['websocket'], reconnection: false, forceNew: true });
}

function helloPayload(overrides) {
    return Object.assign({
        protocolVersion: PROTOCOL_VERSION, slaveId: slaveIdFor(9), slaveName: 'raw', secret: TUNNEL_SECRET,
        ips: [{ address: '0:0:0:0:0:0:0:1', prefix: '0:0:0:0:0:0:0:1/128', iface: null, source: 'configured' }]
    }, overrides || {});
}

describe('client authentication (P4-01)', () => {
    let pair;
    let echo;

    before(async () => {
        pair = await startPair();
        echo = await startEchoHttp();
    });

    after(async () => {
        await echo.close();
        await pair.stop();
    });

    it('no credentials -> 407 auth-required with a Proxy-Authenticate challenge', async () => {
        const res = await proxyRequest(pair.masterPort, { target: echo.url });
        assert.equal(res.status, 407);
        assert.match(res.body, /^auth-required: /);
        assert.match(res.headers['proxy-authenticate'], /^Basic realm="/);
    });

    it('wrong password -> 407 auth-invalid', async () => {
        const res = await proxyRequest(pair.masterPort, { username: USER, password: 'wrong-password', target: echo.url });
        assert.equal(res.status, 407);
        assert.match(res.body, /^auth-invalid: /);
    });

    it('unknown account -> 407 auth-invalid with a body identical to the wrong-password case (no user enumeration)', async () => {
        const wrong = await proxyRequest(pair.masterPort, { username: USER, password: 'wrong-password', target: echo.url });
        const unknown = await proxyRequest(pair.masterPort, { username: 'nobody', password: 'wrong-password', target: echo.url });
        assert.equal(unknown.status, 407);
        assert.equal(unknown.body, wrong.body);
        assert.equal(unknown.raw, wrong.raw);
    });

    it('non-Basic and malformed headers -> 407 auth-invalid', async () => {
        for (const authHeader of ['Bearer abc', 'Basic', 'Basic !!!notbase64', 'Basic ' + Buffer.from('no-colon-here').toString('base64')]) {
            const res = await proxyRequest(pair.masterPort, { authHeader, target: echo.url });
            assert.equal(res.status, 407, authHeader);
            assert.match(res.body, /^auth-invalid: /, authHeader);
        }
    });

    it('valid credentials succeed; the scheme name is case-insensitive', async () => {
        const ok = await proxyRequest(pair.masterPort, { username: USER, target: echo.url });
        assert.equal(ok.status, 200);
        assert.equal(ok.body, ECHO_BODY);
        const lower = await proxyRequest(pair.masterPort, { authHeader: 'basic ' + Buffer.from(USER + ':' + PASS).toString('base64'), target: echo.url });
        assert.equal(lower.status, 200);
    });

    it('a valid account with a bad selector -> 407 selector-invalid naming the problem', async () => {
        const res = await proxyRequest(pair.masterPort, { username: USER + '.nonsense', target: echo.url });
        assert.equal(res.status, 407);
        assert.equal(res.body, 'selector-invalid: unknown mode');
    });

    it('CONNECT without credentials -> 407 as well', async () => {
        const res = await connectTunnel(pair.masterPort, { target: '[::1]:' + echo.port });
        assert.equal(res.status, 407);
    });

    it('the password is checked before the selector is parsed: a bad password never learns the selector error', async () => {
        const res = await proxyRequest(pair.masterPort, { username: USER + '.nonsense', password: 'wrong-password', target: echo.url });
        assert.match(res.body, /^auth-invalid: /);
    });
});

describe('tunnel authentication (P4-02 / P4-05)', () => {
    let pair;

    before(async () => {
        pair = await startPair({ slaves: [] });
    });

    after(async () => {
        await pair.stop();
    });

    it('a slave with the wrong TUNNEL_SECRET is rejected and never appears in /healthz', async () => {
        const slave = createSlave(mustParse('slave', {
            LOG_LEVEL: 'error', TUNNEL_SECRET: 'the-wrong-secret-of-16plus', PROXY_SERVER: 'ws://[::1]:' + pair.tunnelPort,
            SLAVE_NAME: 'intruder', SLAVE_ID: slaveIdFor(7), IPV6_MODE: 'list', IPV6_ADDRESSES: '::1', IPV6_EXCLUDE: 'fe80::/10',
            HEALTH_HOST: '::1', HEALTH_PORT: String(await freePort())
        }));
        try {
            await sleep(700);
            assert.equal(pair.master.registry.stats().total, 0);
            const health = await getHealth(pair.healthPort);
            assert.equal(health.status, 503);
            const body = JSON.parse(health.text);
            assert.equal(body.slavesAlive, 0);
            assert.equal(body.slavesTotal, 0);
            assert.equal(slave.tunnel.state.accepted, false);
        } finally {
            slave.tunnel.stop();
            await slave.shutdown();
        }
    });

    it('rejects a hello from an older protocol with protocol-mismatch', async () => {
        const socket = rawTunnel(pair.tunnelPort);
        const ack = await new Promise((resolve, reject) => {
            socket.on('connect', () => socket.emit(EVENTS.SLAVE_HELLO, helloPayload({ protocolVersion: 1 })));
            socket.on(EVENTS.SLAVE_HELLO_ACK, resolve);
            socket.on('connect_error', reject);
        });
        assert.equal(ack.accepted, false);
        assert.equal(ack.reason, 'protocol-mismatch: master=2 slave=1');
        assert.equal(ack.protocolVersion, 2);
        socket.close();
    });

    it('rejects an invalid hello (bad slaveId, bad name, bad address) without registering', async () => {
        for (const bad of [{ slaveId: 'nope' }, { slaveName: 'bad name!' }, { ips: [{ address: 'not-an-ip' }] }, { ips: 'x' }]) {
            const socket = rawTunnel(pair.tunnelPort);
            const ack = await new Promise((resolve, reject) => {
                socket.on('connect', () => socket.emit(EVENTS.SLAVE_HELLO, helloPayload(bad)));
                socket.on(EVENTS.SLAVE_HELLO_ACK, resolve);
                socket.on('connect_error', reject);
            });
            assert.equal(ack.accepted, false, JSON.stringify(bad));
            socket.close();
        }
        assert.equal(pair.master.registry.stats().total, 0);
    });

    it('drops a connection that sends anything before hello', async () => {
        const socket = rawTunnel(pair.tunnelPort);
        const closed = await new Promise((resolve) => {
            socket.on('connect', () => socket.emit(EVENTS.SLAVE_HEARTBEAT, { time: 1, activeStreams: 0 }));
            socket.on('disconnect', () => resolve(true));
            setTimeout(() => resolve(false), 2000);
        });
        assert.equal(closed, true);
    });

    it('drops a connection that never says hello within HANDSHAKE_TIMEOUT_MS', { timeout: 20000 }, async () => {
        const local = await startPair({ slaves: [], masterEnv: { HANDSHAKE_TIMEOUT_MS: '1000' } });
        try {
            const socket = rawTunnel(local.tunnelPort);
            const started = Date.now();
            const closed = await new Promise((resolve) => {
                socket.on('disconnect', () => resolve(true));
                setTimeout(() => resolve(false), 5000);
            });
            assert.equal(closed, true);
            assert.ok(Date.now() - started < 4000);
        } finally {
            await local.stop();
        }
    });

    it('after 10 failed tunnel logins in a minute the source is refused before the upgrade', { timeout: 30000 }, async () => {
        const local = await startPair({ slaves: [] });
        try {
            for (let i = 0; i < 10; i++) {
                const socket = rawTunnel(local.tunnelPort);
                await new Promise((resolve, reject) => {
                    socket.on('connect', () => socket.emit(EVENTS.SLAVE_HELLO, helloPayload({ secret: 'wrong-secret-number-' + i })));
                    socket.on('disconnect', resolve);
                    socket.on('connect_error', reject);
                });
                socket.close();
            }
            assert.equal(local.master.auth.isBanned('::1'), true);
            const refused = rawTunnel(local.tunnelPort);
            const error = await new Promise((resolve) => {
                refused.on('connect_error', (e) => resolve(e));
                refused.on('connect', () => resolve(null));
            });
            assert.ok(error, 'the banned source must not connect');
            refused.close();
            // Even the right secret is refused while the ban lasts.
            const slave = createSlave(mustParse('slave', {
                LOG_LEVEL: 'error', TUNNEL_SECRET, PROXY_SERVER: 'ws://[::1]:' + local.tunnelPort, SLAVE_NAME: 'banned',
                SLAVE_ID: slaveIdFor(8), IPV6_MODE: 'list', IPV6_ADDRESSES: '::1', IPV6_EXCLUDE: 'fe80::/10',
                HEALTH_HOST: '::1', HEALTH_PORT: String(await freePort())
            }));
            await sleep(500);
            assert.equal(local.master.registry.stats().total, 0);
            slave.tunnel.stop();
            await slave.shutdown();
        } finally {
            await local.stop();
        }
    });
});

describe('auth module', () => {
    const cfg = (extra) => mustParse('master', Object.assign({ TUNNEL_SECRET, PROXY_AUTH_USERS: USER + ':' + PASS }, extra || {}));

    it('counts failures per IP inside the window and bans at the 10th', () => {
        const auth = createAuth({ config: cfg(), logger: silent });
        for (let i = 0; i < 9; i++) auth.recordTunnelFailure('203.0.113.5');
        assert.equal(auth.isBanned('203.0.113.5'), false);
        auth.recordTunnelFailure('203.0.113.5');
        assert.equal(auth.isBanned('203.0.113.5'), true);
        assert.equal(auth.isBanned('203.0.113.6'), false);
        assert.equal(auth.isBanned('::ffff:203.0.113.5'), true);
        auth.stop();
    });

    it('verifyTunnelSecret compares in constant time and rejects non-strings', () => {
        const auth = createAuth({ config: cfg(), logger: silent });
        assert.equal(auth.verifyTunnelSecret(TUNNEL_SECRET), true);
        assert.equal(auth.verifyTunnelSecret(TUNNEL_SECRET + 'x'), false);
        assert.equal(auth.verifyTunnelSecret(''), false);
        assert.equal(auth.verifyTunnelSecret(undefined), false);
        assert.equal(auth.verifyTunnelSecret({ a: 1 }), false);
        auth.stop();
    });

    it('verify splits the account from the mode at the first dot', () => {
        const auth = createAuth({ config: cfg(), logger: silent });
        const header = 'Basic ' + Buffer.from(USER + '.sess-x.y:' + PASS).toString('base64');
        assert.deepEqual(auth.verify(header), { ok: true, account: USER, username: USER + '.sess-x.y' });
        auth.stop();
    });
});

describe('cross-slave stream injection (B15)', () => {
    it('a rogue slave that writes into another slave\'s stream is evicted; the victim stream is untouched', async () => {
        const pair = await startPair({ slaves: [{ name: 'victim' }, { name: 'rogue' }] });
        const upstream = await startTcpServer((socket) => socket.on('data', (d) => socket.write(d)));
        try {
            const tunnel = await connectTunnel(pair.masterPort, { username: USER + '.srv-victim', target: '[::1]:' + upstream.port });
            assert.equal(tunnel.status, 200);
            const received = [];
            tunnel.socket.on('data', (c) => received.push(c));

            const [correlationId] = Array.from(pair.master.streamBridge.streams.keys());
            assert.ok(correlationId);
            const rogue = pair.slaves[1];
            rogue.tunnel.ws.emit(EVENTS.SERVER_DATA, { correlationId, data: Buffer.from('EVIL-INJECTED-BYTES') });

            await waitFor(() => !pair.master.registry.get(slaveIdFor(2)));
            assert.equal(pair.master.registry.stats().alive, 1);
            assert.equal(pair.master.registry.get(slaveIdFor(1)).slaveName, 'victim');

            tunnel.socket.write('hello');
            await waitFor(() => Buffer.concat(received).toString().length >= 5);
            assert.equal(Buffer.concat(received).toString(), 'hello');
            tunnel.socket.destroy();
        } finally {
            await upstream.close();
            await pair.stop();
        }
    });

    it('late data for a stream that already closed is ignored and does not evict the slave', async () => {
        const pair = await startPair();
        try {
            pair.slave.tunnel.ws.emit(EVENTS.SERVER_DATA, { correlationId: 'no-such-stream', data: Buffer.from('x') });
            pair.slave.tunnel.ws.emit(EVENTS.SERVER_END, { correlationId: 'no-such-stream' });
            await sleep(200);
            assert.equal(pair.master.registry.stats().alive, 1);
        } finally {
            await pair.stop();
        }
    });
});

describe('ALLOW_INSECURE_OPEN_PROXY (D8)', () => {
    it('reports openProxy:true in /healthz and skips the password check', async () => {
        const pair = await startPair({ masterEnv: { ALLOW_INSECURE_OPEN_PROXY: 'true', PROXY_AUTH_USERS: '' } });
        const echo = await startEchoHttp();
        try {
            const health = JSON.parse((await getHealth(pair.healthPort)).text);
            assert.equal(health.openProxy, true);
            const ok = await proxyRequest(pair.masterPort, { username: 'anyone.sess-a', password: 'x', target: echo.url });
            assert.equal(ok.status, 200);
            const noHeader = await proxyRequest(pair.masterPort, { target: echo.url });
            assert.equal(noHeader.status, 407);
            assert.match(noHeader.body, /^auth-required: /);
        } finally {
            await echo.close();
            await pair.stop();
        }
    });

    it('is off by default', async () => {
        const pair = await startPair();
        try {
            assert.equal(JSON.parse((await getHealth(pair.healthPort)).text).openProxy, false);
        } finally {
            await pair.stop();
        }
    });
});

describe('TLS (D9)', () => {
    it('runs the tunnel over wss:// with a CA file and the proxy port over TLS', async () => {
        const pair = await startPair({ tls: true });
        const echo = await startEchoHttp();
        try {
            // The slave connected over wss://, so the tunnel is TLS.
            assert.equal(pair.master.registry.stats().alive, 1);
            assert.ok(pair.slave.config.PROXY_SERVER.startsWith('wss://'));

            // The proxy port speaks TLS: a plain-text client gets nothing useful, a TLS client is served.
            const body = await new Promise((resolve, reject) => {
                const socket = tls.connect({ host: '::1', port: pair.masterPort, ca: TEST_CERT });
                const chunks = [];
                socket.on('error', reject);
                socket.on('secureConnect', () => {
                    socket.write('GET ' + echo.url + ' HTTP/1.1\r\nHost: x\r\nProxy-Authorization: Basic ' +
                        Buffer.from(USER + ':' + PASS).toString('base64') + '\r\nConnection: close\r\n\r\n');
                });
                socket.on('data', (c) => chunks.push(c));
                socket.on('close', () => resolve(Buffer.concat(chunks).toString()));
            });
            assert.match(body, /^HTTP\/1\.1 200 OK/);
            assert.ok(body.endsWith(ECHO_BODY));
        } finally {
            await echo.close();
            await pair.stop();
        }
    });

    it('a slave without the CA does not trust the tunnel certificate and never registers', async () => {
        const pair = await startPair({ tls: true, slaves: [] });
        try {
            const slave = createSlave(mustParse('slave', {
                LOG_LEVEL: 'error', TUNNEL_SECRET, PROXY_SERVER: 'wss://[::1]:' + pair.tunnelPort, SLAVE_NAME: 'no-ca',
                SLAVE_ID: slaveIdFor(6), IPV6_MODE: 'list', IPV6_ADDRESSES: '::1', IPV6_EXCLUDE: 'fe80::/10',
                HEALTH_HOST: '::1', HEALTH_PORT: String(await freePort())
            }));
            await sleep(800);
            assert.equal(pair.master.registry.stats().total, 0);
            assert.equal(slave.tunnel.state.connected, false);
            slave.tunnel.stop();
            await slave.shutdown();
        } finally {
            await pair.stop();
        }
    });
});
