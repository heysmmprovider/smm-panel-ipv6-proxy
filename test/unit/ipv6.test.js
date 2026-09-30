'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const ipv6 = require('../../src/shared/ipv6');

describe('ipv6.parse / normalize', () => {
    it('accepts ::1 and normalizes it', () => {
        const r = ipv6.parse('::1');
        assert.equal(r.ok, true);
        assert.equal(r.address, '0:0:0:0:0:0:0:1');
        assert.equal(r.bytes.length, 16);
        assert.equal(r.bytes[15], 1);
    });

    it('expands 2a13:3380::1', () => {
        assert.equal(ipv6.normalize('2a13:3380::1'), '2a13:3380:0:0:0:0:0:1');
    });

    it('normalizes a full 128-bit address to lowercase without zero padding', () => {
        assert.equal(ipv6.normalize('2001:0DB8:85A3:0000:0000:8A2E:0370:7334'), '2001:db8:85a3:0:0:8a2e:370:7334');
    });

    it('is idempotent on normalized text', () => {
        const once = ipv6.normalize('2a0f:dfc0::2');
        assert.equal(ipv6.normalize(once), once);
    });

    it('rejects IPv4-mapped addresses', () => {
        assert.equal(ipv6.parse('::ffff:1.2.3.4').ok, false);
        assert.equal(ipv6.parse('::ffff:102:304').ok, false);
    });

    it('rejects zone ids, prefixes and garbage', () => {
        assert.equal(ipv6.parse('fe80::1%en0').ok, false);
        assert.equal(ipv6.parse('2a13:3380::/29').ok, false);
        assert.equal(ipv6.parse('not-an-ip').ok, false);
        assert.equal(ipv6.parse('1.2.3.4').ok, false);
        assert.equal(ipv6.parse('').ok, false);
        assert.equal(ipv6.parse(undefined).ok, false);
        assert.throws(() => ipv6.normalize('not-an-ip'));
    });
});

describe('ipv6 prefixes', () => {
    it('parsePrefix masks the host bits', () => {
        const p = ipv6.parsePrefix('2a13:3380::5/29');
        assert.equal(p.ok, true);
        assert.equal(p.len, 29);
        assert.equal(p.address, '2a13:3380:0:0:0:0:0:0');
        assert.equal(ipv6.parsePrefix('2a13:3380::1/129').ok, false);
        assert.equal(ipv6.parsePrefix('2a13:3380::1').ok, false);
    });

    it('inPrefix checks containment', () => {
        assert.equal(ipv6.inPrefix('2a13:3380::1', '2a13:3380::/29'), true);
        assert.equal(ipv6.inPrefix('2a13:3387:ffff::1', '2a13:3380::/29'), true);
        assert.equal(ipv6.inPrefix('2a13:3388::1', '2a13:3380::/29'), false);
        assert.equal(ipv6.inPrefix('fe80::1', 'fe80::/10'), true);
        assert.equal(ipv6.inPrefix('febf::1', 'fe80::/10'), true);
        assert.equal(ipv6.inPrefix('fec0::1', 'fe80::/10'), false);
        assert.equal(ipv6.inPrefix('::1', '::1/128'), true);
    });

    it('add carries across bytes and compare orders 128-bit values', () => {
        const base = ipv6.parse('2a13:3380::ffff').bytes;
        assert.equal(ipv6.bytesToText(ipv6.add(base, 1)), '2a13:3380:0:0:0:0:1:0');
        assert.equal(ipv6.compare(ipv6.parse('::1').bytes, ipv6.parse('::2').bytes), -1);
        assert.equal(ipv6.compare(ipv6.parse('::2').bytes, ipv6.parse('::2').bytes), 0);
        assert.equal(ipv6.compare(ipv6.parse('1::').bytes, ipv6.parse('::1:0:0:0').bytes), 1);
    });

    it('expandPrefix of 2a13:3380::/29 with count 3 yields :1 :2 :3 normalized', () => {
        assert.deepEqual(ipv6.expandPrefix('2a13:3380::/29', 3), [
            '2a13:3380:0:0:0:0:0:1',
            '2a13:3380:0:0:0:0:0:2',
            '2a13:3380:0:0:0:0:0:3'
        ]);
    });
});

describe('ipv6 dashed form', () => {
    it('toDashed replaces every colon', () => {
        assert.equal(ipv6.toDashed('2a13:3380::1'), '2a13-3380-0-0-0-0-0-1');
    });

    it('fromDashed decodes the documented examples', () => {
        assert.deepEqual(ipv6.fromDashed('2a13-3380-0-0-0-0-0-1'), { ok: true, address: '2a13:3380:0:0:0:0:0:1' });
        assert.deepEqual(ipv6.fromDashed('2a13-3380--1'), { ok: true, address: '2a13:3380:0:0:0:0:0:1' });
        assert.deepEqual(ipv6.fromDashed('-1'), { ok: true, address: '0:0:0:0:0:0:0:1' });
        assert.deepEqual(ipv6.fromDashed('--1'), { ok: true, address: '0:0:0:0:0:0:0:1' });
    });

    it('fromDashed rejects bad input', () => {
        assert.equal(ipv6.fromDashed('zzz').ok, false);
        assert.equal(ipv6.fromDashed('1').ok, false);
        assert.equal(ipv6.fromDashed('1-2-3-4-5-6-7-8-9').ok, false);
        assert.equal(ipv6.fromDashed('1-2').ok, false);
        assert.equal(ipv6.fromDashed('').ok, false);
    });
});

