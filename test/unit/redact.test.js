'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const httpParser = require('http-string-parser');
const { createLogger, redact, redactHeaders } = require('../../src/shared/logger');
const { parse, redactConfig } = require('../../src/shared/config');

const AUTH_B64 = 'am9objpodHRlcjI=';
const PASSWORD = 'never-print-this-pw';
const SECRET = 'never-print-this-tunnel-secret';

function capture(level, json) {
    const lines = [];
    const logger = createLogger('master', { level, json, sink: (line) => lines.push(line) });
    return { logger, lines };
}

describe('redact helpers', () => {
    it('redact() always returns [redacted]', () => {
        assert.equal(redact('anything'), '[redacted]');
        assert.equal(redact(), '[redacted]');
    });

    it('redactHeaders lowercases keys and hides the sensitive ones', () => {
        const out = redactHeaders({
            'Proxy-Authorization': 'Basic ' + AUTH_B64, Authorization: 'x', Cookie: 'c=1', 'Set-Cookie': 's=1', 'X-Api-Key': 'k', Host: 'example.com'
        });
        assert.deepEqual(out, {
            'proxy-authorization': '[redacted]', authorization: '[redacted]', cookie: '[redacted]',
            'set-cookie': '[redacted]', 'x-api-key': '[redacted]', host: 'example.com'
        });
    });
});

for (const level of ['error', 'warn', 'info', 'debug']) {
    for (const json of [false, true]) {
        describe('logging at LOG_LEVEL=' + level + (json ? ' (json)' : ''), () => {
            it('never prints credentials, passwords or the tunnel secret', () => {
                const { logger, lines } = capture(level, json);

                const head = 'GET http://a/ HTTP/1.1\r\nHost: a\r\nProxy-Authorization: Basic ' + AUTH_B64 + '\r\n\r\n';
                const parsed = httpParser.parseRequest(head);
                logger.error('request head', { headers: redactHeaders(parsed.headers) });
                logger.warn('request head', { headers: parsed.headers });
                logger.info('request head', { headers: parsed.headers });
                logger.debug('request head', { headers: parsed.headers });

                const config = parse('master', { TUNNEL_SECRET: SECRET, PROXY_AUTH_USERS: 'john:' + PASSWORD }).config;
                logger.error('config', { config: redactConfig(config) });
                logger.warn('config', { config });
                logger.info('config', { config });
                logger.debug('config', { config });

                const hello = { protocolVersion: 2, slaveId: 'id', slaveName: 'n', secret: SECRET, ips: [] };
                logger.error('slave:hello', hello);
                logger.warn('slave:hello', { payload: hello });
                logger.info('slave:hello', { payload: hello });
                logger.debug('slave:hello', { payload: hello });

                const output = lines.join('\n');
                for (const forbidden of [AUTH_B64, PASSWORD, SECRET, 'hunter2']) {
                    assert.ok(!output.includes(forbidden), 'log output contains ' + forbidden);
                }
                assert.ok(output.includes('[redacted]') || lines.length === 0);
            });
        });
    }
}

describe('log format', () => {
    it('text format: ISO time, [role], padded level, message, key=value', () => {
        const { logger, lines } = capture('info', false);
        logger.info('hello world', { port: 8080, name: 'a b' });
        assert.match(lines[0], /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \[master\] INFO  hello world port=8080 name="a b"$/);
    });

    it('json format: ts, role, level, msg, then context in insertion order', () => {
        const { logger, lines } = capture('info', true);
        logger.warn('slow', { b: 1, a: 2 });
        const obj = JSON.parse(lines[0]);
        assert.deepEqual(Object.keys(obj), ['ts', 'role', 'level', 'msg', 'b', 'a']);
        assert.equal(obj.role, 'master');
        assert.equal(obj.msg, 'slow');
    });

    it('gates by level', () => {
        const { logger, lines } = capture('warn', false);
        logger.debug('d');
        logger.info('i');
        logger.warn('w');
        logger.error('e');
        assert.equal(lines.length, 2);
    });
});
