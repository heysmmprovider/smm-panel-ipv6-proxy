'use strict';

const { CONSTANTS } = require('../shared/config');

// In-memory sticky sessions: sessionKey -> { slaveId, ipv6, expiresAt }.
function createSessions({ ttlSeconds, logger }) {
    const map = new Map();

    function get(key) {
        const hit = map.get(key);
        if (!hit) return undefined;
        if (hit.expiresAt <= Date.now()) {
            map.delete(key);
            return undefined;
        }
        return hit;
    }

    function set(key, value) {
        map.set(key, value);
    }

    function refresh(key) {
        const hit = map.get(key);
        if (hit) hit.expiresAt = Date.now() + ttlSeconds * 1000;
    }

    function remove(key) {
        return map.delete(key);
    }

    function dropForSlave(slaveId) {
        let dropped = 0;
        for (const [key, value] of map) {
            if (value.slaveId === slaveId) {
                map.delete(key);
                dropped++;
            }
        }
        if (dropped > 0) logger.debug('sessions dropped for slave', { slaveId, dropped });
        return dropped;
    }

    function sweep() {
        const now = Date.now();
        for (const [key, value] of map) {
            if (value.expiresAt <= now) map.delete(key);
        }
    }

    const timer = setInterval(sweep, CONSTANTS.SESSION_SWEEP_MS);
    timer.unref();

    return {
        get, set, refresh, delete: remove, dropForSlave, sweep,
        size: () => map.size,
        stop: () => clearInterval(timer)
    };
}

module.exports = { createSessions };