describe('address discovery (P3-02)', () => {
    const os = require('os');
    const { createDiscovery, prefixLengthOf } = require('../../src/slave/addressDiscovery');
    const { parse } = require('../../src/shared/config');
    const silent = { error() {}, warn() {}, info() {}, debug() {} };
    const warnings = [];
    const noisy = Object.assign({}, silent, { warn: (m) => warnings.push(m) });
    const base = { TUNNEL_SECRET: 'a-tunnel-secret-of-16plus', PROXY_SERVER: 'ws://127.0.0.1:3000', SLAVE_NAME: 'n' };
    const cfg = (extra) => parse('slave', Object.assign({}, base, extra)).config;
    const iface = (address, netmask, internal) => ({ address, netmask: netmask || 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: !!internal });

    it('list mode advertises the configured addresses, sorted and deduplicated', () => {
        const d = createDiscovery(cfg({ IPV6_MODE: 'list', IPV6_ADDRESSES: '2a13:3380::3,2a13:3380::2,2a13:3380::3', IPV6_EXCLUDE: 'fe80::/10' }), silent);
        const found = d.scan();
        assert.deepEqual(found.map((x) => x.address), ['2a13:3380:0:0:0:0:0:2', '2a13:3380:0:0:0:0:0:3']);
        assert.equal(found[0].prefix, '2a13:3380:0:0:0:0:0:2/128');
        assert.equal(found[0].iface, null);
        assert.equal(found[0].source, 'configured');
    });

    it('count mode enumerates base+1 .. base+N per prefix, including the last address', () => {
        const d = createDiscovery(cfg({ IPV6_MODE: 'count', IPV6_PREFIXES: '2a13:3380::/29', IPV6_PER_PREFIX_COUNT: '3', IPV6_EXCLUDE: 'fe80::/10' }), silent);
        const found = d.scan();
        assert.deepEqual(found.map((x) => x.address), ['2a13:3380:0:0:0:0:0:1', '2a13:3380:0:0:0:0:0:2', '2a13:3380:0:0:0:0:0:3']);
        assert.equal(found[0].prefix, '2a13:3380:0:0:0:0:0:0/29');
        assert.equal(found[0].source, 'synthesized');

        const tail = createDiscovery(cfg({ IPV6_MODE: 'count', IPV6_PREFIXES: '2a13:3380::fffe/127', IPV6_PER_PREFIX_COUNT: '3', IPV6_EXCLUDE: 'fe80::/10' }), silent).scan();
        assert.equal(tail.length, 3);
        assert.equal(tail[1].address, '2a13:3380:0:0:0:0:1:0');
    });

    it('IPV6_EXCLUDE drops matching addresses and containing prefixes (the gateway)', () => {
        const d = createDiscovery(cfg({ IPV6_MODE: 'count', IPV6_PREFIXES: '2a13:3380::/29', IPV6_PER_PREFIX_COUNT: '4', IPV6_EXCLUDE: '2a13:3380::1,2a13:3380::3/128' }), silent);
        assert.deepEqual(d.scan().map((x) => x.address), ['2a13:3380:0:0:0:0:0:2', '2a13:3380:0:0:0:0:0:4']);
    });

    it('auto mode uses global interface addresses and computes the prefix length from the netmask', () => {
        const real = os.networkInterfaces;
        os.networkInterfaces = () => ({
            lo: [iface('::1', 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', true)],
            eth0: [iface('fe80::1234'), iface('2a13:3380::2', 'ffff:ffff:ffff:ffff::'), { address: '10.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: false }],
            eth1: [iface('2a0f:dfc0::5', 'ffff:ffff:ffff:0:ffff::')]
        });
        try {
            const found = createDiscovery(cfg({ IPV6_MODE: 'auto' }), silent).scan();
            assert.deepEqual(found.map((x) => [x.address, x.prefix, x.iface, x.source]), [
                ['2a0f:dfc0:0:0:0:0:0:5', '2a0f:dfc0:0:0:0:0:0:5/128', 'eth1', 'interface'],
                ['2a13:3380:0:0:0:0:0:2', '2a13:3380:0:0:0:0:0:2/64', 'eth0', 'interface']
            ]);
        } finally {
            os.networkInterfaces = real;
        }
    });

    it('prefixLengthOf counts leading ones and falls back to 128 for non-contiguous masks', () => {
        assert.equal(prefixLengthOf('ffff:ffff:ffff:ffff::'), 64);
        assert.equal(prefixLengthOf('ffff:ffff:ffff:fff8::'), 61);
        assert.equal(prefixLengthOf('ffff:ffff:ffff:0:ffff::'), 128);
        assert.equal(prefixLengthOf('garbage'), 128);
    });

    it('caps the advertised list at 4096 and warns', () => {
        warnings.length = 0;
        const d = createDiscovery(cfg({ IPV6_MODE: 'count', IPV6_PREFIXES: '2a13:3380::/29,2a0f:dfc0::/29', IPV6_PER_PREFIX_COUNT: '4096', IPV6_EXCLUDE: 'fe80::/10' }), noisy);
        assert.equal(d.scan().length, 4096);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /4096/);
    });

    it('rescan reports a change only when the address list differs', () => {
        const real = os.networkInterfaces;
        let addresses = ['2a13:3380::2'];
        os.networkInterfaces = () => ({ eth0: addresses.map((a) => iface(a)) });
        try {
            const d = createDiscovery(cfg({ IPV6_MODE: 'auto' }), silent);
            const seen = [];
            d.onChange((list) => seen.push(list.length));
            d.start();
            d.stop();
            assert.equal(d.rescan(), false);
            addresses = ['2a13:3380::2', '2a13:3380::3'];
            assert.equal(d.rescan(), true);
            assert.equal(d.rescan(), false);
            assert.deepEqual(seen, [2]);
            assert.equal(d.current().length, 2);
        } finally {
            os.networkInterfaces = real;
        }
    });
});
