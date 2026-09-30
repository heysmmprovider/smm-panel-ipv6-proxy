'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const {
    USER, ECHO_BODY, waitFor, startPair, startEchoHttp, proxyRequest, mustParse, freePort, slaveIdFor, TUNNEL_SECRET
} = require('./helpers');
const { createSlave } = require('../../src/slave');

function getJson(port, path, method) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '::1', port, path, method: method || 'GET' }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
    });
}

describe('two slaves behind one master', () => {
    let pair;
    let echo;

    before(async () => {
        pair = await startPair({ slaves: [{ name: 'slave-a' }, { name: 'slave-b' }] });
        echo = await startEchoHttp();
    });

    after(async () => {
        await echo.close();
        await pair.stop();
    });

    const opened = () => pair.slaves.map((s) => s.egress.stats().opened);

    // Which slave carried this one request: the slave whose counter moved.
    async function slaveFor(username) {
        const before = opened();
        const res = await proxyRequest(pair.masterPort, { username, target: echo.url });
        assert.equal(res.status, 200, res.body);
        assert.equal(res.body, ECHO_BODY);
        const after = opened();
        const moved = after.map((n, i) => n - before[i]);
        assert.equal(moved.reduce((a, b) => a + b, 0), 1, 'exactly one slave must carry the request');
        return moved.indexOf(1);
    }

    it('/healthz reports both slaves and the summed addresses in the exact shape', async () => {
        const res = await getJson(pair.healthPort, '/healthz');
        assert.equal(res.status, 200);
        const body = JSON.parse(res.text);
        assert.deepEqual(Object.keys(body), [
            'role', 'status', 'uptimeSeconds', 'protocolVersion', 'slavesAlive', 'slavesTotal', 'addresses', 'streams', 'sessions', 'openProxy'
        ]);
        assert.equal(body.role, 'master');
        assert.equal(body.status, 'ok');
        assert.equal(body.protocolVersion, 2);
        assert.equal(body.slavesAlive, 2);
        assert.equal(body.slavesTotal, 2);
        assert.equal(body.addresses, 2);
        assert.equal(body.openProxy, false);
    });

    it('/healthz: GET / is 404 with an empty body, other methods are 405', async () => {
        const notFound = await getJson(pair.healthPort, '/');
        assert.equal(notFound.status, 404);
        assert.equal(notFound.text, '');
        const post = await getJson(pair.healthPort, '/healthz', 'POST');
        assert.equal(post.status, 405);
        assert.equal(post.text, '');
    });

    it('each slave reports its own /healthz in the exact shape', async () => {
        const slave = pair.slaves[0];
        const res = await getJson(slave.config.HEALTH_PORT, '/healthz');
        assert.equal(res.status, 200);
        const body = JSON.parse(res.text);
        assert.deepEqual(Object.keys(body), [
            'role', 'status', 'uptimeSeconds', 'protocolVersion', 'slaveId', 'slaveName', 'masterConnected', 'addresses', 'streams'
        ]);
        assert.equal(body.role, 'slave');
        assert.equal(body.slaveName, 'slave-a');
        assert.equal(body.slaveId, slaveIdFor(1));
        assert.equal(body.masterConnected, true);
        assert.equal(body.addresses, 1);
    });

    it('(a) 100 rotate requests reach both slaves', async () => {
        const before = opened();
        for (let i = 0; i < 100; i++) {
            const res = await proxyRequest(pair.masterPort, { username: USER + '.rotate', target: echo.url });
            assert.equal(res.status, 200);
        }
        const moved = opened().map((n, i) => n - before[i]);
        assert.equal(moved[0] + moved[1], 100);
        assert.ok(moved[0] > 0 && moved[1] > 0, 'both slaves must be used: ' + moved);
    });

    it('(b) the same sess- token stays on one slave for 10 requests', async () => {
        const first = await slaveFor(USER + '.sess-stay');
        for (let i = 0; i < 9; i++) assert.equal(await slaveFor(USER + '.sess-stay'), first);
    });

    it('(c) two different sess- tokens reach two different slaves across 20 token pairs', async () => {
        for (let i = 0; i < 20; i++) {
            const a = await slaveFor(USER + '.sess-pair' + i + 'a');
            const b = await slaveFor(USER + '.sess-pair' + i + 'b');
            assert.notEqual(a, b, 'pair ' + i);
        }
    });

    it('(d) rotate yields more than one distinct slave in 50 requests', async () => {
        const seen = new Set();
        for (let i = 0; i < 50; i++) seen.add(await slaveFor(USER + '.rotate'));
        assert.ok(seen.size > 1);
    });

    it('(e) srv-<name> never leaves that slave in 20 requests', async () => {
        for (let i = 0; i < 20; i++) assert.equal(await slaveFor(USER + '.srv-slave-b'), 1);
        for (let i = 0; i < 5; i++) assert.equal(await slaveFor(USER + '.srv-slave-a'), 0);
    });

    it('(e) srv- with an unknown name answers 503 slave-not-found', async () => {
        const res = await proxyRequest(pair.masterPort, { username: USER + '.srv-nobody', target: echo.url });
        assert.equal(res.status, 503);
        assert.match(res.body, /^slave-not-found: /);
    });

    it('(f) ip--1 pins the advertised address', async () => {
        const res = await proxyRequest(pair.masterPort, { username: USER + '.ip--1', target: echo.url });
        assert.equal(res.status, 200);
        assert.equal(res.body, ECHO_BODY);
    });

    it('a slave that reconnects with the same SLAVE_ID replaces the old registration (D22)', async () => {
        const dupConfig = mustParse('slave', {
            LOG_LEVEL: 'error', TUNNEL_SECRET, PROXY_SERVER: 'ws://[::1]:' + pair.tunnelPort, SLAVE_NAME: 'slave-a',
            SLAVE_ID: slaveIdFor(1), IPV6_MODE: 'list', IPV6_ADDRESSES: '::1', IPV6_EXCLUDE: 'fe80::/10',
            HEALTH_HOST: '::1', HEALTH_PORT: String(await freePort())
        });
        const replacement = createSlave(dupConfig);
        try {
            await replacement.start();
            await waitFor(() => pair.master.registry.get(slaveIdFor(1)) && pair.master.registry.get(slaveIdFor(1)).socket.connected && !pair.slaves[0].tunnel.ws.connected);
            assert.equal(pair.master.registry.stats().total, 2);
        } finally {
            await replacement.shutdown();
        }
    });
});

