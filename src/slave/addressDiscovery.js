'use strict';

const os = require('os');
const ipv6 = require('../shared/ipv6');
const { IP_SOURCE } = require('../shared/protocol');
const { CONSTANTS } = require('../shared/config');

const MAX_ADVERTISED = CONSTANTS.IPV6_PER_PREFIX_COUNT_MAX;

// Number of leading 1 bits of an IPv6 netmask, or 128 when the mask is not contiguous.
function prefixLengthOf(netmask) {
    const parsed = ipv6.parse(netmask);
    if (!parsed.ok) return 128;
    let ones = 0;
    let seenZero = false;
    for (let i = 0; i < 16; i++) {
        for (let bit = 7; bit >= 0; bit--) {
            const set = (parsed.bytes[i] >> bit) & 1;
            if (set) {
                if (seenZero) return 128;
                ones++;
            } else {
                seenZero = true;
            }
        }
    }
    return ones;
}

// Finds this host's advertisable IPv6 addresses (IPV6_MODE auto | list | count) and watches for changes.
function createDiscovery(config, logger) {
    let current = [];
    let timer = null;
    const listeners = [];

    function excluded(address) {
        return config.IPV6_EXCLUDE.some((entry) => (entry.indexOf('/') !== -1 ? ipv6.inPrefix(address, entry) : entry === address));
    }

    function candidates() {
        const out = [];
        if (config.IPV6_MODE === 'list') {
            for (const address of config.IPV6_ADDRESSES) {
                out.push({ address, prefix: address + '/128', iface: null, source: IP_SOURCE.CONFIGURED });
            }
        } else if (config.IPV6_MODE === 'count') {
            for (const cidr of config.IPV6_PREFIXES) {
                for (const address of ipv6.expandPrefix(cidr, config.IPV6_PER_PREFIX_COUNT)) {
                    out.push({ address, prefix: cidr, iface: null, source: IP_SOURCE.SYNTHESIZED });
                }
            }
        } else {
            const interfaces = os.networkInterfaces();
            for (const name of Object.keys(interfaces)) {
                for (const entry of interfaces[name] || []) {
                    if (entry.family !== 'IPv6' || entry.internal !== false) continue;
                    const parsed = ipv6.parse(entry.address);
                    if (!parsed.ok) continue;
                    // Loopback and link-local can never be exit addresses; only interface scanning can find them.
                    if (ipv6.inPrefix(parsed.address, '::1/128') || ipv6.inPrefix(parsed.address, 'fe80::/10')) continue;
                    out.push({
                        address: parsed.address,
                        prefix: parsed.address + '/' + prefixLengthOf(entry.netmask),
                        iface: name,
                        source: IP_SOURCE.INTERFACE
                    });
                }
            }
        }
        return out;
    }

    // One full scan: filtered, sorted by 128-bit value, deduplicated, capped.
    function scan() {
        const seen = new Map();
        for (const item of candidates()) {
            if (excluded(item.address)) continue;
            if (!seen.has(item.address)) seen.set(item.address, item);
        }
        const sorted = Array.from(seen.values()).sort((a, b) => ipv6.compare(ipv6.parse(a.address).bytes, ipv6.parse(b.address).bytes));
        if (sorted.length > MAX_ADVERTISED) {
            logger.warn('more addresses than can be advertised, keeping the first ' + MAX_ADVERTISED, { found: sorted.length });
            return sorted.slice(0, MAX_ADVERTISED);
        }
        return sorted;
    }

    function sameAddresses(a, b) {
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) if (a[i].address !== b[i].address) return false;
        return true;
    }

    function rescan() {
        const next = scan();
        if (sameAddresses(current, next)) return false;
        current = next;
        logger.info('advertised addresses changed', { count: current.length });
        for (const fn of listeners) fn(current);
        return true;
    }

    function start() {
        current = scan();
        logger.info('discovered addresses', { count: current.length, mode: config.IPV6_MODE });
        if (current.length === 0) logger.warn('no IPv6 addresses to advertise; requests routed here will fail with pool-empty');
        timer = setInterval(rescan, config.IPV6_REDISCOVER_SECONDS * 1000);
        timer.unref();
        return current;
    }

    function stop() {
        if (timer) clearInterval(timer);
        timer = null;
    }

    return {
        start, stop, scan, rescan,
        current: () => current,
        onChange: (fn) => listeners.push(fn)
    };
}

module.exports = { createDiscovery, prefixLengthOf };
