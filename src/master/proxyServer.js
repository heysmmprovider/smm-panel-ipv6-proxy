'use strict';

const fs = require('fs');
const net = require('net');
const tls = require('tls');
const httpParser = require('http-string-parser');
const { EVENTS } = require('../shared/protocol');
const { CODES, httpStatus, describe } = require('../shared/errors');
const { CONSTANTS, ACCOUNT_RE } = require('../shared/config');
const ipv6 = require('../shared/ipv6');

const METHODS = ['CONNECT', 'GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS', 'PATCH'];
const TOKEN_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SLAVE_NAME_MODE_RE = /^[A-Za-z0-9._-]{1,128}$/;

const REASONS = {
    400: 'Bad Request',
    407: 'Proxy Authentication Required',
    408: 'Request Timeout',
    431: 'Request Header Fields Too Large',
    500: 'Internal Server Error',
    502: 'Bad Gateway',
    503: 'Service Unavailable'
};

// Removes control characters so a message can never break out of a header or body line.
function clean(text) {
    return String(text).replace(/[\x00-\x1f\x7f]/g, ' ');
}

// Writes the byte-exact HTTP error response for a code, then end() and destroy().
function writeErrorResponse(tcpSocket, code, message) {
    if (tcpSocket.destroyed || !tcpSocket.writable) {
        tcpSocket.destroy();
        return;
    }
    const status = httpStatus(code) || 502;
    const text = clean(message || describe(code));
    const body = clean(code) + ': ' + text;
    const length = Buffer.byteLength(body, 'utf8');

    let head = 'HTTP/1.1 ' + status + ' ' + REASONS[status] + '\r\n';
    if (status === 503 && code === CODES.CAPACITY_EXCEEDED) head += 'Retry-After: 5\r\n';
    if (status === 400) head += 'Proxy-Authenticate: Basic realm="smm-proxy"\r\n';
    if (status === 407) head += 'Proxy-Authenticate: Basic realm="' + text.replace(/"/g, "'") + '"\r\n';
    head += 'Content-Type: text/plain; charset=utf-8\r\n';
    head += 'Content-Length: ' + length + '\r\n';
    head += 'Connection: close\r\n\r\n';

    tcpSocket.on('error', () => {});
    tcpSocket.end(head + body, () => tcpSocket.destroy());
}

// ---- request head parsing ----

function findHeadEnd(buf) {
    const index = buf.indexOf('\r\n\r\n');
    return index === -1 ? -1 : index + 4;
}

// parseHead(buffer) ->
//   { incomplete:true }                                    head not finished yet
//   { ok:false, code }                                     head-too-large | bad-request
//   { ok:true, method, uri, headers, head, rest }          head = up to and including CRLFCRLF
function parseHead(buf) {
    const end = findHeadEnd(buf);
    if (end === -1) {
        if (buf.length > CONSTANTS.MAX_REQUEST_HEAD_BYTES) return { ok: false, code: CODES.HEAD_TOO_LARGE };
        return { incomplete: true };
    }
    if (end > CONSTANTS.MAX_REQUEST_HEAD_BYTES) return { ok: false, code: CODES.HEAD_TOO_LARGE };
    const head = buf.subarray(0, end);
    const rest = buf.subarray(end);
    const parsed = httpParser.parseRequest(head.toString('latin1'));
    if (!parsed.method || !METHODS.includes(parsed.method)) return { ok: false, code: CODES.BAD_REQUEST };
    return { ok: true, method: parsed.method, uri: parsed.uri, headers: parsed.headers || {}, head, rest };
}

function headerValue(headers, name) {
    const wanted = name.toLowerCase();
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === wanted) return headers[key];
    }
    return undefined;
}

// Removes Proxy-Authorization and Proxy-Connection lines, keeping everything else byte for byte (fixes B17).
function rewriteHead(head) {
    const lines = head.toString('latin1').split('\r\n');
    const out = [];
    let skipping = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (i === 0) {
            out.push(line);
        } else if (line === '') {
            skipping = false;
            out.push(line);
        } else if (line[0] === ' ' || line[0] === '\t') {
            if (!skipping) out.push(line);
        } else {
            const colon = line.indexOf(':');
            const name = colon === -1 ? '' : line.slice(0, colon).trim().toLowerCase();
            skipping = name === 'proxy-authorization' || name === 'proxy-connection';
            if (!skipping) out.push(line);
        }
    }
    return Buffer.from(out.join('\r\n'), 'latin1');
}