describe('slave loss and identity', () => {
    it('(g) a session on a killed slave succeeds on the other slave within one request', async () => {
        const pair = await startPair({ slaves: [{ name: 'slave-a' }, { name: 'slave-b' }] });
        const echo = await startEchoHttp();
        try {
            const opened = () => pair.slaves.map((s) => s.egress.stats().opened);
            const before = opened();
            let res = await proxyRequest(pair.masterPort, { username: USER + '.sess-survivor', target: echo.url });
            assert.equal(res.status, 200);
            const home = opened().map((n, i) => n - before[i]).indexOf(1);
            pair.slaves[home].tunnel.stop();
            await waitFor(() => pair.master.registry.stats().total === 1);

            const other = 1 - home;
            const beforeAgain = opened();
            res = await proxyRequest(pair.masterPort, { username: USER + '.sess-survivor', target: echo.url });
            assert.equal(res.status, 200);
            assert.equal(res.body, ECHO_BODY);
            assert.equal(opened()[other] - beforeAgain[other], 1);
        } finally {
            await echo.close();
            await pair.stop();
        }
    });

    it('two slaves that share a SLAVE_NAME both stay registered (D22)', async () => {
        const pair = await startPair({ slaves: [{ name: 'same-name' }, { name: 'same-name' }] });
        try {
            assert.equal(pair.master.registry.stats().alive, 2);
            const ids = pair.master.registry.aliveSlaves().map((s) => s.slaveId);
            assert.deepEqual(ids, [slaveIdFor(1), slaveIdFor(2)]);
        } finally {
            await pair.stop();
        }
    });

    it('re-advertises addresses after a reconnect and when the list changes', async () => {
        const os = require('os');
        const realInterfaces = os.networkInterfaces;
        const iface = (address) => ({ address, netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false, mac: '00:00:00:00:00:00', scopeid: 0, cidr: address + '/64' });
        os.networkInterfaces = () => ({ eth0: [iface('2a13:3380::2')], lo: [Object.assign(iface('::1'), { internal: true })] });
        let pair;
        try {
            pair = await startPair({ slaveEnv: { IPV6_MODE: 'auto' } });
            assert.deepEqual(pair.master.registry.addresses(slaveIdFor(1)), ['2a13:3380:0:0:0:0:0:2']);
            assert.equal(pair.master.registry.get(slaveIdFor(1)).ips[0].prefix, '2a13:3380:0:0:0:0:0:2/64');
            assert.equal(pair.master.registry.get(slaveIdFor(1)).ips[0].iface, 'eth0');

            // The list changes: the slave tells the master right away.
            os.networkInterfaces = () => ({ eth0: [iface('2a13:3380::3'), iface('2a13:3380::2')] });
            pair.slave.discovery.rescan();
            await waitFor(() => pair.master.registry.addresses(slaveIdFor(1)).length === 2);
            assert.deepEqual(pair.master.registry.addresses(slaveIdFor(1)), ['2a13:3380:0:0:0:0:0:2', '2a13:3380:0:0:0:0:0:3']);

            // A reconnect clears the master's view; the hello and the ips update restore it.
            pair.slave.tunnel.ws.disconnect();
            await waitFor(() => pair.master.registry.stats().total === 0);
            pair.slave.tunnel.ws.connect();
            await waitFor(() => pair.master.registry.stats().alive === 1);
            assert.equal(pair.master.registry.addresses(slaveIdFor(1)).length, 2);
        } finally {
            os.networkInterfaces = realInterfaces;
            if (pair) await pair.stop();
        }
    });
});
