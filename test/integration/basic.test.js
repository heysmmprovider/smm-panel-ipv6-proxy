'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
    USER, ECHO_BODY, startPair, startEchoHttp, startEchoHttps,
    proxyRequest, rawRequest, connectTunnel, httpsOverTunnel
} = require('./helpers');

describe('basic proxying', () => {
    let pair;
    let http;
    let https;

    before(async () => {
        pair = await startPair();
        http = await startEchoHttp();
        https = await startEchoHttps();
    });

    after(async () => {
        await http.close();
        await https.close();
        await pair.stop();
    });

    it('proxies plain HTTP master -> slave -> echo and returns the exact body', async () => {
        const res = await proxyRequest(pair.masterPort, { username: USER, target: http.url });
        assert.equal(res.status, 200);
        assert.equal(res.body, ECHO_BODY);
    });

    it('proxies HTTP to a non-80 port (B4)', async () => {
        assert.notEqual(http.port, 80);
        const res = await proxyRequest(pair.masterPort, { username: USER, target: 'http://[::1]:' + http.port + '/path?q=1' });
        assert.equal(res.status, 200);
        assert.equal(http.requests[http.requests.length - 1].url, 'http://[::1]:' + http.port + '/path?q=1');
    });

    it('CONNECT to the HTTPS echo returns 200 Connection established, a valid TLS handshake and the exact body (B4)', async () => {
        const tunnel = await connectTunnel(pair.masterPort, { username: USER, target: '[::1]:' + https.port });
        assert.equal(tunnel.status, 200);
        assert.equal(tunnel.statusLine, 'HTTP/1.1 200 Connection established');
        const res = await httpsOverTunnel(tunnel.socket);
        assert.equal(res.status, 200);
        assert.equal(res.body, ECHO_BODY);
    });

    it('accepts a request head split across two TCP writes (B5)', async () => {
        const target = http.url;
        const res = await proxyRequest(pair.masterPort, { username: USER, target, splitHeadAt: 20, splitDelayMs: 50 });
        assert.equal(res.status, 200);
        assert.equal(res.body, ECHO_BODY);
    });

    it('delivers a body that arrives after the head, in order (B3)', async () => {
        const before = http.requests.length;
        const res = await proxyRequest(pair.masterPort, {
            username: USER, target: http.url, method: 'POST', body: 'payload-body-123', bodyDelayMs: 50
        });
        assert.equal(res.status, 200);
        const seen = http.requests[before];
        assert.equal(seen.method, 'POST');
        assert.equal(seen.body, 'payload-body-123');
    });

    it('never forwards Proxy-Authorization or Proxy-Connection to the target (B17)', async () => {
        const before = http.requests.length;
        const res = await proxyRequest(pair.masterPort, { username: USER, target: http.url, headers: { 'X-Keep': 'yes' } });
        assert.equal(res.status, 200);
        const seen = http.requests[before];
        assert.equal(seen.headers['proxy-authorization'], undefined);
        assert.equal(seen.headers['proxy-connection'], undefined);
        assert.equal(seen.headers['x-keep'], 'yes');
        for (const r of http.requests) assert.equal(r.headers['proxy-authorization'], undefined);
    });

    it('answers a missing head terminator with 431 once the head is over 64 KiB', async () => {
        const res = await rawRequest(pair.masterPort, [{ data: 'GET http://[::1]:1/ HTTP/1.1\r\nX-Pad: ' + 'a'.repeat(70000) }]);
        assert.equal(res.status, 431);
        assert.match(res.body, /^head-too-large: /);
    });

    it('answers a garbage request line with 400 bad-request', async () => {
        const res = await rawRequest(pair.masterPort, [{ data: 'HELLO there\r\n\r\n' }]);
        assert.equal(res.status, 400);
        assert.match(res.body, /^bad-request: /);
    });

    it('writes the byte-exact 503 response for an address that no slave advertises', async () => {
        const res = await proxyRequest(pair.masterPort, { username: USER + '.ip-2a13-3380--1', target: http.url });
        const body = 'address-not-in-pool: requested address is not advertised by any slave';
        assert.equal(res.raw, 'HTTP/1.1 503 Service Unavailable\r\n' +
            'Content-Type: text/plain; charset=utf-8\r\n' +
            'Content-Length: ' + Buffer.byteLength(body) + '\r\n' +
            'Connection: close\r\n\r\n' + body);
    });
});
