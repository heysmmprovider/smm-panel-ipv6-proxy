'use strict';

const net = require('net');
const http = require('http');
const https = require('https');
const tls = require('tls');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');
const { parse } = require('../../src/shared/config');
const { createMaster } = require('../../src/master');
const { createSlave } = require('../../src/slave');

// Self-signed certificate for CN=localhost, SAN localhost / ::1 / 127.0.0.1, valid until 2126. Test use only.
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBrjCCAVSgAwIBAgIUUzqCISd6gr1IbjirdIXLmmAMVUYwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MDkzMDAwNTYyOVoYDzIxMjYwOTA2
MDA1NjI5WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAAR/7NmOGMRgU1Jk4KeiRpX+5oh6vJuAdV333xbtGOOxXRD9dgfPFBKH
w8KMqlWuC7cboEcJVQMoRDg/DDmRGbTLo4GBMH8wHQYDVR0OBBYEFOvK4bUeggqb
8jvzGN2uOuQSscknMB8GA1UdIwQYMBaAFOvK4bUeggqb8jvzGN2uOuQSscknMA8G
A1UdEwEB/wQFMAMBAf8wLAYDVR0RBCUwI4IJbG9jYWxob3N0hxAAAAAAAAAAAAAA
AAAAAAABhwR/AAABMAoGCCqGSM49BAMCA0gAMEUCIQCieYbPXpBPFoFLhUl1UhjU
bZZRIZkhEvllKtlQOJ8nFgIgKIVzgSpWAc2iJDnQPUqM+qQnReSwx0Q+nvT4F6g7
CdA=
-----END CERTIFICATE-----
`;
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg09fR5pK+14pDLja2
ArdrJOWJhQ7G0uRF77IykDrhu2ihRANCAAR/7NmOGMRgU1Jk4KeiRpX+5oh6vJuA
dV333xbtGOOxXRD9dgfPFBKHw8KMqlWuC7cboEcJVQMoRDg/DDmRGbTL
-----END PRIVATE KEY-----
`;

const TUNNEL_SECRET = 'test-tunnel-secret-0123456789';
const USER = 'john';
const PASS = 'test-password-1';
const ECHO_BODY = 'echo-ok';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs, intervalMs) {
    const limit = Date.now() + (timeoutMs || 5000);
    while (Date.now() < limit) {
        if (await fn()) return;
        await sleep(intervalMs || 20);
    }
    throw new Error('waitFor timed out');
}

function freePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '::1', () => {
            const port = server.address().port;
            server.close(() => resolve(port));
        });
    });
}

function slaveIdFor(n) {
    return '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
}

function mustParse(role, env) {
    const result = parse(role, env);
    assert.equal(result.ok, true, result.error);
    return result.config;
}

