'use strict';

const net = require('net');

// Normalized text: lowercase hex, eight groups, no zero padding, no "::" (2a13:3380:0:0:0:0:0:1).
function bytesToText(bytes) {
    const groups = [];
    for (let i = 0; i < 16; i += 2) groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
    return groups.join(':');
}

function isIpv4Mapped(bytes) {
    for (let i = 0; i < 10; i++) if (bytes[i] !== 0) return false;
    return bytes[10] === 0xff && bytes[11] === 0xff;
}

function parseBytes(text) {
    let head = text;
    let tail16 = null;
    const lastColon = text.lastIndexOf(':');
    if (text.indexOf('.') !== -1) {
        const quad = text.slice(lastColon + 1).split('.').map(Number);
        head = text.slice(0, lastColon + 1);
        // "::1.2.3.4" keeps its "::"; "1:2:3:4:5:6:1.2.3.4" needs the trailing colon removed.
        if (!head.endsWith('::')) head = head.slice(0, -1);
        tail16 = [(quad[0] << 8) | quad[1], (quad[2] << 8) | quad[3]];
    }
    let left = [];
    let right = [];
    const doubleAt = head.indexOf('::');
    if (doubleAt === -1) {
        left = head === '' ? [] : head.split(':');
    } else {
        const l = head.slice(0, doubleAt);
        const r = head.slice(doubleAt + 2);
        left = l === '' ? [] : l.split(':');
        right = r === '' ? [] : r.split(':');
    }
    const toNum = (g) => parseInt(g, 16);
    let groups = left.map(toNum);
    let rightGroups = right.map(toNum);
    if (tail16) {
        if (doubleAt === -1) groups = groups.concat(tail16);
        else rightGroups = rightGroups.concat(tail16);
    }
    let all;
    if (doubleAt === -1) {
        all = groups;
    } else {
        const fill = 8 - groups.length - rightGroups.length;
        all = groups.concat(new Array(fill).fill(0), rightGroups);
    }
    const bytes = Buffer.alloc(16);
    for (let i = 0; i < 8; i++) bytes.writeUInt16BE(all[i], i * 2);
    return bytes;
}

function parse(text) {
    if (typeof text !== 'string' || text === '') return { ok: false, reason: 'not an IPv6 address' };
    if (text.indexOf('/') !== -1) return { ok: false, reason: 'prefix length not allowed' };
    if (text.indexOf('%') !== -1) return { ok: false, reason: 'zone id not allowed' };
    if (!net.isIPv6(text)) return { ok: false, reason: 'not an IPv6 address' };
    let bytes;
    try {
        bytes = parseBytes(text);
    } catch (e) {
        return { ok: false, reason: 'not an IPv6 address' };
    }
    if (isIpv4Mapped(bytes)) return { ok: false, reason: 'IPv4-mapped address not allowed' };
    return { ok: true, address: bytesToText(bytes), bytes };
}

function normalize(text) {
    const r = parse(text);
    if (!r.ok) throw new Error('invalid IPv6 address: ' + text);
    return r.address;
}

function maskBytes(bytes, len) {
    const out = Buffer.from(bytes);
    for (let i = 0; i < 16; i++) {
        const keep = Math.max(0, Math.min(8, len - i * 8));
        out[i] = keep === 8 ? out[i] : (out[i] & (0xff << (8 - keep)) & 0xff);
    }
    return out;
}

function parsePrefix(cidr) {
    if (typeof cidr !== 'string') return { ok: false, reason: 'not a CIDR' };
    const slash = cidr.indexOf('/');
    if (slash === -1 || cidr.indexOf('/', slash + 1) !== -1) return { ok: false, reason: 'not a CIDR' };
    const lenText = cidr.slice(slash + 1);
    if (!/^\d{1,3}$/.test(lenText)) return { ok: false, reason: 'bad prefix length' };
    const len = Number(lenText);
    if (len < 0 || len > 128) return { ok: false, reason: 'bad prefix length' };
    const addr = parse(cidr.slice(0, slash));
    if (!addr.ok) return { ok: false, reason: addr.reason };
    const base = maskBytes(addr.bytes, len);
    return { ok: true, address: bytesToText(base), len, base };
}

function inPrefix(addressText, cidr) {
    const addr = parse(addressText);
    const prefix = parsePrefix(cidr);
    if (!addr.ok || !prefix.ok) return false;
    return maskBytes(addr.bytes, prefix.len).equals(prefix.base);
}

// base + n as a new 16-byte big-endian value (wraps at 2^128).
function add(base, n) {
    const out = Buffer.from(base);
    let carry = n;
    for (let i = 15; i >= 0 && carry > 0; i--) {
        const sum = out[i] + (carry % 256);
        out[i] = sum % 256;
        carry = Math.floor(carry / 256) + Math.floor(sum / 256);
    }
    return out;
}

function compare(a, b) {
    const c = Buffer.compare(a, b);
    return c < 0 ? -1 : (c > 0 ? 1 : 0);
}

function toDashed(addressText) {
    return normalize(addressText).replace(/:/g, '-');
}

// Inverse of toDashed. Also accepts a single leading dash ("-1"), read as "::1".
function fromDashed(dashed) {
    if (typeof dashed !== 'string') return { ok: false, reason: 'not a dashed address' };
    const groups = dashed.split('-');
    if (groups.length < 2 || groups.length > 8) return { ok: false, reason: 'wrong number of groups' };
    if (groups[0] === '' && groups[1] !== '') groups.unshift('');
    const parsed = parse(groups.join(':'));
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    return { ok: true, address: parsed.address };
}

// base + 1 ... base + count (inclusive) as normalized address strings.
function expandPrefix(cidr, count) {
    const prefix = parsePrefix(cidr);
    if (!prefix.ok) throw new Error('invalid prefix: ' + cidr);
    const out = [];
    for (let i = 1; i <= count; i++) out.push(bytesToText(add(prefix.base, i)));
    return out;
}

module.exports = {
    parse, normalize, parsePrefix, inPrefix, add, compare,
    toDashed, fromDashed, expandPrefix, bytesToText, isIpv4Mapped
};