function checkPort(text) {
    if (!/^\d{1,5}$/.test(text)) return null;
    const port = Number(text);
    return port >= 1 && port <= 65535 ? port : null;
}

// CONNECT authority-form "host:port", "host" or "[v6]:port" -> { ok, host, port }
function parseAuthority(uri) {
    if (typeof uri !== 'string' || uri === '') return { ok: false };
    let host;
    let portText = null;
    const close = uri.lastIndexOf(']');
    if (close !== -1) {
        if (uri[0] !== '[') return { ok: false };
        host = uri.slice(1, close);
        const after = uri.slice(close + 1);
        if (after !== '') {
            if (after[0] !== ':') return { ok: false };
            portText = after.slice(1);
        }
    } else {
        const colon = uri.lastIndexOf(':');
        if (colon === -1) {
            host = uri;
        } else {
            host = uri.slice(0, colon);
            portText = uri.slice(colon + 1);
        }
    }
    if (host === '') return { ok: false };
    let port = 443;
    if (portText !== null) {
        port = checkPort(portText);
        if (port === null) return { ok: false };
    }
    return { ok: true, host, port };
}

// Absolute-form request target of a plain HTTP request -> { ok, host, port }
function parseAbsoluteTarget(uri) {
    let url;
    try {
        url = new URL(uri);
    } catch (e) {
        return { ok: false };
    }
    if (url.protocol !== 'http:') return { ok: false };
    let host = url.hostname;
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    if (host === '') return { ok: false };
    return { ok: true, host, port: url.port ? Number(url.port) : 80 };
}

// ---- username selector (ACCOUNT[.MODE]) ----

function selectorFail(message) {
    return { ok: false, code: CODES.SELECTOR_INVALID, message };
}

// parseSelector(username) ->
//   { ok:true, account, mode:'sess'|'rotate'|'srv'|'ip', token?, slaveName?, pinnedAddress? }
//   | { ok:false, code:'selector-invalid', message }
function parseSelector(username) {
    const text = typeof username === 'string' ? username : '';
    const dot = text.indexOf('.');
    const account = dot === -1 ? text : text.slice(0, dot);
    if (account.length < 1 || account.length > 64) return selectorFail('account length');
    if (!ACCOUNT_RE.test(account)) return selectorFail('account charset');
    if (dot === -1) return { ok: true, account, mode: 'sess' };

    const mode = text.slice(dot + 1);
    if (mode === 'rotate') return { ok: true, account, mode: 'rotate' };
    if (mode.startsWith('sess-')) {
        const token = mode.slice(5);
        if (!TOKEN_RE.test(token)) return selectorFail('bad session token');
        return { ok: true, account, mode: 'sess', token };
    }
    if (mode.startsWith('srv-')) {
        const slaveName = mode.slice(4);
        if (!SLAVE_NAME_MODE_RE.test(slaveName)) return selectorFail('bad slave name');
        return { ok: true, account, mode: 'srv', slaveName };
    }
    if (mode.startsWith('ip-')) {
        const decoded = ipv6.fromDashed(mode.slice(3));
        if (!decoded.ok) return selectorFail('bad pinned address');
        return { ok: true, account, mode: 'ip', pinnedAddress: decoded.address };
    }
    return selectorFail('unknown mode');
}

// ---- the client-facing listener ----

