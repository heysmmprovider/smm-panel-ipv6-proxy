'use strict';

const crypto = require('crypto');
const { CODES, describe } = require('../shared/errors');

// 32-bit FNV-1a over the UTF-8 bytes of str (Math.imul keeps the 32-bit multiply exact).
function fnv1a(str) {
    let h = 2166136261;
    const bytes = Buffer.from(str, 'utf8');
    for (let i = 0; i < bytes.length; i++) {
        h ^= bytes[i];
        h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
}

function failure(code) {
    return { code, message: describe(code) };
}

// Chooses (slaveId, ipv6) for a request from the live registry.
function createIpPool({ registry, sessions, sessionTtlSeconds, logger }) {
    let rrCounter = 0;

    function stickyIn(sessionKey, candidates) {
        const hit = sessions.get(sessionKey);
        if (hit && registry.isAlive(hit.slaveId) && registry.addresses(hit.slaveId).includes(hit.ipv6)) {
            sessions.refresh(sessionKey);
            return { slaveId: hit.slaveId, ipv6: hit.ipv6 };
        }
        if (candidates.length === 0) return failure(CODES.NO_SLAVES_CONNECTED);
        const slave = candidates[rrCounter % candidates.length];
        rrCounter++;
        if (slave.addressesSorted.length === 0) return failure(CODES.POOL_EMPTY);
        const ipv6 = slave.addressesSorted[fnv1a(sessionKey) % slave.addressesSorted.length];
        sessions.set(sessionKey, { slaveId: slave.slaveId, ipv6, expiresAt: Date.now() + sessionTtlSeconds * 1000 });
        logger.debug('session created', { sessionKey, slaveId: slave.slaveId, ipv6 });
        return { slaveId: slave.slaveId, ipv6 };
    }

    function allocate({ mode, account, token, slaveName, pinnedAddress }) {
        const live = registry.aliveSlaves();
        if (live.length === 0) return failure(CODES.NO_SLAVES_CONNECTED);

        switch (mode) {
            case 'ip': {
                const slave = live.find((s) => s.addresses.includes(pinnedAddress));
                if (!slave) return failure(CODES.ADDRESS_NOT_IN_POOL);
                return { slaveId: slave.slaveId, ipv6: pinnedAddress };
            }
            case 'rotate': {
                // Same distribution as indexing a flat array built slave by slave, without building it.
                let total = 0;
                for (const s of live) total += s.addressesSorted.length;
                if (total === 0) return failure(CODES.POOL_EMPTY);
                let index = crypto.randomInt(0, total);
                for (const s of live) {
                    if (index < s.addressesSorted.length) return { slaveId: s.slaveId, ipv6: s.addressesSorted[index] };
                    index -= s.addressesSorted.length;
                }
                return failure(CODES.INTERNAL_ERROR);
            }
            case 'srv': {
                const slave = live.find((s) => s.slaveName === slaveName);
                if (!slave) return failure(CODES.SLAVE_NOT_FOUND);
                if (slave.addressesSorted.length === 0) return failure(CODES.POOL_EMPTY);
                return stickyIn('srv:' + slaveName + ':' + (token || account), [slave]);
            }
            case 'sess':
            default:
                return stickyIn('sess:' + (token || account), live);
        }
    }

    return { allocate, fnv1a };
}

module.exports = { createIpPool, fnv1a };
