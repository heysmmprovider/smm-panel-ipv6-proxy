'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
    parseHead, parseAuthority, parseAbsoluteTarget, rewriteHead
} = require('../../src/master/proxyServer');

const buf = (text) => Buffer.from(text, 'latin1');

describe('parseHead', () => {
    it('parses a complete CONNECT head', () => {
        const r = parseHead(buf('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: Basic abc\r\n\r\n'));
        assert.equal(r.ok, true);
        assert.equal(r.method, 'CONNECT');
        assert.equal(r.uri, 'example.com:443');
        assert.equal(r.headers['Proxy-Authorization'], 'Basic abc');
        assert.equal(r.rest.length, 0);
    });

    it('reports an incomplete head until CRLFCRLF arrives', () => {
        assert.deepEqual(parseHead(buf('GET http://a/ HTTP/1.1\r\nHost: a\r\n')), { incomplete: true });
        assert.deepEqual(parseHead(buf('GET http://a/ HTTP/1.1\r\nHost: a\r\n\r')), { incomplete: true });
    });

    it('finds the terminator across the whole buffer, not only the last chunk (B5)', () => {
        const whole = buf('GET http://a/ HTTP/1.1\r\nHost: a\r\n\r\n');
        for (let split = 1; split < whole.length; split++) {
            const first = whole.subarray(0, split);
            const joined = Buffer.concat([first, whole.subarray(split)]);
            assert.equal(parseHead(first).incomplete, true, 'split ' + split);
            assert.equal(parseHead(joined).ok, true);
        }
    });

    it('keeps bytes after CRLFCRLF as rest, not part of the head', () => {
        const r = parseHead(buf('POST http://a/ HTTP/1.1\r\nContent-Length: 4\r\n\r\nBODY'));
        assert.equal(r.ok, true);
        assert.equal(r.head.toString('latin1'), 'POST http://a/ HTTP/1.1\r\nContent-Length: 4\r\n\r\n');
        assert.equal(r.rest.toString(), 'BODY');
    });

    it('answers head-too-large once 64 KiB pass without a terminator (B18)', () => {
        const r = parseHead(buf('GET http://a/ HTTP/1.1\r\nX: ' + 'a'.repeat(65536)));
        assert.deepEqual(r, { ok: false, code: 'head-too-large' });
    });

    it('answers head-too-large when the terminator sits beyond 64 KiB', () => {
        const r = parseHead(buf('GET http://a/ HTTP/1.1\r\nX: ' + 'a'.repeat(65540) + '\r\n\r\n'));
        assert.deepEqual(r, { ok: false, code: 'head-too-large' });
    });

    it('accepts a head of exactly 64 KiB', () => {
        const start = 'GET http://a/ HTTP/1.1\r\nX: ';
        const filler = 'a'.repeat(65536 - start.length - 4);
        const r = parseHead(buf(start + filler + '\r\n\r\n'));
        assert.equal(r.ok, true);
        assert.equal(r.head.length, 65536);
    });

    it('answers bad-request for methods outside the allowed set', () => {
        assert.deepEqual(parseHead(buf('HELLO x HTTP/1.1\r\n\r\n')), { ok: false, code: 'bad-request' });
        assert.deepEqual(parseHead(buf('get http://a/ HTTP/1.1\r\n\r\n')), { ok: false, code: 'bad-request' });
        assert.deepEqual(parseHead(buf('\x16\x03\x01\x02\x00\x01\x00\x01\xfc\r\n\r\n')), { ok: false, code: 'bad-request' });
        for (const method of ['CONNECT', 'GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS', 'PATCH']) {
            assert.equal(parseHead(buf(method + ' http://a/ HTTP/1.1\r\n\r\n')).ok, true, method);
        }
    });
});

describe('parseAuthority (CONNECT)', () => {
    it('host:port', () => assert.deepEqual(parseAuthority('example.com:8443'), { ok: true, host: 'example.com', port: 8443 }));
    it('defaults the port to 443', () => assert.deepEqual(parseAuthority('example.com'), { ok: true, host: 'example.com', port: 443 }));
    it('bracketed IPv6 with port', () => assert.deepEqual(parseAuthority('[2a13:3380::1]:8443'), { ok: true, host: '2a13:3380::1', port: 8443 }));
    it('bracketed IPv6 without port', () => assert.deepEqual(parseAuthority('[::1]'), { ok: true, host: '::1', port: 443 }));
    it('rejects bad ports and empty hosts', () => {
        for (const bad of ['example.com:0', 'example.com:65536', 'example.com:abc', 'example.com:', ':443', '', '[::1]x', '[::1]:99999', 'a]:1']) {
            assert.equal(parseAuthority(bad).ok, false, bad);
        }
    });
});

describe('parseAbsoluteTarget (plain HTTP)', () => {
    it('uses hostname without the port', () => {
        assert.deepEqual(parseAbsoluteTarget('http://example.com:8080/a?b=1'), { ok: true, host: 'example.com', port: 8080 });
    });
    it('defaults the port to 80', () => {
        assert.deepEqual(parseAbsoluteTarget('http://example.com/'), { ok: true, host: 'example.com', port: 80 });
    });
    it('strips the brackets of an IPv6 literal', () => {
        assert.deepEqual(parseAbsoluteTarget('http://[::1]:9000/'), { ok: true, host: '::1', port: 9000 });
    });
    it('rejects origin-form, garbage and non-http schemes', () => {
        for (const bad of ['/path', 'nonsense', undefined, 'https://example.com/', 'ftp://example.com/']) {
            assert.equal(parseAbsoluteTarget(bad).ok, false, String(bad));
        }
    });
});

describe('rewriteHead (B17)', () => {
    it('removes Proxy-Authorization and Proxy-Connection, keeping order and the request line', () => {
        const head = 'GET http://a/x HTTP/1.1\r\nHost: a\r\nproxy-authorization: Basic am9objpwdw==\r\nAccept: */*\r\nProxy-Connection: keep-alive\r\nX-Last: 1\r\n\r\n';
        assert.equal(rewriteHead(buf(head)).toString('latin1'), 'GET http://a/x HTTP/1.1\r\nHost: a\r\nAccept: */*\r\nX-Last: 1\r\n\r\n');
    });

    it('leaves Content-Length untouched', () => {
        const head = 'POST http://a/ HTTP/1.1\r\nContent-Length: 12\r\nProxy-Authorization: Basic x\r\n\r\n';
        assert.equal(rewriteHead(buf(head)).toString('latin1'), 'POST http://a/ HTTP/1.1\r\nContent-Length: 12\r\n\r\n');
    });

    it('is the identity when there is nothing to remove', () => {
        const head = 'GET http://a/ HTTP/1.1\r\nHost: a\r\nX-Proxy-Authorization-Like: 1\r\n\r\n';
        assert.equal(rewriteHead(buf(head)).toString('latin1'), head);
    });

    it('drops folded continuation lines of a removed header', () => {
        const head = 'GET http://a/ HTTP/1.1\r\nProxy-Authorization: Basic aaa\r\n bbb\r\nHost: a\r\n\r\n';
        assert.equal(rewriteHead(buf(head)).toString('latin1'), 'GET http://a/ HTTP/1.1\r\nHost: a\r\n\r\n');
    });
});
