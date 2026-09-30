'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createIpPool, fnv1a } = require('../../src/master/ipPool');
const { createSessions } = require('../../src/master/sessions');

const silent = { error() {}, warn() {}, info() {}, debug() {} };

// A registry stub: slaves is an array of { slaveId, slaveName, addressesSorted, alive }.
function stubRegistry(slaves) {
    const byId = () => new Map(slaves.map((s) => [s.slaveId, s]));
    return {
        aliveSlaves: () => slaves.filter((s) => s.alive).sort((a, b) => (a.slaveId < b.slaveId ? -1 : 1)).map((s) => Object.assign(s, { addresses: s.addressesSorted })),
        isAlive: (id) => !!byId().get(id) && byId().get(id).alive,
        addresses: (id) => (byId().get(id) ? byId().get(id).addressesSorted : [])
    };
}

function slave(id, name, count, alive) {
    const addressesSorted = [];
    for (let i = 1; i <= count; i++) addressesSorted.push('2a13:3380:' + id + ':0:0:0:0:' + i.toString(16));
    return { slaveId: '00000000-0000-4000-8000-00000000000' + id, slaveName: name, addressesSorted, alive: alive !== false };
}

function makePool(slaves) {
    const registry = stubRegistry(slaves);
    const sessions = createSessions({ ttlSeconds: 60, logger: silent });
    sessions.stop();
    return { pool: createIpPool({ registry, sessions, sessionTtlSeconds: 60, logger: silent }), registry, sessions };
}

describe('fnv1a', () => {
    it('is the 32-bit FNV-1a of the UTF-8 bytes', () => {
        assert.equal(fnv1a(''), 2166136261);
        assert.equal(fnv1a('a'), 0xe40c292c);
        assert.equal(fnv1a('foobar'), 0xbf9cf968);
    });
});

describe('ipPool.allocate', () => {
    it('is deterministic for a session: same key, same answer, across pool instances', () => {
        const slaves = [slave(1, 'a', 8), slave(2, 'b', 8)];
        const first = makePool(slaves).pool.allocate({ mode: 'sess', account: 'john', token: 'ig01' });
        const again = makePool(slaves).pool.allocate({ mode: 'sess', account: 'john', token: 'ig01' });
        assert.deepEqual(first, again);
        assert.equal(typeof first.slaveId, 'string');
    });

    it('is sticky: repeated allocations return the same slave and address', () => {
        const { pool } = makePool([slave(1, 'a', 8), slave(2, 'b', 8)]);
        const first = pool.allocate({ mode: 'sess', account: 'john', token: 'x' });
        for (let i = 0; i < 20; i++) assert.deepEqual(pool.allocate({ mode: 'sess', account: 'john', token: 'x' }), first);
    });

    it('default mode uses the account as the session name', () => {
        const { pool, sessions } = makePool([slave(1, 'a', 8)]);
        const r = pool.allocate({ mode: 'sess', account: 'john' });
        assert.ok(r.ipv6);
        assert.ok(sessions.get('sess:john'));
    });

    it('different sessions round-robin over live slaves', () => {
        const { pool } = makePool([slave(1, 'a', 8), slave(2, 'b', 8)]);
        const a = pool.allocate({ mode: 'sess', account: 'john', token: 'one' });
        const b = pool.allocate({ mode: 'sess', account: 'john', token: 'two' });
        assert.notEqual(a.slaveId, b.slaveId);
    });

    it('rotate spreads over slaves and addresses and writes no session', () => {
        const { pool, sessions } = makePool([slave(1, 'a', 8), slave(2, 'b', 8)]);
        const slavesSeen = new Set();
        const addressesSeen = new Set();
        for (let i = 0; i < 200; i++) {
            const r = pool.allocate({ mode: 'rotate', account: 'john' });
            slavesSeen.add(r.slaveId);
            addressesSeen.add(r.ipv6);
        }
        assert.equal(slavesSeen.size, 2);
        assert.ok(addressesSeen.size > 8);
        assert.equal(sessions.size(), 0);
    });

    it('srv- never leaves the named slave', () => {
        const slaves = [slave(1, 'a', 8), slave(2, 'b', 8)];
        const { pool } = makePool(slaves);
        for (let i = 0; i < 20; i++) {
            const r = pool.allocate({ mode: 'srv', account: 'john', slaveName: 'b', token: undefined });
            assert.equal(r.slaveId, slaves[1].slaveId);
        }
    });

    it('ip- pins an advertised address and writes no session', () => {
        const slaves = [slave(1, 'a', 8), slave(2, 'b', 8)];
        const { pool, sessions } = makePool(slaves);
        const wanted = slaves[1].addressesSorted[3];
        assert.deepEqual(pool.allocate({ mode: 'ip', account: 'john', pinnedAddress: wanted }), { slaveId: slaves[1].slaveId, ipv6: wanted });
        assert.equal(sessions.size(), 0);
    });

    it('re-homes a session after its slave is evicted', () => {
        const slaves = [slave(1, 'a', 8), slave(2, 'b', 8)];
        const { pool } = makePool(slaves);
        const before = pool.allocate({ mode: 'sess', account: 'john', token: 'x' });
        slaves.find((s) => s.slaveId === before.slaveId).alive = false;
        const after = pool.allocate({ mode: 'sess', account: 'john', token: 'x' });
        assert.notEqual(after.slaveId, before.slaveId);
        assert.deepEqual(pool.allocate({ mode: 'sess', account: 'john', token: 'x' }), after);
    });

    it('re-homes when the advertised address disappeared', () => {
        const slaves = [slave(1, 'a', 8)];
        const { pool } = makePool(slaves);
        const before = pool.allocate({ mode: 'sess', account: 'john', token: 'x' });
        slaves[0].addressesSorted = slaves[0].addressesSorted.filter((a) => a !== before.ipv6);
        const after = pool.allocate({ mode: 'sess', account: 'john', token: 'x' });
        assert.notEqual(after.ipv6, before.ipv6);
    });

    it('returns no-slaves-connected with an empty pool', () => {
        const { pool } = makePool([]);
        for (const mode of ['sess', 'rotate', 'srv', 'ip']) {
            assert.equal(pool.allocate({ mode, account: 'john', slaveName: 'a', pinnedAddress: '0:0:0:0:0:0:0:1' }).code, 'no-slaves-connected');
        }
    });

    it('returns slave-not-found for an unknown srv- name (exact, case-sensitive)', () => {
        const { pool } = makePool([slave(1, 'ipv6-node-1', 8)]);
        assert.equal(pool.allocate({ mode: 'srv', account: 'john', slaveName: 'IPV6-NODE-1' }).code, 'slave-not-found');
    });

    it('returns pool-empty when the chosen slave advertises nothing', () => {
        const { pool } = makePool([slave(1, 'a', 0)]);
        assert.equal(pool.allocate({ mode: 'sess', account: 'john' }).code, 'pool-empty');
        assert.equal(pool.allocate({ mode: 'srv', account: 'john', slaveName: 'a' }).code, 'pool-empty');
        assert.equal(pool.allocate({ mode: 'rotate', account: 'john' }).code, 'pool-empty');
    });

    it('returns address-not-in-pool for a pinned address nobody advertises', () => {
        const { pool } = makePool([slave(1, 'a', 8)]);
        assert.equal(pool.allocate({ mode: 'ip', account: 'john', pinnedAddress: '2a13:3380:9:0:0:0:0:9' }).code, 'address-not-in-pool');
    });
});