// startPair({ slaves:[{ name, addresses }], masterEnv, slaveEnv })
//   -> { master, slave, slaves, masterPort, tunnelPort, healthPort, stop() }
async function startPair(opts) {
    const options = opts || {};
    const slaveSpecs = options.slaves || [{ name: 'slave-1' }];
    const proxyPort = await freePort();
    const tunnelPort = await freePort();
    const healthPort = await freePort();

    // opts.tls: TLS on the proxy port and on the tunnel (wss://), with the test certificate as the CA.
    let tlsEnv = {};
    let tlsDir = null;
    if (options.tls) {
        tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smm-proxy-test-'));
        fs.writeFileSync(path.join(tlsDir, 'cert.pem'), TEST_CERT);
        fs.writeFileSync(path.join(tlsDir, 'key.pem'), TEST_KEY);
        tlsEnv = {
            TLS_CERT_FILE: path.join(tlsDir, 'cert.pem'),
            TLS_KEY_FILE: path.join(tlsDir, 'key.pem'),
            TUNNEL_TLS_CERT_FILE: path.join(tlsDir, 'cert.pem'),
            TUNNEL_TLS_KEY_FILE: path.join(tlsDir, 'key.pem')
        };
    }

    const masterConfig = mustParse('master', Object.assign({
        LOG_LEVEL: 'error',
        TUNNEL_SECRET,
        PROXY_AUTH_USERS: USER + ':' + PASS,
        PROXY_HOST: '::1',
        PROXY_PORT: String(proxyPort),
        WS_HOST: '::1',
        WS_PORT: String(tunnelPort),
        HEALTH_HOST: '::1',
        HEALTH_PORT: String(healthPort)
    }, tlsEnv, options.masterEnv || {}));
    const master = createMaster(masterConfig);
    await master.start();

    const slaves = [];
    for (let i = 0; i < slaveSpecs.length; i++) {
        const spec = slaveSpecs[i];
        const slaveConfig = mustParse('slave', Object.assign({
            LOG_LEVEL: 'error',
            TUNNEL_SECRET,
            PROXY_SERVER: (options.tls ? 'wss://[::1]:' : 'ws://[::1]:') + tunnelPort,
            SLAVE_NAME: spec.name,
            SLAVE_ID: slaveIdFor(i + 1),
            IPV6_MODE: 'list',
            IPV6_ADDRESSES: spec.addresses || '::1',
            IPV6_EXCLUDE: 'fe80::/10',
            HEALTH_HOST: '::1',
            HEALTH_PORT: String(await freePort())
        }, options.tls ? { TUNNEL_TLS_CA_FILE: path.join(tlsDir, 'cert.pem') } : {}, options.slaveEnv || {}));
        const slave = createSlave(slaveConfig);
        await slave.start();
        slaves.push(slave);
    }
    await waitFor(() => master.registry.stats().alive === slaves.length, 8000);

    async function stop() {
        master.streamBridge.destroyAll();
        for (const slave of slaves) slave.egress.closeAll();
        await Promise.all(slaves.map((s) => s.shutdown()));
        await master.shutdown();
        if (tlsDir) fs.rmSync(tlsDir, { recursive: true, force: true });
    }

    return { master, slave: slaves[0], slaves, masterPort: proxyPort, tunnelPort, healthPort, stop };
}

// Local HTTP server on ::1 answering every request with ECHO_BODY; records what it saw.
function startEchoHttp(handlerOptions) {
    const requests = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
            res.end((handlerOptions && handlerOptions.body) || ECHO_BODY);
        });
    });
    return new Promise((resolve) => {
        server.listen(0, '::1', () => {
            const port = server.address().port;
            resolve({
                port,
                requests,
                url: 'http://[::1]:' + port + '/',
                close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections(); })
            });
        });
    });
}

function startEchoHttps() {
    const requests = [];
    const server = https.createServer({ cert: TEST_CERT, key: TEST_KEY }, (req, res) => {
        requests.push({ method: req.method, url: req.url, headers: req.headers });
        res.end(ECHO_BODY);
    });
    return new Promise((resolve) => {
        server.listen(0, '::1', () => {
            const port = server.address().port;
            resolve({
                port,
                requests,
                close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections(); })
            });
        });
    });
}

// A raw TCP server on ::1. onSocket(socket) decides what to do with each connection.
function startTcpServer(onSocket) {
    const sockets = new Set();
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        onSocket(socket);
    });
    return new Promise((resolve) => {
        server.listen(0, '::1', () => {
            resolve({
                port: server.address().port,
                sockets,
                close: () => new Promise((done) => {
                    for (const s of sockets) s.destroy();
                    server.close(() => done());
                })
            });
        });
    });
}

function basicHeader(username, password) {
    return 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
}

function parseResponse(raw) {
    const text = raw.toString('latin1');
    const end = text.indexOf('\r\n\r\n');
    const headText = end === -1 ? text : text.slice(0, end);
    const body = end === -1 ? '' : raw.subarray(end + 4).toString('utf8');
    const lines = headText.split('\r\n');
    const status = Number((/^HTTP\/1\.[01] (\d{3})/.exec(lines[0]) || [])[1]);
    const headers = {};
    for (const line of lines.slice(1)) {
        const colon = line.indexOf(':');
        if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
    return { status, statusLine: lines[0], headers, body, raw: text };
}

// Sends the writes (each { data, delayMs }) over one connection and returns the whole response.
function rawRequest(port, writes, opts) {
    const options = opts || {};
    return new Promise((resolve, reject) => {
        const socket = net.connect({ port, host: options.host || '::1' });
        const chunks = [];
        const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error('rawRequest timed out'));
        }, options.timeoutMs || 8000);
        socket.on('data', (c) => chunks.push(c));
        socket.on('error', (e) => {
            if (chunks.length === 0) {
                clearTimeout(timer);
                reject(e);
            }
        });
        socket.on('close', () => {
            clearTimeout(timer);
            resolve(parseResponse(Buffer.concat(chunks)));
        });
        socket.on('connect', async () => {
            for (const w of writes) {
                if (w.delayMs) await sleep(w.delayMs);
                socket.write(w.data);
            }
        });
    });
}

