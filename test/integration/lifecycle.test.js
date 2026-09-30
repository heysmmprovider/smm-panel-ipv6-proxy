'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const { CONSTANTS } = require('../../src/shared/config');
const {
    USER, sleep, waitFor, freePort, startPair, startEchoHttp, startTcpServer,
    proxyRequest, connectTunnel
} = require('./helpers');

describe('stream lifecycle', () => {
    let pair;

    before(async () => {
        pair = await startPair();
    });

    after(async () => {
        await pair.stop();
    });

    it('answers 502 tunnel-disconnected in under 2000ms when the slave dies mid-request (B7)', async () => {
        const blackhole = await startTcpServer(() => {});
        const local = await startPair();
        try {
            const pending = proxyRequest(local.masterPort, { username: USER, target: 'http://[::1]:' + blackhole.port + '/' });
            await waitFor(() => local.master.streamBridge.count() === 1 && blackhole.sockets.size === 1);
            const started = Date.now();
            local.slave.tunnel.stop();
            const res = await pending;
            const elapsed = Date.now() - started;
            assert.equal(res.status, 502);
            assert.match(res.body, /^tunnel-disconnected: /);
            assert.ok(elapsed < 2000, 'took ' + elapsed + 'ms');
            assert.equal(local.master.registry.stats().total, 0);
        } finally {
            await local.stop();
            await blackhole.close();
        }
    });

    it('propagates the upstream FIN to the client and cleans the stream up (B8)', async () => {
        const server = await startTcpServer((socket) => {
            socket.write('bye');
            socket.end();
        });
        try {
            const tunnel = await connectTunnel(pair.masterPort, { username: USER, target: '[::1]:' + server.port });
            assert.equal(tunnel.status, 200);
            const received = [tunnel.leftover];
            tunnel.socket.on('data', (c) => received.push(c));
            const ended = await new Promise((resolve) => {
                tunnel.socket.on('end', () => resolve(true));
                setTimeout(() => resolve(false), 2000);
            });
            assert.equal(ended, true);
            assert.equal(Buffer.concat(received).toString(), 'bye');
            await waitFor(() => pair.master.streamBridge.count() === 0 && pair.slave.egress.count() === 0);
        } finally {
            await server.close();
        }
    });

    it('propagates the client FIN to the upstream (B8)', async () => {
        let upstreamEnded = false;
        const server = await startTcpServer((socket) => {
            socket.on('data', () => {});
            socket.on('end', () => {
                upstreamEnded = true;
                socket.end();
            });
        });
        try {
            const tunnel = await connectTunnel(pair.masterPort, { username: USER, target: '[::1]:' + server.port });
            tunnel.socket.end('hello');
            await waitFor(() => upstreamEnded);
            await waitFor(() => pair.master.streamBridge.count() === 0 && pair.slave.egress.count() === 0);
        } finally {
            await server.close();
        }
    });

    it('delivers a large response completely when the client half-closed first (B8)', async () => {
        const size = 12 * 1024 * 1024;
        const server = await startTcpServer((socket) => {
            const chunk = Buffer.alloc(64 * 1024, 0x63);
            let sent = 0;
            const pump = () => {
                while (sent < size) {
                    sent += chunk.length;
                    if (!socket.write(chunk)) {
                        socket.once('drain', pump);
                        return;
                    }
                }
                socket.end();
            };
            pump();
        });
        try {
            const tunnel = await connectTunnel(pair.masterPort, { username: USER, target: '[::1]:' + server.port });
            assert.equal(tunnel.status, 200);
            let total = tunnel.leftover.length;
            tunnel.socket.end();
            // A slow reader keeps bytes queued on the master when the upstream FIN arrives.
            tunnel.socket.on('data', (c) => {
                total += c.length;
                tunnel.socket.pause();
                setTimeout(() => tunnel.socket.resume(), 1);
            });
            await new Promise((resolve, reject) => {
                tunnel.socket.on('close', resolve);
                setTimeout(() => reject(new Error('stream did not finish')), 20000);
            });
            assert.equal(total, size);
            await waitFor(() => pair.master.streamBridge.count() === 0 && pair.slave.egress.count() === 0);
        } finally {
            await server.close();
        }
    });

    it('refuses new streams on the slave at its own MAX_CONCURRENT_STREAMS (P4-06)', async () => {
        const blackhole = await startTcpServer(() => {});
        const local = await startPair({ slaveEnv: { MAX_CONCURRENT_STREAMS: '1' } });
        try {
            const held = await connectTunnel(local.masterPort, { username: USER, target: '[::1]:' + blackhole.port });
            assert.equal(held.status, 200);
            const res = await proxyRequest(local.masterPort, { username: USER, target: 'http://[::1]:' + blackhole.port + '/' });
            assert.equal(res.status, 503);
            assert.equal(res.headers['retry-after'], '5');
            assert.match(res.body, /^capacity-exceeded: /);
            held.socket.destroy();
        } finally {
            await local.stop();
            await blackhole.close();
        }
    });

    it('maps upstream failures to 502 codes that name the address and the errno (P3-09)', async () => {
        const closedPort = await freePort();
        const res = await proxyRequest(pair.masterPort, { username: USER, target: 'http://[::1]:' + closedPort + '/' });
        assert.equal(res.status, 502);
        assert.match(res.body, /^upstream-connect-failed: 0:0:0:0:0:0:0:1 could not connect to ::1:\d+ \(ECONNREFUSED\)$/);
    });

    it('answers address-not-local when the slave no longer owns the address (P3-09)', async () => {
        const original = pair.slave.discovery.current;
        pair.slave.discovery.current = () => [];
        try {
            const res = await proxyRequest(pair.masterPort, { username: USER, target: 'http://[::1]:9/' });
            assert.equal(res.status, 502);
            assert.equal(res.body, 'address-not-local: 0:0:0:0:0:0:0:1 not assigned to any interface on slave-1 (EADDRNOTAVAIL)');
        } finally {
            pair.slave.discovery.current = original;
        }
    });

    it('answers 503 address-slave-dead when the slave is evicted between allocation and dispatch (P3-08)', async () => {
        const local = await startPair();
        const echo = await startEchoHttp();
        try {
            const original = local.master.ipPool.allocate;
            local.master.ipPool.allocate = (params) => {
                const result = original(params);
                local.master.registry.remove(result.slaveId, 'test');
                return result;
            };
            const res = await proxyRequest(local.masterPort, { username: USER, target: echo.url });
            assert.equal(res.status, 503);
            assert.match(res.body, /^address-slave-dead: /);
        } finally {
            await echo.close();
            await local.stop();
        }
    });

    it('answers 503 no-slaves-connected immediately when the pool is empty (P2-11)', async () => {
        const local = await startPair();
        const echo = await startEchoHttp();
        try {
            local.slave.tunnel.stop();
            await waitFor(() => local.master.registry.stats().total === 0);
            const started = Date.now();
            const res = await proxyRequest(local.masterPort, { username: USER, target: echo.url });
            assert.equal(res.status, 503);
            assert.match(res.body, /^no-slaves-connected: /);
            assert.ok(Date.now() - started < 1000);
        } finally {
            await echo.close();
            await local.stop();
        }
    });

    it('refuses new connections with 503 + Retry-After: 5 at MAX_CONCURRENT_STREAMS (P4-06)', async () => {
        const blackhole = await startTcpServer(() => {});
        const local = await startPair({ masterEnv: { MAX_CONCURRENT_STREAMS: '1' } });
        try {
            const held = await connectTunnel(local.masterPort, { username: USER, target: '[::1]:' + blackhole.port });
            assert.equal(held.status, 200);
            const res = await proxyRequest(local.masterPort, { username: USER, target: 'http://[::1]:' + blackhole.port + '/' });
            assert.equal(res.status, 503);
            assert.equal(res.headers['retry-after'], '5');
            assert.match(res.body, /^capacity-exceeded: /);
            assert.match(res.raw, /^HTTP\/1\.1 503 Service Unavailable\r\nRetry-After: 5\r\n/);
            held.socket.destroy();
        } finally {
            await local.stop();
            await blackhole.close();
        }
    });

    it('bounds buffering when the upstream never reads (B9 backpressure)', async () => {
        const server = await startTcpServer((socket) => socket.pause());
        try {
            const tunnel = await connectTunnel(pair.masterPort, { username: USER, target: '[::1]:' + server.port });
            const chunk = Buffer.alloc(64 * 1024, 0x61);
            let written = 0;
            let sawBlocked = false;
            let peak = 0;
            let sawPaused = false;
            const deadline = Date.now() + 3000;
            const sampler = setInterval(() => {
                for (const stream of pair.master.streamBridge.streams.values()) {
                    peak = Math.max(peak, stream.bufferedBytes);
                    if (stream.socketPaused) sawPaused = true;
                }
            }, 5);
            await new Promise((resolve) => {
                setTimeout(resolve, 3000);
                const pump = () => {
                    while (Date.now() < deadline) {
                        written += chunk.length;
                        if (!tunnel.socket.write(chunk)) {
                            sawBlocked = true;
                            tunnel.socket.once('drain', pump);
                            return;
                        }
                    }
                };
                pump();
            });
            clearInterval(sampler);
            tunnel.socket.destroy();
            assert.equal(sawBlocked, true, 'the client was never blocked');
            assert.equal(sawPaused, true, 'the master never paused the client socket');
            assert.ok(peak <= CONSTANTS.STREAM_PAUSE_BYTES + 1024 * 1024, 'peak unacked bytes ' + peak);
            assert.ok(written < 64 * 1024 * 1024, 'client managed to write ' + written + ' bytes');
        } finally {
            await server.close();
        }
    });
});

