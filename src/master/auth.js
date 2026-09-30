'use strict';

const crypto = require('crypto');
const { CODES, describe } = require('../shared/errors');
const { CONSTANTS } = require('../shared/config');

function sha256(text) {
    return crypto.createHash('sha256').update(text, 'utf8').digest();
}

// Digest compared against when the account is unknown, so timing does not reveal which accounts exist.
const DUMMY_DIGEST = sha256('no-such-account');

function reject(code, message) {
    return { ok: false, code, message: message || describe(code) };
}

function stripV4Mapped(ip) {
    return typeof ip === 'string' && ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

// Client credentials (PROXY_AUTH_USERS) and the slave tunnel secret, plus the tunnel failure ban.
function createAuth({ config, logger }) {
    const users = new Map();
    for (const entry of config.PROXY_AUTH_USERS) users.set(entry.user, sha256(entry.pass));
    const openProxy = config.ALLOW_INSECURE_OPEN_PROXY === true;
    const tunnelDigest = sha256(config.TUNNEL_SECRET);
    const failures = new Map();

    // verify(headerValue) -> { ok:true, account, username } | { ok:false, code, message }
    function verify(header) {
        if (typeof header !== 'string' || header.trim() === '') return reject(CODES.AUTH_REQUIRED);
        const match = /^basic\s+(\S+)\s*$/i.exec(header);
        if (!match || !/^[A-Za-z0-9+/]+={0,2}$/.test(match[1])) return reject(CODES.AUTH_INVALID, 'invalid credentials');
        let decoded;
        try {
            decoded = Buffer.from(match[1], 'base64').toString('utf8');
        } catch (e) {
            return reject(CODES.AUTH_INVALID, 'invalid credentials');
        }
        const colon = decoded.indexOf(':');
        if (colon === -1) return reject(CODES.AUTH_INVALID, 'invalid credentials');
        const username = decoded.slice(0, colon);
        const password = decoded.slice(colon + 1);
        const dot = username.indexOf('.');
        const account = dot === -1 ? username : username.slice(0, dot);

        if (openProxy) return { ok: true, account, username };

        const stored = users.get(account);
        const equal = crypto.timingSafeEqual(sha256(password), stored || DUMMY_DIGEST);
        if (!stored || !equal) return reject(CODES.AUTH_INVALID, 'invalid credentials');
        return { ok: true, account, username };
    }

    function verifyTunnelSecret(secret) {
        if (typeof secret !== 'string') return false;
        return crypto.timingSafeEqual(sha256(secret), tunnelDigest);
    }

    function recordTunnelFailure(ip) {
        const key = stripV4Mapped(ip);
        const now = Date.now();
        let entry = failures.get(key);
        if (!entry || now - entry.firstAt > CONSTANTS.AUTH_FAIL_WINDOW_MS) {
            entry = { count: 0, firstAt: now, bannedUntil: entry ? entry.bannedUntil : 0 };
            failures.set(key, entry);
        }
        entry.count++;
        if (entry.count >= CONSTANTS.AUTH_FAIL_MAX && entry.bannedUntil <= now) {
            entry.bannedUntil = now + CONSTANTS.AUTH_FAIL_BAN_MS;
            logger.warn('tunnel auth failures, banning source ip', { ip: key, failures: entry.count });
        }
    }

    function isBanned(ip) {
        const entry = failures.get(stripV4Mapped(ip));
        return !!entry && entry.bannedUntil > Date.now();
    }

    function sweep() {
        const now = Date.now();
        for (const [ip, entry] of failures) {
            if (entry.bannedUntil <= now && now - entry.firstAt > CONSTANTS.AUTH_FAIL_WINDOW_MS) failures.delete(ip);
        }
    }

    const timer = setInterval(sweep, CONSTANTS.SESSION_SWEEP_MS);
    timer.unref();

    return { verify, verifyTunnelSecret, recordTunnelFailure, isBanned, sweep, stop: () => clearInterval(timer) };
}

module.exports = { createAuth };
