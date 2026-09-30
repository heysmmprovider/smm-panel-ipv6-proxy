'use strict';

const http = require('http');
const { PROTOCOL_VERSION } = require('../shared/protocol');

// GET /healthz on HEALTH_HOST:HEALTH_PORT. Always 200 while the process is up.
function startHealthServer(role, getState, options) {
    const { host, port, logger } = options;

    const server = http.createServer((req, res) => {
        if (req.method !== 'GET') {
            res.writeHead(405, { 'Content-Length': 0 });
            res.end();
            return;
        }
        if (req.url !== '/healthz') {
            res.writeHead(404, { 'Content-Length': 0 });
            res.end();
            return;
        }
        const state = getState();
        const body = JSON.stringify({
            role: 'slave',
            status: 'ok',
            uptimeSeconds: state.uptimeSeconds,
            protocolVersion: PROTOCOL_VERSION,
            slaveId: state.slaveId,
            slaveName: state.slaveName,
            masterConnected: state.masterConnected,
            addresses: state.addresses,
            streams: state.streams
        });
        res.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body)
        });
        res.end(body);
    });
    server.on('error', (e) => logger.error('health listener error', { error: e.message }));

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
            server.removeListener('error', reject);
            resolve({
                server,
                address: server.address(),
                close: () => new Promise((done) => {
                    server.close(() => done());
                    if (server.closeAllConnections) server.closeAllConnections();
                })
            });
        });
    });
}

module.exports = { startHealthServer };