describe('idle timeout', () => {
    it('closes a silent stream after STREAM_IDLE_TIMEOUT_SECONDS (B1)', { timeout: 60000 }, async () => {
        const blackhole = await startTcpServer(() => {});
        const local = await startPair({
            masterEnv: { STREAM_IDLE_TIMEOUT_SECONDS: '10' },
            slaveEnv: { STREAM_IDLE_TIMEOUT_SECONDS: '10' }
        });
        try {
            const tunnel = await connectTunnel(local.masterPort, { username: USER, target: '[::1]:' + blackhole.port });
            assert.equal(tunnel.status, 200);
            const started = Date.now();
            await new Promise((resolve, reject) => {
                tunnel.socket.on('close', resolve);
                setTimeout(() => reject(new Error('stream was not closed by the idle timer')), 20000);
            });
            const elapsed = Date.now() - started;
            assert.ok(elapsed >= 9000 && elapsed < 15000, 'closed after ' + elapsed + 'ms');
            await waitFor(() => local.master.streamBridge.count() === 0 && local.slave.egress.count() === 0);
        } finally {
            await local.stop();
            await blackhole.close();
        }
    });

    it('keeps a stream alive past the idle timeout while bytes keep flowing (B1)', { timeout: 60000 }, async () => {
        const echo = await startTcpServer((socket) => socket.on('data', (d) => socket.write(d)));
        const local = await startPair({
            masterEnv: { STREAM_IDLE_TIMEOUT_SECONDS: '10' },
            slaveEnv: { STREAM_IDLE_TIMEOUT_SECONDS: '10' }
        });
        try {
            const tunnel = await connectTunnel(local.masterPort, { username: USER, target: '[::1]:' + echo.port });
            const started = Date.now();
            for (let i = 0; i < 3; i++) {
                const reply = new Promise((resolve) => tunnel.socket.once('data', resolve));
                tunnel.socket.write('ping' + i);
                assert.equal((await reply).toString(), 'ping' + i);
                await sleep(6000);
            }
            assert.ok(Date.now() - started > 15000, 'the stream lived past the 10 s idle timeout');
            assert.equal(tunnel.socket.destroyed, false);
            tunnel.socket.destroy();
        } finally {
            await local.stop();
            await echo.close();
        }
    });
});

