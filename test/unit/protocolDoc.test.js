'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EVENTS } = require('../../src/shared/protocol');

const doc = fs.readFileSync(path.resolve(__dirname, '..', '..', 'docs', 'PROTOCOL.md'), 'utf8');

describe('docs/PROTOCOL.md stays in sync with src/shared/protocol.js', () => {
    it('mentions every event name', () => {
        for (const value of Object.values(EVENTS)) {
            assert.ok(doc.includes('`' + value + '`'), 'PROTOCOL.md does not document ' + value);
        }
    });

    it('does not mention an event name that does not exist', () => {
        const known = new Set(Object.values(EVENTS));
        const tokens = doc.match(/`(?:slave|proxy):[^`\s]*`/g) || [];
        assert.ok(tokens.length > 0);
        for (const token of tokens) {
            const name = token.slice(1, -1);
            assert.ok(known.has(name), 'PROTOCOL.md mentions unknown event ' + name);
        }
    });
});