// A proxy-absolute-form request. Resolves with { status, headers, body, raw }.
function proxyRequest(port, opts) {
    const o = opts || {};
    const method = o.method || 'GET';
    const target = o.target;
    const url = new URL(target);
    const body = o.body === undefined ? '' : o.body;
    const lines = [method + ' ' + target + ' HTTP/1.1', 'Host: ' + url.host];
    if (o.username !== undefined) lines.push('Proxy-Authorization: ' + basicHeader(o.username, o.password === undefined ? PASS : o.password));
    if (o.authHeader) lines.push('Proxy-Authorization: ' + o.authHeader);
    lines.push('Proxy-Connection: keep-alive');
    for (const [k, v] of Object.entries(o.headers || {})) lines.push(k + ': ' + v);
    if (body !== '') lines.push('Content-Length: ' + Buffer.byteLength(body));
    lines.push('Connection: close');
    const head = lines.join('\r\n') + '\r\n\r\n';
    const writes = o.splitHeadAt
        ? [{ data: head.slice(0, o.splitHeadAt) }, { data: head.slice(o.splitHeadAt) + body, delayMs: o.splitDelayMs || 50 }]
        : (o.bodyDelayMs ? [{ data: head }, { data: body, delayMs: o.bodyDelayMs }] : [{ data: head + body }]);
    return rawRequest(port, writes, o);
}

// CONNECT tunnel: resolves with { status, headers, socket } once the proxy answered.
function connectTunnel(port, opts) {
    const o = opts || {};
    return new Promise((resolve, reject) => {
        const socket = net.connect({ port, host: o.host || '::1' });
        let buf = Buffer.alloc(0);
        const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error('connectTunnel timed out'));
        }, o.timeoutMs || 8000);
        socket.on('error', reject);
        const onData = (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            const end = buf.indexOf('\r\n\r\n');
            if (end === -1) return;
            clearTimeout(timer);
            socket.removeListener('data', onData);
            socket.removeListener('error', reject);
            const parsed = parseResponse(buf);
            resolve({ status: parsed.status, statusLine: parsed.statusLine, headers: parsed.headers, body: parsed.body, socket, leftover: buf.subarray(end + 4) });
        };
        socket.on('data', onData);
        socket.on('connect', () => {
            const lines = ['CONNECT ' + o.target + ' HTTP/1.1', 'Host: ' + o.target];
            if (o.username !== undefined) lines.push('Proxy-Authorization: ' + basicHeader(o.username, o.password === undefined ? PASS : o.password));
            socket.write(lines.join('\r\n') + '\r\n\r\n');
        });
    });
}

// HTTPS GET through an established tunnel socket, verifying the test certificate.
function httpsOverTunnel(socket) {
    return new Promise((resolve, reject) => {
        const secure = tls.connect({ socket, servername: 'localhost', ca: TEST_CERT });
        const chunks = [];
        secure.on('error', reject);
        secure.on('secureConnect', () => secure.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'));
        secure.on('data', (c) => chunks.push(c));
        secure.on('end', () => resolve(parseResponse(Buffer.concat(chunks))));
    });
}

module.exports = {
    TEST_CERT, TEST_KEY, TUNNEL_SECRET, USER, PASS, ECHO_BODY,
    sleep, waitFor, freePort, slaveIdFor, mustParse, startPair,
    startEchoHttp, startEchoHttps, startTcpServer,
    basicHeader, parseResponse, rawRequest, proxyRequest, connectTunnel, httpsOverTunnel
};