function createProxyServer({ config, logger, auth, ipPool, registry, streamBridge }) {
    function onConnection(tcpSocket) {
        if (streamBridge.count() >= config.MAX_CONCURRENT_STREAMS) {
            writeErrorResponse(tcpSocket, CODES.CAPACITY_EXCEEDED);
            return;
        }

        const stream = streamBridge.open(tcpSocket);
        let chunks = [];
        let headDone = false;

        const fail = (code, message) => streamBridge.terminate(stream, { code, message });

        const handshakeTimer = setTimeout(() => {
            if (!headDone) fail(CODES.HANDSHAKE_TIMEOUT);
        }, config.HANDSHAKE_TIMEOUT_MS);
        handshakeTimer.unref();
        tcpSocket.once('close', () => clearTimeout(handshakeTimer));

        const onHeadData = (chunk) => {
            if (headDone || stream.closed) return;
            chunks.push(chunk);
            const buffered = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
            chunks = [buffered];
            const parsed = parseHead(buffered);
            if (parsed.incomplete) return;
            headDone = true;
            clearTimeout(handshakeTimer);
            tcpSocket.removeListener('data', onHeadData);
            chunks = [];
            if (!parsed.ok) {
                fail(parsed.code);
                return;
            }
            try {
                handleRequest(stream, parsed);
            } catch (e) {
                logger.error('request handling failed', { error: e.stack || e.message });
                fail(CODES.INTERNAL_ERROR);
            }
        };
        tcpSocket.on('data', onHeadData);
    }

    function handleRequest(stream, request) {
        const { method, uri, headers, head, rest } = request;
        const fail = (code, message) => streamBridge.terminate(stream, { code, message });

        const verified = auth.verify(headerValue(headers, 'Proxy-Authorization'));
        if (!verified.ok) {
            fail(verified.code, verified.message);
            return;
        }
        const selector = parseSelector(verified.username);
        if (!selector.ok) {
            fail(selector.code, selector.message);
            return;
        }

        const isConnect = method === 'CONNECT';
        const target = isConnect ? parseAuthority(uri) : parseAbsoluteTarget(uri);
        if (!target.ok) {
            fail(CODES.BAD_REQUEST);
            return;
        }

        const allocation = ipPool.allocate(selector);
        if (allocation.code) {
            fail(allocation.code, allocation.message);
            return;
        }
        if (!registry.isAlive(allocation.slaveId)) {
            fail(CODES.ADDRESS_SLAVE_DEAD);
            return;
        }
        const slave = registry.get(allocation.slaveId);

        logger.debug('proxy request', {
            method,
            host: target.host,
            port: target.port,
            account: selector.account,
            mode: selector.mode,
            slaveId: slave.slaveId,
            ipv6: allocation.ipv6
        });

        const base = {
            correlationId: stream.correlationId,
            host: target.host,
            port: target.port,
            ipv6Address: allocation.ipv6
        };
        if (isConnect) {
            streamBridge.dispatch(stream, slave, EVENTS.CREATE_CONNECTION, base, 'connect');
            if (rest.length > 0) streamBridge.relayClientData(stream, rest);
        } else {
            const forwarded = Buffer.concat([rewriteHead(head), rest]);
            streamBridge.dispatch(stream, slave, EVENTS.REQUEST, Object.assign({}, base, { head: forwarded }), 'request');
        }
    }

    let server;
    if (config.TLS_CERT_FILE && config.TLS_KEY_FILE) {
        server = tls.createServer({
            cert: fs.readFileSync(config.TLS_CERT_FILE),
            key: fs.readFileSync(config.TLS_KEY_FILE),
            allowHalfOpen: true
        }, onConnection);
    } else {
        server = net.createServer({ allowHalfOpen: true }, onConnection);
    }
    server.on('error', (e) => logger.error('proxy listener error', { error: e.message }));
    server.on('tlsClientError', (e) => logger.debug('proxy tls client error', { error: e.message }));

    function listen() {
        return new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(config.PROXY_PORT, config.PROXY_HOST, () => {
                server.removeListener('error', reject);
                resolve(server.address());
            });
        });
    }

    // Stops listening at once. Existing connections stay open (they are drained by the stream bridge).
    function close() {
        if (server.listening) server.close();
        return Promise.resolve();
    }

    return { server, listen, close };
}

module.exports = {
    createProxyServer,
    writeErrorResponse,
    parseHead,
    parseSelector,
    parseAuthority,
    parseAbsoluteTarget,
    rewriteHead,
    findHeadEnd
};
