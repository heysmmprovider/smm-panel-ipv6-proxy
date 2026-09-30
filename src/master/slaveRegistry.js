'use strict';

const ipv6 = require('../shared/ipv6');
const { CONSTANTS } = require('../shared/config');

// Validates and normalizes an advertised ips array.
// -> { ok:true, ips } sorted by 128-bit address and deduplicated | { ok:false, reason }
function normalizeIps(ips) {
    if (!Array.isArray(ips)) return { ok: false, reason: 'ips must be an array' };
    if (ips.length > CONSTANTS.IPV6_PER_PREFIX_COUNT_MAX) return { ok: false, reason: 'ips has more than ' + CONSTANTS.IPV6_PER_PREFIX_COUNT_MAX + ' entries' };
    const byAddress = new Map();
    for (const item of ips) {
        if (!item || typeof item !== 'object') return { ok: false, reason: 'ips entry is not an object' };
        const parsed = ipv6.parse(item.address);
        if (!parsed.ok) return { ok: false, reason: 'ips entry has an invalid address' };
        if (byAddress.has(parsed.address)) continue;
        byAddress.set(parsed.address, {
            bytes: parsed.bytes,
            entry: {
                address: parsed.address,
                prefix: typeof item.prefix === 'string' ? item.prefix : parsed.address + '/128',
                iface: typeof item.iface === 'string' ? item.iface : null,
                source: typeof item.source === 'string' ? item.source : 'configured'
            }
        });
    }
    const sorted = Array.from(byAddress.values()).sort((a, b) => ipv6.compare(a.bytes, b.bytes));
    return { ok: true, ips: sorted.map((x) => x.entry) };
}

// Live pool of connected slaves, keyed by slaveId.
function createRegistry({ livenessSeconds, logger }) {
    const slaves = new Map();
    const evictListeners = [];

    function fill(entry, ips) {
        entry.ips = ips;
        entry.addressesSorted = ips.map((x) => x.address);
        entry.addresses = entry.addressesSorted;
    }

    function register(entry) {
        const existing = slaves.get(entry.slaveId);
        if (existing) remove(entry.slaveId, 'replaced');
        const normalized = normalizeIps(entry.ips);
        const stored = {
            slaveId: entry.slaveId,
            slaveName: entry.slaveName,
            socket: entry.socket,
            lastSeen: entry.lastSeen || Date.now(),
            alive: true
        };
        fill(stored, normalized.ok ? normalized.ips : []);
        slaves.set(stored.slaveId, stored);
        return stored;
    }

    function get(slaveId) {
        return slaves.get(slaveId);
    }

    function remove(slaveId, reason) {
        const entry = slaves.get(slaveId);
        if (!entry) return null;
        slaves.delete(slaveId);
        entry.alive = false;
        for (const fn of evictListeners) {
            try {
                fn(entry, reason || 'removed');
            } catch (e) {
                logger.error('evict listener failed', { slaveId, error: e });
            }
        }
        return entry;
    }

    function isAlive(slaveId) {
        const entry = slaves.get(slaveId);
        return !!entry && entry.alive;
    }

    function addresses(slaveId) {
        const entry = slaves.get(slaveId);
        return entry ? entry.addressesSorted : [];
    }

    function aliveSlaves() {
        return Array.from(slaves.values())
            .filter((s) => s.alive)
            .sort((a, b) => (a.slaveId < b.slaveId ? -1 : (a.slaveId > b.slaveId ? 1 : 0)));
    }

    function updateIps(slaveId, ips) {
        const entry = slaves.get(slaveId);
        if (!entry) return { ok: false, reason: 'unknown slave' };
        const normalized = normalizeIps(ips);
        if (!normalized.ok) return normalized;
        fill(entry, normalized.ips);
        return { ok: true, count: normalized.ips.length };
    }

    function touch(slaveId) {
        const entry = slaves.get(slaveId);
        if (entry) entry.lastSeen = Date.now();
    }

    function sweep() {
        const now = Date.now();
        const evicted = [];
        for (const entry of Array.from(slaves.values())) {
            if (entry.alive && now - entry.lastSeen > livenessSeconds * 1000) {
                entry.alive = false;
                logger.warn('slave liveness timeout, evicting', { slaveName: entry.slaveName, slaveId: entry.slaveId });
                remove(entry.slaveId, 'liveness');
                evicted.push(entry);
            }
        }
        return evicted;
    }

    function stats() {
        let alive = 0;
        let addressCount = 0;
        for (const entry of slaves.values()) {
            if (entry.alive) {
                alive++;
                addressCount += entry.addressesSorted.length;
            }
        }
        return { alive, total: slaves.size, addresses: addressCount };
    }

    function onEvict(fn) {
        evictListeners.push(fn);
    }

    const timer = setInterval(sweep, CONSTANTS.LIVENESS_SWEEP_MS);
    timer.unref();

    return {
        register, get, remove, isAlive, addresses, aliveSlaves, updateIps, touch, sweep, stats, onEvict,
        stop: () => clearInterval(timer)
    };
}

module.exports = { createRegistry, normalizeIps };