describe('memory under load', () => {
    it('keeps RSS bounded with 200 concurrent streams to a throttled upstream (B9)', { timeout: 120000 }, async () => {
        const sink = await startTcpServer((socket) => {
            socket.on('data', () => {
                socket.pause();
                setTimeout(() => socket.resume(), 500);
            });
        });
        const local = await startPair();
        const clients = [];
        try {
            for (let i = 0; i < 200; i++) {
                const tunnel = await connectTunnel(local.masterPort, { username: USER, target: '[::1]:' + sink.port });
                assert.equal(tunnel.status, 200);
                clients.push(tunnel.socket);
            }
            const chunk = Buffer.alloc(64 * 1024, 0x62);
            for (const socket of clients) {
                socket.on('error', () => {});
                const pump = () => {
                    while (!socket.destroyed) {
                        if (!socket.write(chunk)) {
                            socket.once('drain', pump);
                            return;
                        }
                    }
                };
                pump();
            }
            const samples = [];
            for (let i = 0; i < 3; i++) {
                await sleep(10000);
                if (global.gc) global.gc();
                samples.push(process.memoryUsage().rss);
            }
            process.stdout.write('# rss samples (MiB): ' + samples.map((s) => (s / 1048576).toFixed(1)).join(', ') + '\n');
            assert.ok(samples[2] < samples[0] * 1.5, 'rss grew from ' + samples[0] + ' to ' + samples[2]);
        } finally {
            for (const socket of clients) socket.destroy();
            await local.stop();
            await sink.close();
        }
    });
});
