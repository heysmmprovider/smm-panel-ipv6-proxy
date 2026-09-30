'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { parseSelector } = require('../../src/master/proxyServer');

describe('selector grammar', () => {
    it('no MODE is a session named by the account', () => {
        assert.deepEqual(parseSelector('john'), { ok: true, account: 'john', mode: 'sess' });
    });

    it('sess-<TOKEN>', () => {
        assert.deepEqual(parseSelector('john.sess-ig01'), { ok: true, account: 'john', mode: 'sess', token: 'ig01' });
        assert.equal(parseSelector('john.sess-' + 'a'.repeat(64)).ok, true);
    });

    it('rotate', () => {
        assert.deepEqual(parseSelector('john.rotate'), { ok: true, account: 'john', mode: 'rotate' });
    });

    it('srv-<SLAVE_NAME> allows dots, dashes and underscores; splits on the first dot only', () => {
        assert.deepEqual(parseSelector('john.srv-ipv6-node-1'), { ok: true, account: 'john', mode: 'srv', slaveName: 'ipv6-node-1' });
        assert.deepEqual(parseSelector('john.srv-host.example_com'), { ok: true, account: 'john', mode: 'srv', slaveName: 'host.example_com' });
    });

    it('ip-<DASHED> decodes the documented examples', () => {
        assert.equal(parseSelector('john.ip-2a13-3380-0-0-0-0-0-1').pinnedAddress, '2a13:3380:0:0:0:0:0:1');
        assert.equal(parseSelector('john.ip-2a13-3380--1').pinnedAddress, '2a13:3380:0:0:0:0:0:1');
        assert.equal(parseSelector('john.ip--1').pinnedAddress, '0:0:0:0:0:0:0:1');
        assert.equal(parseSelector('john.ip---1').pinnedAddress, '0:0:0:0:0:0:0:1');
        assert.equal(parseSelector('john.ip-2a13-3380--1').mode, 'ip');
    });

    const rejections = [
        ['', 'account length'],
        ['a'.repeat(65), 'account length'],
        ['jo!hn', 'account charset'],
        ['jo hn.rotate', 'account charset'],
        ['john.foo', 'unknown mode'],
        ['john.', 'unknown mode'],
        ['john.rotate-2', 'unknown mode'],
        ['john.sess-', 'bad session token'],
        ['john.sess-a!b', 'bad session token'],
        ['john.sess-' + 'a'.repeat(65), 'bad session token'],
        ['john.srv-', 'bad slave name'],
        ['john.srv-bad name', 'bad slave name'],
        ['john.ip-', 'bad pinned address'],
        ['john.ip-zzz', 'bad pinned address'],
        ['john.ip-1-2', 'bad pinned address'],
        ['john.ip-1-2-3-4-5-6-7-8-9', 'bad pinned address']
    ];
    for (const [username, message] of rejections) {
        it('rejects "' + username.slice(0, 20) + '" with "' + message + '"', () => {
            const r = parseSelector(username);
            assert.equal(r.ok, false);
            assert.equal(r.code, 'selector-invalid');
            assert.equal(r.message, message);
        });
    }
});
