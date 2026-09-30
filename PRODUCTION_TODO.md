# Production Readiness — Closed Specification & TODO

**Audience:** an AI coding model with no prior context. This document is a **closed specification**.
Every value, path, algorithm, string and threshold is pinned. There is nothing left for you to decide.

**Scope:** two repositories that together form one product.

| Label | Absolute path | Current content |
|---|---|---|
| **repo A** | `/Users/yagiz/Documents/horizontd/smm-panel-ipv6-proxy` | The **MASTER** code (despite its name) |
| **repo B** | `/Users/yagiz/Documents/horizontd/smm-panel-proxy-master` | The **SLAVE** code (despite its name) |

Repo A survives and becomes the single merged repo. Repo B is retired to a pointer.

---

## 0. Rules for the executor (read twice)

1. **You make no decisions.** Every choice is specified below. If you hit a situation this document
   does not specify, **STOP**, write it into the `## 8. Blocked / unspecified` table at the bottom
   with the exact question, and continue with other tasks. Never invent a value, a default, a
   filename, a status code, an error string or an algorithm.
2. **No new npm dependencies.** The final runtime dependency set is exactly:
   `dotenv`, `socket.io`, `socket.io-client`, `http-string-parser`. The final dev dependency set is
   exactly: `nodemon`. Tests use the built-in `node:test` and `node:assert/strict`.
3. **Phase order is mandatory.** Do not start Phase N+1 until every acceptance check of Phase N
   passes. Within a phase, tasks may be done in any order unless a task says otherwise.
4. **Do not fix anything not named in a task.** If you find another bug, add a row to
   `## 7. Deferred / found-but-not-fixed` with a one-line reason. Do not touch it.
5. **Style is fixed:** CommonJS (`require` / `module.exports`), 4-space indent, single quotes,
   semicolons, no TypeScript, no ESM, no classes-with-inheritance (plain classes are fine),
   no JSDoc-required. Node target: **20**.
6. **Never claim a check passed unless you ran it.** If a check cannot run in your environment,
   write `NOT RUN: <reason>` next to it.
7. Every task ends with `→ Accept:`. That is the only definition of done for that task.

### 0.1 Fixed constants (do not parameterise, do not change)

```js
PROTOCOL_VERSION          = 2
MAX_REQUEST_HEAD_BYTES    = 65536          // 64 KiB, then 431
MAX_HTTP_MESSAGE_SIZE     = 2 * 1024 * 1024 // socket.io maxHttpBufferSize
STREAM_PAUSE_BYTES        = 4  * 1024 * 1024
STREAM_RESUME_BYTES        = 1  * 1024 * 1024
STREAM_ABORT_BYTES        = 32  * 1024 * 1024
CONN_PAUSE_BYTES          = 64 * 1024 * 1024 // per slave tunnel connection, global
CONN_RESUME_BYTES         = 16 * 1024 * 1024
LIVENESS_SWEEP_MS         = 15000
SESSION_SWEEP_MS          = 30000
AUTH_FAIL_WINDOW_MS       = 60000
AUTH_FAIL_MAX             = 10
AUTH_FAIL_BAN_MS          = 600000
DRAIN_TIMEOUT_MS          = 10000           // graceful shutdown
IPV6_PER_PREFIX_COUNT_MAX = 4096
```

### 0.2 Fixed paths (do not change)

| Purpose | Path |
|---|---|
| Install directory (systemd) | `/opt/smm-panel-ipv6-proxy` |
| Master env file (systemd) | `/etc/smm-proxy/master.env` |
| Slave env file (systemd) | `/etc/smm-proxy/slave.env` |
| State directory | `/var/lib/smm-proxy` |
| Service user & group | `smmproxy` |
| `SLAVE_ID_FILE` default (bare node) | `./.smm-proxy/slave-id` |
| `SLAVE_ID_FILE` under systemd | `/var/lib/smm-proxy/slave-id` |
| `.nvmrc` content | `20` |

### 0.3 Fixed HTTP response strings (byte-exact, CRLF)

`{code}` and `{message}` are substituted from the error enum in §3.5. Every body is
`{code}: {message}` encoded UTF-8, and `Content-Length` is its exact byte length.

| Status | Exact head |
|---|---|
| 200 (CONNECT tunnel established) | `HTTP/1.1 200 Connection established\r\n\r\n` — **no body, no Content-Length** |
| 400 | `HTTP/1.1 400 Bad Request\r\nProxy-Authenticate: Basic realm="smm-proxy"\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {n}\r\nConnection: close\r\n\r\n{body}` |
| 407 | `HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="{message}"\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {n}\r\nConnection: close\r\n\r\n{body}` |
| 408 | `HTTP/1.1 408 Request Timeout\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {n}\r\nConnection: close\r\n\r\n{body}` |
| 431 | `HTTP/1.1 431 Request Header Fields Too Large\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {n}\r\nConnection: close\r\n\r\n{body}` |
| 500 | `HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {n}\r\nConnection: close\r\n\r\n{body}` |
| 502 | `HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {n}\r\nConnection: close\r\n\r\n{body}` |
| 503 | `HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {n}\r\nConnection: close\r\n\r\n{body}` |
| 503 + capacity | same as 503 but insert `Retry-After: 5\r\n` immediately after the status line |

After writing any of these (except the 200), call `tcpSocket.end()` then `tcpSocket.destroy()`.

### 0.4 `/healthz` response (exact shape)

`GET /healthz` on `HEALTH_HOST:HEALTH_PORT`, `Content-Type: application/json`, HTTP 200 when
`slavesAlive > 0` **or** the role is `slave`, otherwise HTTP 503. Body:

```json
// master
{"role":"master","status":"ok","uptimeSeconds":0,"protocolVersion":2,
 "slavesAlive":0,"slavesTotal":0,"addresses":0,"streams":0,"sessions":0,"openProxy":false}
// slave
{"role":"slave","status":"ok","uptimeSeconds":0,"protocolVersion":2,
 "slaveId":"","slaveName":"","masterConnected":false,"addresses":0,"streams":0}
```

Keys in exactly this order. No other keys. `GET /` on the health port returns
`HTTP/1.1 404 Not Found` with an empty body. Any other method returns `405` with an empty body.

---

## 1. Ground truth — what the code is today

### 1.1 The repositories are named backwards

| Repo | Claims to be | Actually is |
|---|---|---|
| **A** `smm-panel-ipv6-proxy` | "slave connector" | **MASTER.** `src/classes/ProxyClass.js` does `new Server(...)` from `socket.io` (a server) and `net.createServer()`; `index.js` listens on `PROXY_PORT=8080` and `WS_PORT=3000`. It *receives* slave connections. |
| **B** `smm-panel-proxy-master` | "master proxy server" | **SLAVE.** `index.js` does `const { io } = require('socket.io-client')`, dials out to `PROXY_SERVER`, sends `server-name: os.hostname()`, and calls `net.connect({ family: 6, localAddress: ipv6Address })`. It listens on nothing. |

A newcomer following either README installs them the wrong way round and gets no useful error.

### 1.2 Multi-server routing does not exist

In repo A `src/classes/ProxyClass.js`: `this.ipv6TunnelServer = serverName` is overwritten on every
slave connection, and `getServerName(ipv6Address)` returns that single string, ignoring its
argument. With 5 slaves connected, **all traffic goes to whichever connected last.**
`this.connectedClients` is keyed by `os.hostname()`, so two slaves sharing a hostname silently
collapse into one — losing 4 of 5 boxes on a default cloud image is realistic.
`isValidIPv6Address()` is `return true`. `this.serverIps` is declared and never used.
Events `GET_SERVER_IP`, `LIST_MODEMS`, `RESET_MODEM` are declared and never used.

### 1.3 No authentication on either port

- **:8080** — `Proxy-Authorization` is base64-decoded and used **as the destination IPv6 address**.
  It is never compared to a credential. This is an open proxy; scanners find it in hours and the
  exit IPs get blacklisted.
- **:3000** — any client sending a `server-name` header becomes a trusted slave. With last-wins
  routing, whoever connects last **MITMs the whole fleet**. Also `cors: { origin: '*' }`, and
  `requestCert: true, rejectUnauthorized: false` passed to a non-TLS server (inert).

Both READMEs advertise "Secure Authentication", "Rate limiting capabilities", "DDoS protection
ready", "Encrypted WebSocket connections", "Slave node verification", "Dynamic IPv6 Selection —
Rotate IPs for each request", "Load balances across multiple slave nodes". **None exist.**

### 1.4 Bug register

Every row was confirmed by reading the code. The right column is the task that fixes it.

| ID | Location | Bug | Fixed by |
|---|---|---|---|
| **B1** | A `proxyOnConnectionEvent` | `setTimeout(() => tcpSocket.end(), 100000)` hard-kills every client connection at 100s regardless of activity; timer never cleared | P2-04 |
| **B2** | B `socketCreateConnectionEvent` | `proxy:connected` emitted immediately after `net.connect()`, **before** upstream `connect` → master sends the client `200` for a connection that may still fail | P2-06 |
| **B3** | B `proxyRequestEvent` vs `socketDataEvent` | Head written only inside `on('connect')`, but `CLIENT_DATA` written immediately → a body chunk arriving pre-connect is written **before** the request head. Corrupted requests | P2-07 |
| **B4** | A `proxyOnConnectionEvent` | `url.parse().host` **includes the port**; `hostname` does not. Plain HTTP to a non-80 port passes `example.com:8080` as the connect host. For CONNECT, `host.replace(':443','')` doesn't match `example.com:8443` and port is hard-forced to `443` → CONNECT to any non-443 port broken | P2-02 |
| **B5** | A `proxyOnConnectionEvent` | `tcpSocket.once('data')` assumes the whole request head is in one TCP segment. Split head → missing `Proxy-Authorization` → bogus 407 | P2-01 |
| **B6** | A `handleConnectionError` | `407` written with **LF-only** line endings and no `Content-Length`. The `CONNECTION_ERROR` path sends `500` where `502` is correct | P2-03 |
| **B7** | A `wssOnConnectionEvent` | `this.connectedClients.delete(serverName)` is **commented out**; `ipv6TunnelServer` never reset. Dead slave stays registered, `emit()` blackholes, client hangs until B1 fires. No fast-fail path | P2-10, P2-11 |
| **B8** | B `clearSocket` | `sleep(4)` then map-delete, **never `.destroy()`**. Verified: no `.destroy()` call exists anywhere in either repo. No half-close event either, so upstream FIN never closes the client socket | P2-08 |
| **B9** | A + B, both directions | **Zero backpressure.** Verified by grep: no `.pause(`, `.resume(`, `drain`, `sendBuffer` or `writeBuffer` check anywhere. TCP pumps into unbounded socket.io buffers → heap grows to OOM. Top scaling blocker | P2-15 |
| **B10** | B `proxyRequestEvent` | Plain-HTTP `net.connect` is **missing `family: 6`** (the CONNECT path has it) → Node may take an IPv4 route, defeating the product | P2-05 |
| **B11** | A `ProxyClass` | No `uncaughtException` / `unhandledRejection` handlers on the master (repo B has them). A throw in an async socket handler kills the master and every tunnel | P2-12 |
| **B12** | A `ProxyClass` | `this.app = express()` and never used — zero routes. Dead dependency, and no health endpoint for systemd, a load balancer or manual ops to probe | P1-06, P3-10 |
| **B13** | B `index.js` top level | Missing `PROXY_SERVER` → prints an error then `setInterval`s forever. Never exits non-zero, so `Restart=always` / `restart: unless-stopped` cannot help and orchestrators report healthy | P2-14 |
| **B14** | A + B `package.json` | Junk deps. A: `net@^1.0.2`, `crypto@^1.0.1`, `url@^0.11.3` (deprecated stubs shadowing builtins; `crypto@1.0.1` is known junk), `lodash` (unused), `express` (B12). B: `dns@^0.2.2`, `os@^0.1.2`, `socks@^2.8.1` (all unused) | P1-06 |
| **B15** | A `ProxyClass` | No `correlationId → slaveId` ownership map. Any slave can emit `proxy:server-data` for **any** `correlationId` and inject bytes into another slave's client stream. Trivial MITM combined with 1.3 | P4-04 |
| **B16** | A + B | Per-connection `heartbeat` logged with `console.log` every 30s per slave forever. No log levels, no redaction, no retention | P2-13 |
| **B17** | A `proxyOnConnectionEvent` | **Credential leak (new).** On the plain-HTTP path the first chunk is forwarded to the upstream server verbatim, including `Proxy-Authorization: Basic <John's password>`. The target website receives John's proxy credentials. Also forwards hop-by-hop `Proxy-Connection` | P2-17 |
| **B18** | A `proxyOnConnectionEvent` | **Unbounded head buffer (new).** P2-01 requires buffering until `\r\n\r\n`; without a cap, a client that never terminates the head (or a TLS ClientHello / port scan hitting :8080) grows the buffer without limit and `httpParser.parseRequest` receives binary garbage | P2-01 |

### 1.5 Packaging / hygiene (verified)

- Neither repo has `package-lock.json` → `npm install` is not reproducible.
- Neither repo has `.env.example`, yet both READMEs say `cp .env.example .env`. Both `.gitignore`
  files already contain `.env.*` on line 70 **and** `!.env.example` on line 71 — the ignore rule is
  fine, the file was simply never created. **Do not edit `.gitignore`.**
- `npm test` is `echo "Error: no test specified" && exit 1` in both. No tests exist.
- Neither repo has `.dockerignore`, so `COPY ./` ships `.git` into the image.
- GitHub Actions (both): `actions/checkout@v2`, `docker/login-action@v1`,
  `docker/setup-buildx-action@v1`, `docker/build-push-action@v2` — all deprecated (Node 16 runtime).
  No `permissions:` block. Single unversioned tag pushed on every push to `main`. **No test gate** —
  broken code auto-publishes to Docker Hub. No `pull_request` trigger.
- Dockerfiles (both, byte-identical): comment says "Node.js 16 image" but base is
  `node:20.11.1-slim`; installs `git nano curl` into the runtime image; `npm install` not
  `npm ci --omit=dev`; runs as **root**; no `HEALTHCHECK`; no init process (broken PID 1 signals);
  `--platform=linux/amd64` hardcoded in `FROM`; dev deps shipped to production.
- Both READMEs declare Docker "UNTESTED - LIKELY NOT WORKING" while CI publishes it on every push.
  **Resolution — D13: Docker is deferred, so P5-01 deletes both Dockerfiles and both publish
  workflows instead of fixing them.** The Docker findings above are recorded so the eventual
  container work starts from a known list, not so that anyone acts on them now.
- No `docker-compose.yml`, no systemd units, no `CHANGELOG.md`, no `.nvmrc`, no issue templates.
- Repo A README's IPv6 setup is wrong: `sudo ip -6 route add default via <gw> dev eno2` repeated
  three times for three different prefixes. You cannot stack default routes and get the implied
  behaviour — the last wins. Multi-prefix egress needs source-based policy rules (`ip -6 rule`).

### 1.6 Correction to an earlier verbal claim

An earlier review stated that Buffers nested in socket.io objects get JSON-serialized as byte arrays
(~4x inflation). **That was wrong.** socket.io v4's default parser runs `deconstructPacket`,
replacing nested Buffers with placeholders shipped as real binary attachments. Do not "optimise" the
encoding. The genuine transport bug is **B9**.

---

## 2. Decisions register (final — not open for the executor)

| # | Decision |
|---|---|
| D1 | Merge into **one repo**. Repo A survives with its name `smm-panel-ipv6-proxy`. Repo B becomes a pointer README. |
| D2 | Repo B's git history is **not** preserved (no subtree/filter-branch merge). Files are copied. |
| D3 | Two entrypoints: `bin/master.js`, `bin/slave.js`. One `package.json`. The role is chosen by which entrypoint you run. |
| D4 | `src/shared/protocol.js` is the **only** definition of event names. Both roles import it. Duplicated literals are deleted. |
| D5 | Clients authenticate with a real credential and encode routing intent in the **username** (§3.3). Clients never type a raw IPv6. |
| D6 | Slaves advertise their own addresses (§3.6). Master keeps a live pool. Sessions are **sticky** with a TTL. |
| D7 | **Authentication yes, tenancy no.** Single-operator product: two shared secrets (`TUNNEL_SECRET`, `PROXY_AUTH_USERS`), mandatory at boot. No per-user allowlists, no per-user rate limits, no user DB, no accounting, no billing. |
| D8 | Boot refuses to start if either secret is missing, unless `ALLOW_INSECURE_OPEN_PROXY=true`, which prints the exact 5-line warning box specified in P2-14 on every start and sets `"openProxy":true` in `/healthz`. |
| D9 | TLS is **supported, not forced**, on both ports, via optional cert/key paths. Without them the tunnel is cleartext and the README says so plainly. |
| D10 | Node.js stays. No rewrite, no TypeScript, no ESM. |
| D11 | Egress is **IPv6-only, always** (`family: 6` on both slave paths). No IPv4 fallback, no env switch. Documented as a limitation. |
| D12 | Marketing content stays but is demoted to one `## Sponsored by` section at the bottom of the README. All false capability claims are deleted. |
| D13 | **Docker is OUT OF SCOPE for this pass — deferred by the owner to a later version.** Both existing Dockerfiles and both Docker-publish workflows are **deleted** (P5-01), not fixed. No `docker-compose.yml`, no `.dockerignore`, no `HEALTHCHECK`, no image build, no image publish. Deployment is bare Node + systemd only. **Do not re-add any Docker asset** — the owner schedules that separately. |
| D14 | Version goes to **`2.0.0`** at the end of Phase 3 (breaking behavioural change). |
| D15 | Health endpoint lives on its **own port** (`HEALTH_PORT`, default `9090`) bound to `HEALTH_HOST` (default `127.0.0.1`). Not on :3000, not on :8080, no express. |
| D16 | Wire payloads stay **native `Buffer`** event fields (see 1.6). No manual base64. |
| D17 | `correlationId` is `crypto.randomUUID()`, generated by the master, unique fleet-wide. |
| D18 | Tests run with `node --test test/`. No test framework dependency. |
| D19 | CI gate is `npm ci` + `node --check` on every source file + `npm test`. **No ESLint/Prettier** (owner declined hygiene tooling). |
| D20 | **RESERVED / VOID** — was the Docker base-image decision, cancelled by D13. Do not reuse this number. |
| D21 | `SLAVE_ID` is a UUID persisted to `SLAVE_ID_FILE`. If that path is not writable, log a `warn` naming the path and fall back to an ephemeral in-memory UUID (identity changes on restart — say so in the warn). |
| D22 | Registry key is `slaveId`. `slaveName` is a display label only and may collide. |

---

## 3. Target state

### 3.1 Exact file tree (create precisely this; no extra files, no renames)

```
smm-panel-ipv6-proxy/
├── package.json
├── package-lock.json            (committed)
├── .nvmrc                       (content: "20\n")
├── .env.example                 (committed; content in P1-07)
├── .gitignore                   (existing — DO NOT EDIT)
├── (NO Dockerfile, NO .dockerignore, NO docker-compose.yml — D13; P5-01 deletes them)
├── CHANGELOG.md                 (P6-04)
├── LICENSE                      (keep repo A's existing MIT LICENSE unchanged)
├── README.md                    (P1-09)
├── bin/
│   ├── master.js
│   └── slave.js
├── src/
│   ├── shared/
│   │   ├── protocol.js
│   │   ├── config.js
│   │   ├── logger.js
│   │   ├── errors.js            (the §3.5 enum + status mapping, single source of truth)
│   │   └── ipv6.js
│   ├── master/
│   │   ├── index.js
│   │   ├── proxyServer.js
│   │   ├── tunnelServer.js
│   │   ├── slaveRegistry.js
│   │   ├── ipPool.js
│   │   ├── sessions.js
│   │   ├── auth.js
│   │   ├── streamBridge.js
│   │   └── healthServer.js
│   └── slave/
│       ├── index.js
│       ├── tunnelClient.js
│       ├── addressDiscovery.js
│       ├── egress.js
│       └── healthServer.js
├── deploy/
│   ├── smm-proxy-master.service (content in P5-03)
│   ├── smm-proxy-slave.service  (content in P5-03)
│   └── add-ipv6-addresses.sh    (spec in P5-06)
├── scripts/
│   └── check-syntax.js          (content in P1-05)
├── docs/
│   ├── ARCHITECTURE.md
│   ├── PROTOCOL.md
│   ├── IPV6_HOST_SETUP.md
│   └── TROUBLESHOOTING.md
├── test/
│   ├── unit/
│   │   ├── ipv6.test.js
│   │   ├── selector.test.js
│   │   ├── ipPool.test.js
│   │   ├── config.test.js
│   │   ├── headParser.test.js
│   │   ├── protocolDoc.test.js
│   │   └── redact.test.js
│   └── integration/
│       ├── helpers.js
│       ├── basic.test.js
│       ├── lifecycle.test.js
│       ├── multiSlave.test.js
│       └── auth.test.js
└── .github/
    ├── workflows/main.yml       (content in P5-04)
    └── ISSUE_TEMPLATE/
        ├── bug_report.yml       (P6-05)
        └── config_help.yml      (P6-05)
```

`src/classes/` is **deleted** in P1-02. `src/master/healthServer.js` and `src/slave/healthServer.js`
are separate files that both export `startHealthServer(role, getState)` — do not share one file,
because the two state shapes differ (§0.4).

### 3.2 `src/shared/protocol.js` — exact content

```js
'use strict';

const PROTOCOL_VERSION = 2;

const EVENTS = {
    SLAVE_HELLO:        'slave:hello',
    SLAVE_HELLO_ACK:    'slave:hello-ack',
    SLAVE_IPS_UPDATED:  'slave:ips-updated',
    SLAVE_HEARTBEAT:    'slave:heartbeat',
    SLAVE_HEARTBEAT_ACK:'slave:heartbeat-ack',

    CREATE_CONNECTION:  'proxy:create-connection',
    CONNECTED:          'proxy:connected',
    REQUEST:            'proxy:request',
    CLIENT_DATA:        'proxy:client-data',
    SERVER_DATA:        'proxy:server-data',
    CLIENT_END:         'proxy:client-end',
    SERVER_END:         'proxy:server-end',
    CONNECTION_ERROR:   'proxy:connection-error',
    ABORT:              'proxy:abort'
};

const IP_SOURCE = {
    INTERFACE:   'interface',
    SYNTHESIZED: 'synthesized',
    CONFIGURED:  'configured'
};

module.exports = { PROTOCOL_VERSION, EVENTS, IP_SOURCE };
```

Payload shapes (must match exactly; `docs/PROTOCOL.md` reproduces this table):

| Event | Dir | Payload |
|---|---|---|
| `slave:hello` | S→M | `{ protocolVersion:number, slaveId:string, slaveName:string, secret:string, ips:Array<{address:string, prefix:string, iface:string\|null, source:string}> }` |
| `slave:hello-ack` | M→S | `{ accepted:boolean, reason:string\|null, protocolVersion:number, heartbeatIntervalMs:number, sessionTtlSeconds:number }` |
| `slave:ips-updated` | S→M | `{ slaveId:string, ips:<same array> }` |
| `slave:heartbeat` | S→M | `{ time:number, activeStreams:number }` |
| `slave:heartbeat-ack` | M→S | `{ time:number }` |
| `proxy:create-connection` | M→S | `{ correlationId:string, host:string, port:number, ipv6Address:string }` |
| `proxy:connected` | S→M | `{ correlationId:string }` |
| `proxy:request` | M→S | `{ correlationId:string, host:string, port:number, ipv6Address:string, head:Buffer }` |
| `proxy:client-data` | M→S | `{ correlationId:string, data:Buffer }` |
| `proxy:server-data` | S→M | `{ correlationId:string, data:Buffer }` |
| `proxy:client-end` | M→S | `{ correlationId:string }` |
| `proxy:server-end` | S→M | `{ correlationId:string }` |
| `proxy:connection-error` | S→M | `{ correlationId:string, code:string, message:string }` |
| `proxy:abort` | M→S | `{ correlationId:string, code:string, message:string }` |

`address` and `prefix` are always lowercase, fully-normalized, uncompressed IPv6 text
(`2a13:3380:0:0:0:0:0:1`, not `2a13:3380::1`). `prefix` is `<address>/<len>`.

### 3.3 Client selector grammar (exact)

```
username := ACCOUNT [ "." MODE ]
password := ACCOUNT's password
```

Split on the **first** `.` only (`indexOf('.')`, then `slice`).

| Part | Rule |
|---|---|
| `ACCOUNT` | regex `^[A-Za-z0-9_-]{1,64}$` |
| `MODE` | one of the four forms below |
| `rotate` | literal string `rotate` |
| `sess-<TOKEN>` | `TOKEN` regex `^[A-Za-z0-9_-]{1,64}$` |
| `srv-<SLAVE_NAME>` | `SLAVE_NAME` regex `^[A-Za-z0-9._-]{1,128}$`, matched **exactly, case-sensitive** against a live slave's `slaveName` |
| `ip-<DASHED>` | `DASHED` = the IPv6 with every `:` replaced by `-`. Decode: split on `-`; require 2–8 groups; join with `:`; parse as IPv6; reject if invalid |

No `MODE` ⇒ behave as `sess-<ACCOUNT>`. So `john:pw@master:8080` yields one stable exit IPv6.
`john.sess-ig01` and `john.sess-ig02` yield two different stable IPv6s from one credential — this
is how an operator runs N accounts from N distinct IPs.

Any grammar violation ⇒ `407` with code `selector-invalid` and `message` naming the exact problem
(one of: `account charset`, `account length`, `unknown mode`, `bad session token`,
`bad slave name`, `bad pinned address`).

`ip-` decode examples: `ip-2a13-3380-0-0-0-0-0-1` → `2a13:3380:0:0:0:0:0:1`;
`ip-2a13-3380--1` → `2a13:3380::1` → normalizes to `2a13:3380:0:0:0:0:0:1`;
`ip--1` → `::1`.

Documented example that must work end to end: `http://john.sess-ig01:hunter2@master.example.com:8080`

### 3.4 Environment variables (exact names, defaults, validation)

Validation happens in `src/shared/config.js` at boot. Any failure ⇒
`logger.error('config: <message>')` then `process.exit(1)`. No prompt, no fallback, no warning-only
path. `npm test` sets values programmatically and never reads a real `.env`.

**Both roles**

| Var | Default | Validation |
|---|---|---|
| `LOG_LEVEL` | `info` | one of `error`,`warn`,`info`,`debug` |
| `LOG_JSON` | `false` | `true`/`false` (case-insensitive) |
| `HEALTH_HOST` | `127.0.0.1` | valid IP or hostname |
| `HEALTH_PORT` | `9090` | integer 1–65535 |
| `TUNNEL_SECRET` | — | **required**, 16–256 chars |

**Master only**

| Var | Default | Validation |
|---|---|---|
| `PROXY_HOST` | `0.0.0.0` | valid IP |
| `PROXY_PORT` | `8080` | integer 1–65535 |
| `WS_HOST` | `0.0.0.0` | valid IP |
| `WS_PORT` | `3000` | integer 1–65535 |
| `PROXY_AUTH_USERS` | — | **required** unless `ALLOW_INSECURE_OPEN_PROXY=true`. Format `user1:pass1,user2:pass2`. Each user matches §3.3 `ACCOUNT`; each pass is 8–128 printable ASCII, no `,` and no `:`. Duplicate user ⇒ exit 1. Empty list ⇒ exit 1 |
| `ALLOW_INSECURE_OPEN_PROXY` | `false` | `true`/`false` |
| `SESSION_TTL_SECONDS` | `1800` | integer 60–86400 |
| `MAX_CONCURRENT_STREAMS` | `2000` | integer 1–100000 |
| `STREAM_IDLE_TIMEOUT_SECONDS` | `120` | integer 10–3600 |
| `HANDSHAKE_TIMEOUT_MS` | `15000` | integer 1000–120000 |
| `SLAVE_LIVENESS_SECONDS` | `90` | integer 15–3600 |
| `HEARTBEAT_INTERVAL_MS` | `30000` | integer 5000–300000. Sent to slaves in `slave:hello-ack` |
| `TLS_CERT_FILE` / `TLS_KEY_FILE` | — | both set or both unset; both must be readable files |
| `TUNNEL_TLS_CERT_FILE` / `TUNNEL_TLS_KEY_FILE` | — | both set or both unset; both must be readable files |

**Slave only**

| Var | Default | Validation |
|---|---|---|
| `PROXY_SERVER` | — | **required**; must parse as a URL with protocol `ws:` or `wss:` |
| `SLAVE_NAME` | `os.hostname()` | 1–128 chars, regex `^[A-Za-z0-9._-]+$`; empty hostname ⇒ exit 1 |
| `SLAVE_ID` | generated UUID v4 | must parse as a UUID if set |
| `SLAVE_ID_FILE` | `./.smm-proxy/slave-id` | see D21 for the unwritable-path fallback |
| `IPV6_MODE` | `auto` | one of exactly three values: `auto`, `list`, `count` |
| `IPV6_ADDRESSES` | — | required when mode is `list`. Comma-separated literal IPv6 addresses, 1–4096 entries |
| `IPV6_PREFIXES` | — | required when mode is `count`. Comma-separated CIDRs, 1–64 entries, each prefix length 1–128 |
| `IPV6_PER_PREFIX_COUNT` | `8` | integer 1–4096 |
| `IPV6_EXCLUDE` | `fe80::/10,::1` | comma-separated IPv6 addresses or CIDRs |
| `IPV6_REDISCOVER_SECONDS` | `60` | integer 10–3600 |
| `MAX_CONCURRENT_STREAMS` | `2000` | integer 1–100000 |
| `STREAM_IDLE_TIMEOUT_SECONDS` | `120` | integer 10–3600 |
| `TUNNEL_TLS_CA_FILE` | — | if set, must be a readable file |
| `DOCTOR_EGRESS_URL` | `https://ifconfig.co/ip` | must parse as `https:` URL. Used only by `npm run doctor` |

Also read `ROLE` (`master`|`slave`) in `bin/` only, never in `src/`. `config.js` takes the role as an
argument.

### 3.5 Error enum — closed list (`src/shared/errors.js`)

Exactly these codes, no others. `errors.js` exports `CODES`, `httpStatus(code)` and
`describe(code)` (a one-line human message used verbatim as `{message}` in §0.3 bodies).

| Code | HTTP status | Meaning |
|---|---|---|
| `auth-required` | 407 | no `Proxy-Authorization` header |
| `auth-invalid` | 407 | header not `Basic`, not base64, wrong user, or wrong password |
| `selector-invalid` | 407 | username violates §3.3 |
| `mode-invalid` | 407 | mode prefix not one of the four |
| `bad-request` | 400 | first bytes are not a parseable HTTP request line + head |
| `head-too-large` | 431 | head exceeded `MAX_REQUEST_HEAD_BYTES` |
| `handshake-timeout` | 408 | head not complete within `HANDSHAKE_TIMEOUT_MS` |
| `no-slaves-connected` | 503 | zero live slaves in the registry |
| `slave-not-found` | 503 | `srv-<name>` matched no live slave |
| `pool-empty` | 503 | target slave is live but advertises zero addresses |
| `address-not-in-pool` | 503 | `ip-<dashed>` is not advertised by any live slave |
| `address-slave-dead` | 503 | the slave returned by `ipPool.allocate` was evicted between allocation and dispatch (the P3-08 liveness recheck) |
| `capacity-exceeded` | 503 + `Retry-After: 5` | `MAX_CONCURRENT_STREAMS` reached |
| `internal-error` | 500 | unexpected throw |
| `tunnel-disconnected` | 502 | slave socket died while a stream was in flight |
| `stream-buffer-overflow` | 502 | a stream passed `STREAM_ABORT_BYTES` |
| `address-not-local` | 502 | slave asked to bind an address it does not have |
| `upstream-connect-failed` | 502 | `net.connect` failed (incl. `EADDRNOTAVAIL`, `ENETUNREACH`, `EHOSTUNREACH`, `ECONNREFUSED`) |
| `upstream-dns-failed` | 502 | `ENOTFOUND`, `EAI_AGAIN`, `EAI_NONAME` |
| `upstream-reset` | 502 | `ECONNRESET`, `EPIPE` |
| `upstream-timeout` | 502 | idle timeout on the upstream socket |
| `protocol-mismatch` | — | slave-only; logged, socket destroyed, never sent to a client |

`upstream-connect-failed` messages must name the address and the syscall error, e.g.
`address-not-local: 2a13:3380:0:0:0:0:0:1 not assigned to any interface on <slaveName> (EADDRNOTAVAIL)`.

### 3.6 Address discovery — exact rules (`src/slave/addressDiscovery.js`)

All four modes end in the same normalization: lowercase, fully expanded (no `::`), and every
candidate is dropped if it matches `IPV6_EXCLUDE` (address equality or prefix containment),
is loopback (`::1/128`), is link-local (`fe80::/10`), or is IPv4-mapped (`::ffff:0:0/96`).
The final list is sorted by 128-bit big-endian unsigned comparison and deduplicated. Result is
capped at 4096 entries; if more, keep the first 4096 and `logger.warn` naming the count.

- **`auto`** — `os.networkInterfaces()`; take entries with `family === 'IPv6'` and
  `internal === false`; `iface` = the interface key; `source` = `interface`;
  `prefix` = `<address>/<len>` where `len` = the count of leading `1` bits in the 16-byte value of
  the entry's `netmask` parsed as IPv6 — but only if that mask is contiguous (all `1` bits precede
  all `0` bits); otherwise `len` = `128`.
- **`list`** — parse `IPV6_ADDRESSES`; `iface` = `null`; `source` = `configured`;
  `prefix` = `<address>/128`.
- **`count`** — for each CIDR in `IPV6_PREFIXES`, compute `base` = the address masked to the prefix
  length, then enumerate `base + 1` … `base + IPV6_PER_PREFIX_COUNT` inclusive. Do **not** skip a
  "broadcast" address (IPv6 has none) and do **not** skip the final address of the prefix. Operators
  exclude their gateway with `IPV6_EXCLUDE` — documented in `docs/IPV6_HOST_SETUP.md`. `iface` =
  `null`; `source` = `synthesized`; `prefix` = the configured CIDR, normalized.

There are exactly three modes. `prefixes` is **not** a mode; do not add it.

Re-scan every `IPV6_REDISCOVER_SECONDS`. Emit `slave:ips-updated` **only** when the normalized,
sorted list differs from the last advertised list (deep string compare of `address` values).
Also re-emit immediately after any reconnect (the master's registry was cleared).

### 3.7 IP allocation — exact algorithm (`src/master/ipPool.js`)

```
allocate({ mode, account, token, slaveName, pinnedAddress }) -> { slaveId, ipv6 } | { code, message }

live := registry.aliveSlaves()                      // array, sorted by slaveId ASC (deterministic)
if live.length === 0            -> { code: 'no-slaves-connected' }

switch mode:

case 'ip':                                          // pinnedAddress is normalized
    slave := live.find(s => s.addresses.includes(pinnedAddress))
    if !slave                   -> { code: 'address-not-in-pool' }
    return { slaveId: slave.slaveId, ipv6: pinnedAddress }   // no session written

case 'rotate':
    flat := []                                      // deterministic build
    for s of live: for a of s.addressesSorted: flat.push({ slaveId: s.slaveId, ipv6: a })
    if flat.length === 0        -> { code: 'pool-empty' }
    return flat[crypto.randomInt(0, flat.length)]   // no session written

case 'srv':
    slave := live.find(s => s.slaveName === slaveName)      // exact, case-sensitive
    if !slave                   -> { code: 'slave-not-found' }
    if slave.addressesSorted.length === 0 -> { code: 'pool-empty' }
    sessionKey := 'srv:' + slaveName + ':' + (token || account)
    -> stickyIn(sessionKey, [slave])

case 'sess':                                        // and the default (no MODE)
    sessionKey := 'sess:' + (token || account)
    -> stickyIn(sessionKey, live)

stickyIn(sessionKey, candidates):
    hit := sessions.get(sessionKey)
    if hit
       and registry.isAlive(hit.slaveId)
       and registry.addresses(hit.slaveId).includes(hit.ipv6):
           sessions.refresh(sessionKey)             // expiresAt = now + SESSION_TTL_SECONDS*1000
           return { slaveId: hit.slaveId, ipv6: hit.ipv6 }
    if candidates.length === 0                       -> { code: 'no-slaves-connected' }   // defensive; unreachable for 'srv'
    slave := candidates[rrCounter % candidates.length]; rrCounter++   // in-memory, starts at 0
    if slave.addressesSorted.length === 0            -> { code: 'pool-empty' }
    ipv6 := slave.addressesSorted[fnv1a(sessionKey) % slave.addressesSorted.length]
    sessions.set(sessionKey, { slaveId: slave.slaveId, ipv6,
                               expiresAt: now + SESSION_TTL_SECONDS*1000 })
    return { slaveId: slave.slaveId, ipv6 }
```

`fnv1a(str)`: 32-bit FNV-1a over UTF-8 bytes — `h = 2166136261; for b: h ^= b; h = (h * 16777619) >>> 0`.
`rrCounter` is a plain module-level integer, not persisted. `sessions` is an in-memory `Map` swept
every `SESSION_SWEEP_MS`, dropping entries with `expiresAt <= now`. When a slave is evicted, drop
every session whose `slaveId` matches — the next request then re-homes via `stickyIn`.

### 3.8 Backpressure — exact rule (fixes B9)

Track, per stream, `bufferedBytes` (sum of chunk lengths emitted but not yet confirmed written) and,
per slave tunnel connection, `connBufferedBytes`.

- Emit path (both directions): increment before `socket.emit`; decrement in the `emit`
  acknowledgement callback (socket.io supports `emit(event, payload, ack)` — use it, with an ack
  payload of `{ ok: true }`). Add events `proxy:client-data-ack` and `proxy:server-data-ack`
  **only if** the ack callback proves unreliable in testing; otherwise use the built-in callback and
  add no events. Default: use the built-in ack callback.
- When a stream's `bufferedBytes >= STREAM_PAUSE_BYTES`: call `.pause()` on the TCP socket feeding
  it and set `stream.paused = true`.
- When it drops to `<= STREAM_RESUME_BYTES`: `.resume()` and clear the flag.
- When it reaches `STREAM_ABORT_BYTES`: destroy both sockets, emit `proxy:connection-error` with
  code `stream-buffer-overflow`, respond `502` if the client is still in the head phase.
- When a tunnel connection's `connBufferedBytes >= CONN_PAUSE_BYTES`: pause **every** TCP socket
  feeding that connection. Resume all at `<= CONN_RESUME_BYTES`.
- `tcpSocket.setNoDelay(true)` on every client and upstream socket.

### 3.9 Stream teardown — exact rule (fixes B8)

A stream ends on the first of: `proxy:client-end`, `proxy:server-end`, `proxy:connection-error`,
`proxy:abort`, client socket `close`/`error`, upstream socket `close`/`error`, or the idle timer.
Teardown is **idempotent** (guard with a `stream.closed` boolean) and must, in this order:
1. clear the idle timer,
2. remove `correlationId` from the owning map,
3. `.destroy()` both sockets (never `.end()` alone),
4. decrement the concurrency counters and re-evaluate backpressure,
5. if the client is still in the head phase, write the mapped §0.3 response first.

Master `net.createServer({ allowHalfOpen: true })` so a client FIN does not auto-destroy the socket
before the upstream FIN arrives. Slave upstream sockets: `net.connect({ allowHalfOpen: true, ... })`.
Idle timer = `STREAM_IDLE_TIMEOUT_SECONDS`, **reset on every byte in either direction** (replaces B1).

### 3.10 Tunnel handshake — exact state machine (master side)

1. On `io.on('connection')`: mark `socket.data.state = 'await-hello'`; start a
   `HANDSHAKE_TIMEOUT_MS` timer. Register **no** event handlers except `slave:hello` and
   `disconnect`. Any other inbound event while in `await-hello` ⇒ destroy the socket, `warn` log.
2. On `slave:hello`: verify `protocolVersion === PROTOCOL_VERSION`, else ack
   `{ accepted:false, reason:'protocol-mismatch: master=2 slave=<n>', protocolVersion:2 }` and destroy.
   Verify `secret` with `crypto.timingSafeEqual` against `TUNNEL_SECRET` (pad/truncate both to equal
   byte length via SHA-256 digests before comparing — this is the standard constant-time trick for
   unequal lengths). On failure ⇒ ack `{ accepted:false, reason:'auth-invalid' }`, destroy, count
   against the per-IP ban (§P4-02).
   Verify `slaveId` is a UUID and `slaveName` matches §3.4. Verify `ips` array ≤ 4096 and every
   `address` normalizes.
3. If `slaveId` is already registered with a different socket: fail that old socket's in-flight
   streams with `tunnel-disconnected`, destroy the old socket, then register the new one (D22).
4. Register `{ slaveId, slaveName, ips, socket, lastSeen: Date.now(), alive: true }`; set
   `socket.data.state = 'live'`; send `slave:hello-ack` with `accepted:true, reason:null,
   protocolVersion:2, heartbeatIntervalMs:<HEARTBEAT_INTERVAL_MS>, sessionTtlSeconds:<SESSION_TTL_SECONDS>`;
   now attach the `proxy:*` and `slave:*` runtime handlers.
5. On `slave:heartbeat`: `lastSeen = Date.now()`, reply `slave:heartbeat-ack { time: Date.now() }`,
   log at `debug` only.
6. Liveness sweep every `LIVENESS_SWEEP_MS`: `alive && now - lastSeen > SLAVE_LIVENESS_SECONDS*1000`
   ⇒ `alive = false`, evict (fail its streams with `tunnel-disconnected`, drop its sessions,
   remove from registry), `warn` log naming `slaveName` and `slaveId`.
7. On `disconnect`: same eviction path, `info` log.

Slave side mirrors this: send `slave:hello` immediately on every `connect` **and every reconnect**;
do not consider itself usable until `slave:hello-ack` with `accepted:true`; on
`accepted:false`, `logger.error` the `reason` and let socket.io retry. Keep repo B's existing
reconnection parameters **exactly**: `timeout: 5000`, `reconnection: true`,
`reconnectionAttempts: Infinity`, `reconnectionDelay: 1000`, `reconnectionDelayMax: 5000`,
`randomizationFactor: 0.5`, `transports: ['websocket']`.

Master socket.io server options, exactly: `{ transports: ['websocket'], maxHttpBufferSize:
MAX_HTTP_MESSAGE_SIZE, pingInterval: 25000, pingTimeout: 20000, allowRequest: <the P4-05 check> }`.
Delete `cors`, `requestCert`, `rejectUnauthorized`, `pingInterval: 10000`, `pingTimeout: 60000`.

---

## 4. Phase 1 — merge the repos, make the roles truthful

Structural only. **Behaviour must not change** — the product still has B1–B18 at the end of Phase 1.
That is deliberate: it makes any Phase 2 regression attributable.

- **P1-01** In repo A, create every directory in §3.1, and create every file in §3.1 under `src/`,
  `bin/`, `deploy/` and `docs/`. Files not filled by a Phase 1 task get exactly one line:
  `// TODO(P<n>-<nn>)` and nothing else (`.md` files get `<!-- TODO(P<n>-<nn>) -->`, the `.sh` and
  `.service` files get `# TODO(P<n>-<nn>)`). **Do not create any file under `test/`** — each test
  file is created by the task that implements it, so `npm test` never sees an empty stub.
  Create `.nvmrc` with `20\n`.
- **P1-02** Split repo A's `src/classes/ProxyClass.js` into `src/master/proxyServer.js` (the
  `net` server + head parsing + response writing), `src/master/tunnelServer.js` (the socket.io
  server + all `socket.on(...)` handlers) and `src/master/streamBridge.js` (the `tcpSockets` map +
  data relay). `src/master/index.js` constructs and wires them. Copy the logic **verbatim** —
  keep `getServerName()`, keep `this.ipv6TunnelServer`, keep the 100s timer, keep the
  commented-out `delete`. Delete `src/classes/` and its now-empty parents.
- **P1-03** Split repo B's `index.js` into `src/slave/tunnelClient.js` (socket.io-client, lifecycle
  logging, heartbeat) and `src/slave/egress.js` (the `CREATE_CONNECTION`, `REQUEST` and
  `CLIENT_DATA` handlers). `src/slave/index.js` constructs and wires them. Copy verbatim. Delete
  repo B's `IpV6ProxyConnector` class name; use `TunnelClient` and `Egress`.
- **P1-04** Create `src/shared/protocol.js` with **exactly** the content in §3.2. Import it in both
  roles. Delete the `proxyEvents` literal in repo A's code and the `ProxyEvents` literal in repo B's
  code. Delete the unused constants `GET_SERVER_IP`, `LIST_MODEMS`, `RESET_MODEM` and the unused
  field `serverIps`. Do **not** yet add the new events' behaviour — declaring them is enough here.
- **P1-05** Create `bin/master.js` and `bin/slave.js`. Each: `require('dotenv').config()`, read
  `ROLE`, call `require('../src/shared/config').load(role)`, then start the role. `package.json`
  `scripts` must be exactly:
  ```json
  {
    "start:master": "node bin/master.js",
    "start:slave":  "node bin/slave.js",
    "dev:master":   "nodemon bin/master.js",
    "dev:slave":    "nodemon bin/slave.js",
    "test":         "node --test test/",
    "check":        "node scripts/check-syntax.js",
    "doctor":       "node bin/doctor.js"
  }
  ```
  Remove `start` and `dev`. Set `"main": "bin/master.js"`, `"engines": { "node": ">=20" }`,
  `"version": "1.0.0"` (bumped in P6-04), and a `description` that names both roles correctly:
  `"IPv6 exit-proxy fleet: a master gateway plus per-server connectors that advertise their own IPv6 blocks. Runs as either role from one package."`
  **Also create `scripts/check-syntax.js` now, fully implemented** (`npm run check` is part of this
  phase's acceptance): walk `bin/`, `src/`, `scripts/`, `test/` recursively for `*.js`, skipping any
  path that does not exist; for each file run
  `child_process.spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })`; on the first
  non-zero status print `FAIL <file>` followed by its stderr and `process.exit(1)`; when all pass
  print `OK <n> files` and exit 0. `bin/doctor.js` is created here as a `// TODO(P3-11)` stub.
- **P1-06** Fixes **B14** and **B12**. Set `dependencies` to exactly `dotenv`, `socket.io`,
  `socket.io-client`, `http-string-parser` and `devDependencies` to exactly `nodemon`. Remove
  `express`, `lodash`, `net`, `crypto`, `url`, `dns`, `os`, `socks`. Keep each remaining version
  range as it is in the two existing `package.json` files (for `socket.io-client`, take repo B's
  `^4.7.4`). Run `npm install` and commit `package-lock.json`. Delete every `require('express')` and
  the `this.app = express()` field.
- **P1-07** Create `.env.example` with **exactly** this content:
  ```
  # ---- shared (both roles) ----
  LOG_LEVEL=info
  LOG_JSON=false
  HEALTH_HOST=127.0.0.1
  HEALTH_PORT=9090
  TUNNEL_SECRET=change-me-to-32-random-chars-minimum

  # ---- master only ----
  PROXY_HOST=0.0.0.0
  PROXY_PORT=8080
  WS_HOST=0.0.0.0
  WS_PORT=3000
  PROXY_AUTH_USERS=john:change-me-please
  ALLOW_INSECURE_OPEN_PROXY=false
  SESSION_TTL_SECONDS=1800
  MAX_CONCURRENT_STREAMS=2000
  STREAM_IDLE_TIMEOUT_SECONDS=120
  HANDSHAKE_TIMEOUT_MS=15000
  SLAVE_LIVENESS_SECONDS=90
  HEARTBEAT_INTERVAL_MS=30000
  #TLS_CERT_FILE=/etc/smm-proxy/tls/master.crt
  #TLS_KEY_FILE=/etc/smm-proxy/tls/master.key
  #TUNNEL_TLS_CERT_FILE=/etc/smm-proxy/tls/tunnel.crt
  #TUNNEL_TLS_KEY_FILE=/etc/smm-proxy/tls/tunnel.key

  # ---- slave only ----
  PROXY_SERVER=ws://your-master-host:3000
  SLAVE_NAME=ipv6-node-1
  #SLAVE_ID=
  SLAVE_ID_FILE=/var/lib/smm-proxy/slave-id
  IPV6_MODE=auto
  #IPV6_ADDRESSES=2a13:3380:0:0:0:0:0:2,2a13:3380:0:0:0:0:0:3
  #IPV6_PREFIXES=2a13:3380::/29
  IPV6_PER_PREFIX_COUNT=8
  IPV6_EXCLUDE=fe80::/10,::1
  IPV6_REDISCOVER_SECONDS=60
  #TUNNEL_TLS_CA_FILE=/etc/smm-proxy/tls/ca.crt
  DOCTOR_EGRESS_URL=https://ifconfig.co/ip
  ```
  Do not edit `.gitignore`. Verify with `git add -n .env.example` (must not error).
- **P1-08** **REMOVED — `.dockerignore` is out of scope (D13). Do nothing for this task.** The ID is
  retained so every other task ID in this document stays stable. Do not create a `.dockerignore`.
- **P1-09** Rewrite `README.md`. Exact section order, nothing else:
  1. `# SMM Panel IPv6 Proxy` + one-paragraph description naming both roles correctly
  2. `## How it works` — the §0-style diagram, roles labelled correctly
  3. `## Requirements` — Node 20+, a master with a public address, ≥1 IPv6 server, ports 8080/3000/9090
  4. `## Quick start` — the P6-01 content (write the real thing here, not a placeholder)
  5. `## Choosing an exit IPv6` — the §3.3 grammar as a table: intent → exact proxy URL
  6. `## Configuration` — the §3.4 tables verbatim
  7. `## Deployment` — links to `docs/IPV6_HOST_SETUP.md` and the systemd units (P5-03). No Docker.
  8. `## Operations` — `/healthz` (§0.4), `npm run doctor`, `docs/TROUBLESHOOTING.md`
  9. `## Limitations` — the P6-03 list
  10. `## Security model` — the D7/D8 truth, stated plainly, including "without TLS the tunnel is cleartext"
  11. `## License` — MIT
  12. `## Sponsored by` — all HeySMMReseller/HeySMMProvider content: the badge row, the offer
      sections, the service lists, the SEO tag block, the centre-aligned footer CTA. Collapse the
      duplicated "Why We're the Best"/"Why SMM Resellers Choose Our Infrastructure" prose into one
      list. Keep every link.
  Delete from the technical sections: "Secure Authentication", "Rate limiting capabilities",
  "DDoS protection ready", "Encrypted WebSocket connections", "Slave node verification",
  "Dynamic IPv6 Selection — Rotate IPs for each SMM service request", "Load balances across
  multiple slave nodes", "High Performance — Handle thousands of concurrent connections",
  and the entire "⚠️ Docker Support (Not Yet Available)" section. In its place put exactly one bullet
  in §`Limitations`: "No Docker image or compose file — install from source or use the supplied
  systemd units; container support is planned for a future release." Also drop the Docker Hub badge
  from the badge row that moves into §`Sponsored by`.
- **P1-10** Replace repo B's `README.md` with exactly: a `# Moved` H1, one paragraph stating that
  this repository contained the slave/connector component and that both roles now live in one
  package, the link `https://github.com/heysmmprovider/smm-panel-ipv6-proxy`, the exact new install
  commands (`git clone … && cd smm-panel-ipv6-proxy && npm ci && cp .env.example .env && npm run
  start:slave`), and one line noting that the Docker image `heysmmprovider/smm-panel-proxy-master`
  is deprecated and contains only the old 1.x code (D13). Delete repo B's
  `.github/workflows/main.yml` (stop auto-publishing from a retired repo) and delete repo B's
  `Dockerfile` (P5-01), but leave its `index.js` and `package.json` in place and working so existing
  clones do not break.
- **P1-11** In the merged `package.json`, set `repository.url`, `bugs.url`, `homepage` to repo A's
  existing values. Merge repo B's `keywords` into repo A's, deduplicated, keeping repo A's order
  first. Set `"private": true` — this package is never published to npm; it is deployed from source
  or via the systemd units created in P5-03.

→ **Accept P1:** `npm install` succeeds and `package-lock.json` is committed. `npm run check` prints
`OK <n> files` and exits 0. `npm run start:master` with a valid `.env` binds :8080, :3000 and :9090 and
logs all three. `PROXY_SERVER=ws://127.0.0.1:3000 TUNNEL_SECRET=<same> npm run start:slave` connects
and logs `connected`. `grep -rn "require('express')" src/ bin/` returns nothing.
`grep -rn "ProxyEvents\s*=" src/` returns nothing. `test -d src/classes` fails. Repo A README section
order matches P1-09 exactly and contains none of the deleted claims (grep each phrase). Repo B
README is the pointer and its workflow file is gone. Behaviour of a proxied request is unchanged
from before Phase 1 (still last-wins, still 100s timer, still no auth).

---

## 5. Phase 2 — make the existing single-slave path correct

Fixes B1–B18 only. No new features, no protocol additions beyond §3.2's declared events.

- **P2-01** `src/master/proxyServer.js` — fixes **B5**, **B18**. Accumulate client bytes into a
  buffer until the first `\r\n\r\n` (search the buffer, not the latest chunk). If the buffer exceeds
  `MAX_REQUEST_HEAD_BYTES` before that ⇒ respond `431` (`head-too-large`) and destroy. If
  `HANDSHAKE_TIMEOUT_MS` elapses ⇒ respond `408` (`handshake-timeout`) and destroy. Parse with
  `httpParser.parseRequest(headBuffer.toString('latin1'))`; if `method` is falsy or not one of
  `CONNECT`, `GET`, `POST`, `PUT`, `DELETE`, `HEAD`, `OPTIONS`, `PATCH` ⇒ respond `400`
  (`bad-request`) and destroy. Anything after `\r\n\r\n` in the buffer is the start of the body and
  must be treated as the first forwarded chunk, not discarded.
- **P2-02** Same file — fixes **B4**. Delete `url.parse` and the `.replace(':443','')` hack.
  - `method === 'CONNECT'`: `uri` is authority-form `host:port` or `host`. If it contains a `]`,
    split after the last `]` for the port (IPv6 literal); else split on the **last** `:`. No port ⇒
    `443`. Validate port is an integer 1–65535, else `400` (`bad-request`). `host` = the part before
    the port, brackets stripped. Send `proxy:create-connection`.
  - Otherwise: `uri` is absolute-form. Parse with `new URL(uri)` inside try/catch (catch ⇒ `400`
    `bad-request`). `host` = `url.hostname`; `port` = `url.port ? Number(url.port) : 80`. Send
    `proxy:request` with `head` = the full head buffer **plus** any trailing body bytes from P2-01.
- **P2-03** Same file — fixes **B6**. Implement `writeErrorResponse(tcpSocket, code)` in
  `proxyServer.js` reading `httpStatus(code)` and `describe(code)` from `src/shared/errors.js` and
  emitting the byte-exact §0.3 strings. Delete `handleConnectionError`. Replace the
  `CONNECTION_ERROR` handler's `500` with `httpStatus(payload.code) || 502`.
- **P2-04** Same file — fixes **B1**. Delete `setTimeout(() => { tcpSocket.end() }, 100000)`.
  Implement `armIdleTimer(stream)` / `clearIdleTimer(stream)` per §3.9 using
  `STREAM_IDLE_TIMEOUT_SECONDS`; call `armIdleTimer` on every inbound and outbound byte. On expiry
  emit `proxy:abort` with code `upstream-timeout` and tear down per §3.9.
- **P2-05** `src/slave/egress.js` — fixes **B10**. Add `family: 6` to the `proxy:request`
  `net.connect` options. Add `allowHalfOpen: true` to both `net.connect` calls.
- **P2-06** Same file — fixes **B2**. Move `this.ws.emit(EVENTS.CONNECTED, { correlationId })`
  inside `proxySocket.on('connect', ...)`. On `proxySocket.on('error')` before `connect` has fired,
  emit `proxy:connection-error` with the mapped code instead and never emit `CONNECTED`.
- **P2-07** Same file — fixes **B3**. On `proxy:request`, write `head` with
  `proxySocket.write(head)` **immediately** after `net.connect()` returns (Node queues pre-connect
  writes). Delete the write from inside the `connect` handler.
- **P2-08** Same file — fixes **B8**. Implement §3.9 exactly. Delete the `sleep(4)` helper and the
  `clearSocket` function; replace with `closeStream(correlationId, code)` that destroys and removes
  synchronously. Emit `proxy:server-end` on upstream `end`. On `proxy:client-end`, call
  `proxySocket.end()`. On `proxy:abort`, `destroy()`.
- **P2-09** `src/master/streamBridge.js` — implement §3.9 on the master side: emit
  `proxy:client-end` on client `end`, emit `proxy:abort` on client `close`/`error` while a stream is
  live, half-close the client socket on `proxy:server-end`, destroy on `proxy:connection-error`
  after writing the §0.3 response. Use `net.createServer({ allowHalfOpen: true })`.
- **P2-10** `src/master/tunnelServer.js` — fixes **B7**. On `disconnect`, delete the slave from the
  registry, fail each of its in-flight streams with `tunnel-disconnected` (§0.3 502), and delete the
  commented-out line. Delete the `this.ipv6TunnelServer` field entirely (P3-08 removes its last
  reader; if it is still read after P2, leave the field but stop trusting it and log a `warn`).
- **P2-11** `src/master/proxyServer.js` — when resolution yields no slave, respond `503`
  (`no-slaves-connected`) **immediately**. Never leave a client socket waiting silently.
- **P2-12** `bin/master.js`, `bin/slave.js` — fixes **B11**. Add
  `process.on('uncaughtException')` and `process.on('unhandledRejection')`: log at `error` with the
  stack, then `process.exit(1)`. Add `SIGTERM`/`SIGINT`: stop `accepting`, wait up to
  `DRAIN_TIMEOUT_MS` for in-flight streams, destroy the remainder, `process.exit(0)`.
- **P2-13** `src/shared/logger.js` — fixes **B16**. Exports `createLogger(role)` returning
  `{ error, warn, info, debug }`. Format: `LOG_JSON=false` ⇒
  `2026-09-30T12:00:00.000Z [master] INFO  message key=value key2=value2`; `LOG_JSON=true` ⇒ one
  JSON object per line with keys `ts`, `role`, `level`, `msg` and then the context keys in insertion
  order. Level gate from `LOG_LEVEL`. Export `redact(value)` that returns `'[redacted]'`, and
  `redactHeaders(headers)` that lowercases keys and replaces the value of any key in
  `['proxy-authorization','authorization','cookie','set-cookie','x-api-key']` with `'[redacted]'`.
  Replace **every** `console.log` / `console.warn` / `console.error` in `src/` with the logger
  (`bin/` may use `console.error` before the logger exists). Heartbeat logs become `debug`.
- **P2-14** `src/shared/config.js` — fixes **B13**. Implement §3.4 exactly. Export
  `load(role)` returning a frozen object. Any validation failure ⇒ one
  `logger.error('config: ' + message)` then `process.exit(1)`. Delete repo B's
  `setInterval`-forever error path. If `ALLOW_INSECURE_OPEN_PROXY=true`, print exactly:
  ```
  !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!
  !! ALLOW_INSECURE_OPEN_PROXY=true — the proxy port has NO   !!
  !! authentication. Anyone who can reach it can use your     !!
  !! IPv6 addresses. Only do this behind a firewall.          !!
  !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!
  ```
  via `logger.warn` on every start.
- **P2-15** Implement §3.8 exactly — fixes **B9**. Add a `test/integration/backpressure` assertion
  inside `lifecycle.test.js` (no separate file).
- **P2-16** Test harness — **D18**. `test/integration/helpers.js` exports:
  - `startPair(opts)` → starts a master and a slave in-process on `::1`, returns
    `{ master, slave, masterPort, tunnelPort, healthPort, stop() }`. The slave is started with
    `IPV6_MODE=list` and `IPV6_ADDRESSES=::1` so no real IPv6 hardware is needed.
  - `startEchoHttp()` / `startEchoHttps()` → local servers on `::1` returning a fixed body.
  - `proxyRequest(port, { username, password, target, method, body })` → a raw
    `net.connect`-based client that performs a proxy-absolute-form HTTP request or a `CONNECT`
    tunnel and resolves with `{ status, headers, body }`.
  Then write:
  - `test/integration/basic.test.js` — plain HTTP through master→slave→echo returns the exact body;
    `CONNECT` to the HTTPS echo returns `200 Connection established` then a valid TLS handshake and
    the exact body; a request head split across two TCP writes (write `GET http://… HTTP/1.1\r\n`,
    wait 50ms, write the rest) still succeeds (proves B5 fixed).
  - `test/integration/lifecycle.test.js` — kill the slave mid-request ⇒ client gets `502` with code
    `tunnel-disconnected` in **under 2000ms** (assert elapsed); idle a stream past
    `STREAM_IDLE_TIMEOUT_SECONDS=10` ⇒ client socket closed; upstream FIN ⇒ client receives FIN;
    200 concurrent streams through a slave whose upstream is throttled ⇒ peak `process.memoryUsage().rss`
    logged and **not monotonically increasing** across three 10-second samples (assert
    `sample3 < sample1 * 1.5`).
  - `test/unit/headParser.test.js`, `test/unit/config.test.js`, `test/unit/redact.test.js`.
- **P2-17** `src/master/proxyServer.js` — fixes **B17**. On the plain-HTTP path only, rewrite the
  head before forwarding: remove the `Proxy-Authorization` header line entirely, remove any
  `Proxy-Connection` header line entirely, recompute `Content-Length` only if the head contained one
  (it is unchanged by header removal, so leave the value alone but recompute the byte length of the
  forwarded head), and preserve the original header order and the exact request line. Do this with a
  line-split on `\r\n` over the head — **do not** re-serialize with `http-string-parser`'s composer.
  The CONNECT path needs no rewriting (bytes are opaque). Assert in `basic.test.js` that the echo
  server never sees a `Proxy-Authorization` header.

→ **Accept P2:** `npm test` passes, all files. `grep -rn "setTimeout(() => { tcpSocket.end() }" src/`
returns nothing. `grep -rn "console\." src/` returns nothing. `grep -rn "handleConnectionError" src/`
returns nothing. `grep -rn "url.parse" src/` returns nothing. The lifecycle test proves: killed
slave ⇒ 502 in <2s; idle ⇒ closed; FIN propagates; RSS bounded. The basic test proves a split head
works and no `Proxy-Authorization` reaches upstream.

---

## 6. Phase 3 — the feature: multi-server IPv6 pool with sticky sessions

- **P3-01** `src/shared/ipv6.js`. Exports exactly:
  `parse(text) -> { ok:true, address, bytes:Buffer(16) } | { ok:false, reason }` (accepts compressed
  and expanded forms, rejects IPv4-mapped, rejects zone IDs, rejects anything with a `/`);
  `normalize(text) -> string` (lowercase, fully expanded, zero-padded groups);
  `parsePrefix(cidr) -> { ok, address, len, base:Buffer(16) }`;
  `inPrefix(addressText, cidr) -> boolean`;
  `add(base:Buffer(16), n:number) -> Buffer(16)`;
  `compare(a:Buffer(16), b:Buffer(16)) -> -1|0|1`;
  `toDashed(addressText) -> string`; `fromDashed(dashed) -> { ok, address }` per §3.3;
  `expandPrefix(cidr, count) -> string[]` per §3.6.
- **P3-02** `src/slave/addressDiscovery.js` — implement §3.6 exactly. Export
  `createDiscovery(config, logger)` with `.start()`, `.stop()`, `.current()` (the advertised array).
- **P3-03** `src/slave/tunnelClient.js` — implement the slave side of §3.10 and D21. Add the
  `SLAVE_ID_FILE` read-or-generate-or-fallback logic and its `warn`. Send `slave:hello` on every
  `connect`; re-emit `slave:ips-updated` right after each successful `hello-ack`.
- **P3-04** `src/master/tunnelServer.js` — implement the master side of §3.10 exactly, including
  the D22 same-`slaveId`-different-socket replacement path.
- **P3-05** `src/master/slaveRegistry.js`. Exports `createRegistry({ livenessSeconds, logger })`
  with `.register(entry)`, `.get(slaveId)`, `.remove(slaveId)`, `.isAlive(slaveId)`,
  `.addresses(slaveId) -> string[]` (normalized, sorted per §3.6), `.aliveSlaves() -> entry[]`
  (**sorted by `slaveId` ascending**), `.updateIps(slaveId, ips)`, `.touch(slaveId)`, `.sweep()`,
  `.stats() -> { alive, total, addresses }`. Sweep timer `LIVENESS_SWEEP_MS`, `unref()`ed.
- **P3-06** `src/master/ipPool.js` — implement §3.7 **exactly**, character for character in
  behaviour. Export `createIpPool({ registry, sessions, sessionTtlSeconds, logger })` with
  `.allocate(params)`.
- **P3-07** `src/master/sessions.js`. Exports `createSessions({ ttlSeconds, logger })` with
  `.get(key)`, `.set(key, value)`, `.refresh(key)`, `.delete(key)`, `.dropForSlave(slaveId)`,
  `.sweep()`, `.size()`. Sweep timer `SESSION_SWEEP_MS`, `unref()`ed. In-memory `Map` only.
- **P3-08** `src/master/proxyServer.js`. Parse §3.3 (split on first `.`), verify credentials via
  `src/master/auth.js` (P4-01 — until then, accept any credentials but still parse the selector),
  call `ipPool.allocate`, and put the result in the `ipv6Address` field of
  `proxy:create-connection` / `proxy:request`. **Delete `getServerName()` and the
  `this.ipv6TunnelServer` field.** Map allocation failures to `writeErrorResponse` via §3.5.
  Immediately after a successful allocation, recheck `registry.isAlive(slaveId)`; if false, respond
  `503` with `address-slave-dead` and do not emit a tunnel event (this is the only producer of that
  code). Selectors resolve per request; `rotate` and `ip` never touch `sessions`.
- **P3-09** `src/slave/egress.js`. Before `net.connect`, check `ipv6Address` against
  `discovery.current()`; if absent emit `proxy:connection-error` with `address-not-local`. Map
  syscall errors exactly: `EADDRNOTAVAIL` ⇒ `address-not-local`; `ENETUNREACH`/`EHOSTUNREACH` ⇒
  `upstream-connect-failed`; `ENOTFOUND`/`EAI_AGAIN`/`EAI_NONAME` ⇒ `upstream-dns-failed`;
  `ECONNRESET`/`EPIPE` ⇒ `upstream-reset`; everything else ⇒ `upstream-connect-failed`. Messages
  must name the address and the errno, per §3.5.
- **P3-10** `src/master/healthServer.js` and `src/slave/healthServer.js` — implement §0.4 and D15
  exactly. `http.createServer`, bound to `HEALTH_HOST:HEALTH_PORT`, `unref()`ed timers, closed on
  shutdown. `/healthz` only; `GET /` ⇒ 404 empty; other methods ⇒ 405 empty.
- **P3-11** `bin/doctor.js` (`npm run doctor`). Takes `--role=master|slave` (default: infer from
  which env vars are present — `PROXY_SERVER` set ⇒ slave, else master; if neither, print usage and
  exit 2). Prints, in this order, one `KEY: value` line each, and exits 0 only if every check marked
  `[required]` passes:
  1. `node version` `[required]` — fail if major < 20
  2. `role`
  3. `config` — the loaded config with `TUNNEL_SECRET` and every password replaced by `[redacted]`
  4. `ipv6 stack` `[required]` — `net.isIPv6('::1')` and that an IPv6 socket can bind `::1`
  5. slave only: `discovered addresses` `[required]` — count and full list; fail if 0
  6. slave only: `egress test` — for **each** discovered address, an HTTPS GET to
     `DOCTOR_EGRESS_URL` bound to that `localAddress`, printing
     `address -> seen <ip> OK` or `address -> FAILED <errno>`. Not `[required]` (offline dev boxes),
     but a failure prints the `docs/TROUBLESHOOTING.md` anchor for that errno.
  7. slave only: `tunnel reachable` `[required]` — TCP connect to `PROXY_SERVER`'s host:port
  8. master only: `healthz` — fetch its own `/healthz` and print the JSON
  9. `verdict` — `PASS` or `FAIL: <n> required check(s) failed`
- **P3-12** Tests: `test/unit/ipv6.test.js` (against `::1`, `2a13:3380::1`, a full 128-bit address,
  `::ffff:1.2.3.4` ⇒ reject, `fe80::1%en0` ⇒ reject, `not-an-ip` ⇒ reject, `expandPrefix` of
  `2a13:3380::/29` with count 3 ⇒ exactly `2a13:3380:0:0:0:0:0:1`, `:2`, `:3` normalized);
  `test/unit/selector.test.js` (every §3.3 form plus 8 rejection cases);
  `test/unit/ipPool.test.js` (a stub registry; asserts determinism, stickiness, rotation spread,
  `srv-` confinement, `ip-` pinning, re-home after eviction, and each of the **4** codes the pool
  itself can return: `no-slaves-connected`, `slave-not-found`, `pool-empty`,
  `address-not-in-pool`. `address-slave-dead` is produced by `proxyServer.js`, not the pool —
  cover it in `test/integration/lifecycle.test.js` by evicting a slave between allocation and
  dispatch);
  `test/integration/multiSlave.test.js` — two slaves in-process via `startPair`, slave 1 with
  `IPV6_ADDRESSES=::1`, slave 2 with `IPV6_ADDRESSES=::1` but distinct `SLAVE_NAME`s, and assert:
  (a) 100 `rotate` requests reach **both** slaves (assert via a per-slave request counter exposed by
  `helpers.js`); (b) the same `sess-` token yields the same slave on all 10 requests; (c) two
  different `sess-` tokens reach two different slaves across 20 token pairs; (d) `rotate` yields
  more than one distinct slave in 50 requests; (e) `srv-<name>` never leaves that slave in 20
  requests; (f) `ip--1` pins; (g) killing slave 1 makes a session that was on slave 1 succeed on
  slave 2 within one request.

→ **Accept P3:** `npm test` passes. `/healthz` on a master with two slaves reports
`slavesAlive: 2` and the summed `addresses`. `npm run doctor --role=slave` on a machine with IPv6
disabled fails at check 4 with a readable message and exit 1.
`curl -sS -x http://john.sess-a:pw@127.0.0.1:8080 http://127.0.0.1:<echo>/` twice returns the same
slave counter increment; `...sess-b...` returns the other. `grep -rn "getServerName\|ipv6TunnelServer" src/`
returns nothing.

---

## 7. Phase 4 — authentication and hardening

- **P4-01** `src/master/auth.js`. Parse `PROXY_AUTH_USERS` into a `Map<user, sha256(password)>`.
  `verify(header) -> { ok:true, account } | { ok:false, code, message }`: require the header to
  start with `Basic ` (case-insensitive), base64-decode inside try/catch, split on the **first**
  `:`, look up the account, compare `sha256(password)` with `crypto.timingSafeEqual`. Unknown
  account and wrong password both return `auth-invalid` with message `invalid credentials` (do not
  distinguish them — no user enumeration). Missing header ⇒ `auth-required`. Call from
  `proxyServer.js` before selector parsing.
- **P4-02** Same file. `verifyTunnelSecret(secret) -> boolean` comparing
  `sha256(secret)` with `sha256(TUNNEL_SECRET)` via `crypto.timingSafeEqual` (equal length by
  construction). Per-source-IP failure counter: on failure increment
  `Map<ip, { count, firstAt, bannedUntil }>`; if `count >= AUTH_FAIL_MAX` within
  `AUTH_FAIL_WINDOW_MS` set `bannedUntil = now + AUTH_FAIL_BAN_MS` and `logger.warn` naming the IP.
  Check the ban in the socket.io `allowRequest` (P4-05) and drop with an HTTP 403 before upgrade.
  This is the entire abuse story — the README must not claim more.
- **P4-03** `src/shared/config.js` — implement D8 exactly.
- **P4-04** `src/master/streamBridge.js` — maintain `Map<correlationId, slaveId>`. On every inbound
  `proxy:server-data` / `proxy:server-end` / `proxy:connection-error`, if
  `map.get(correlationId) !== socket.data.slaveId` then `logger.warn` naming both ids, evict the
  offending slave (P2-10 path), and ignore the event. Fixes **B15**.
- **P4-05** `src/master/tunnelServer.js` — set the socket.io options to exactly the §3.10 list.
  `allowRequest(req, cb)`: reject with `cb(null, false)` (HTTP 403) if the source IP is banned
  (P4-02); otherwise `cb(null, true)`. Delete `cors`, `requestCert`, `rejectUnauthorized`.
- **P4-06** Enforce `MAX_CONCURRENT_STREAMS` in **both** roles: master refuses new client
  connections with `503` + `Retry-After: 5` (`capacity-exceeded`); slave refuses new
  `proxy:create-connection` / `proxy:request` with `proxy:connection-error` code
  `capacity-exceeded`. `tcpSocket.setNoDelay(true)` on every socket (§3.8).
- **P4-07** Implement D9. If `TUNNEL_TLS_CERT_FILE`/`KEY` are set, create the :8080 listener with
  `tls.createServer({ cert, key })` wrapping the same connection handler (a TLS-wrapped proxy port
  is unusual but specified for completeness — the README must say most clients will not use it). If
  `TUNNEL_TLS_CERT_FILE`/`KEY` are set, attach socket.io to an `https.createServer({ cert, key })`
  instead of `http.createServer()`. Slave: if `PROXY_SERVER` is `wss://` and `TUNNEL_TLS_CA_FILE` is
  set, pass `{ ca: [fs.readFileSync(...)] }` in the socket.io client options. Never set
  `rejectUnauthorized: false` anywhere.
- **P4-08** `test/unit/redact.test.js` — assert that logging a full request head containing
  `Proxy-Authorization: Basic am9objpodG50ZXIy`, a config dump containing a
  `PROXY_AUTH_USERS` password, and a `slave:hello` payload containing `TUNNEL_SECRET` produce
  output with none of those substrings, at every `LOG_LEVEL`.
- **P4-09** `test/integration/auth.test.js` — no credentials ⇒ `407` `auth-required`; wrong password
  ⇒ `407` `auth-invalid`; unknown account ⇒ `407` `auth-invalid` with an identical body to the wrong
  password case; valid credentials ⇒ success. A slave connecting with a wrong `TUNNEL_SECRET` is
  rejected and never appears in `/healthz`. A rogue slave (connected with the right secret, then
  emitting `proxy:server-data` for another slave's `correlationId`) is disconnected and the victim
  stream still completes correctly. `ALLOW_INSECURE_OPEN_PROXY=true` makes `/healthz` report
  `"openProxy":true`.

→ **Accept P4:** `npm test` passes. Starting the master with no `TUNNEL_SECRET` exits 1 with a
message naming `TUNNEL_SECRET`. `curl -sS -o /dev/null -w '%{http_code}' -x http://127.0.0.1:8080
http://127.0.0.1:<echo>/` prints `407`. `grep -rn "origin: '\*'\|requestCert\|rejectUnauthorized: false" src/`
returns nothing. The rogue-slave test passes.

---

## 8. Phase 5 — deployment

- **P5-01** **Delete every Docker asset. Docker support is deferred to a later version (D13).**
  In repo A: `git rm Dockerfile`. In repo B: `git rm Dockerfile`. Delete
  `.github/workflows/main.yml` in **both** repos — it exists only to build and push images, and
  P5-04 writes a new verify-only workflow in its place. Do **not** create `docker-compose.yml`, do
  **not** create a `.dockerignore`, do **not** add a `HEALTHCHECK` anywhere.

  **Why deletion rather than "leave it alone":** after P1 merges the repos there is no top-level
  `index.js` any more (it becomes `bin/master.js`), so the existing `CMD ["node","index.js"]` would
  build an image that crashes on start — and the existing workflow publishes on *every* push to
  `main` with no test gate. Shipping a freshly-broken image under both Docker Hub names is worse
  than shipping none. Deletion is the safe resting state until Docker is re-added properly.

  **Owner manual action** (cannot be done from the repo — record it in the PR description and in
  `CHANGELOG.md`): on hub.docker.com, mark both `heysmmprovider/smm-panel-ipv6-proxy` and
  `heysmmprovider/smm-panel-proxy-master` as deprecated or unpublish them, and set each repository
  description to `Deprecated - Docker support planned for a future release. Install from source:
  https://github.com/heysmmprovider/smm-panel-ipv6-proxy`. The published images still contain the
  old 1.x code; the README must not suggest they work with 2.x.
- **P5-02** **REMOVED — `docker-compose.yml` is out of scope (D13). Do nothing for this task.** The
  ID is retained so that every other task ID in this document stays stable.
- **P5-03** Create `deploy/smm-proxy-master.service` and `deploy/smm-proxy-slave.service`. Master:
  ```ini
  [Unit]
  Description=SMM IPv6 Proxy - master gateway
  Documentation=https://github.com/heysmmprovider/smm-panel-ipv6-proxy
  After=network-online.target
  Wants=network-online.target

  [Service]
  Type=simple
  User=smmproxy
  Group=smmproxy
  WorkingDirectory=/opt/smm-panel-ipv6-proxy
  EnvironmentFile=/etc/smm-proxy/master.env
  ExecStart=/usr/bin/node /opt/smm-panel-ipv6-proxy/bin/master.js
  Restart=always
  RestartSec=3
  StandardOutput=journal
  StandardError=journal
  SyslogIdentifier=smm-proxy-master
  StateDirectory=smm-proxy
  NoNewPrivileges=true
  ProtectSystem=strict
  ProtectHome=true
  PrivateTmp=true

  [Install]
  WantedBy=multi-user.target
  ```
  Slave: identical except `Description=SMM IPv6 Proxy - IPv6 connector`,
  `EnvironmentFile=/etc/smm-proxy/slave.env`, `ExecStart=…/bin/slave.js`,
  `SyslogIdentifier=smm-proxy-slave`. Add to `README.md` §Deployment the exact setup commands:
  `useradd --system --no-create-home --shell /usr/sbin/nologin smmproxy`,
  `install -d -o smmproxy -g smmproxy /etc/smm-proxy`, copy units to
  `/etc/systemd/system/`, `systemctl daemon-reload`, `systemctl enable --now smm-proxy-master`.
- **P5-04** Create `.github/workflows/main.yml` as a **single verify-only job — no image build, no
  publish, no secrets (D13)**. Exact content:
  ```yaml
  name: verify

  on:
    push:
      branches: [main]
    pull_request:

  permissions:
    contents: read

  jobs:
    verify:
      runs-on: ubuntu-latest
      steps:
        - uses: actions/checkout@v4
        - uses: actions/setup-node@v4
          with:
            node-version: 20
            cache: npm
        - run: npm ci
        - run: npm run check
        - run: npm test
  ```
  No `docker/*` action may appear anywhere in `.github/`. `scripts/check-syntax.js` already exists
  from P1-05 — do not recreate it.
- **P5-05** Verify the real deployment path end to end (this replaces the old Docker smoke test). On
  a clean Ubuntu 22.04 VM with a routed IPv6 prefix, run these ten steps in order and paste the
  **actual** output of each into the PR description:
  1. `sudo useradd --system --no-create-home --shell /usr/sbin/nologin smmproxy`
  2. `git clone <repo> && cd smm-panel-ipv6-proxy && npm ci`
  3. `sudo deploy/add-ipv6-addresses.sh --iface <iface> --prefix <cidr> --count 6`
  4. `curl -6 --interface <base+2> <DOCTOR_EGRESS_URL>` → must echo `<base+2>`
  5. `sudo install -d -o smmproxy -g smmproxy /etc/smm-proxy`; write `master.env` and `slave.env`
     from `.env.example`; `sudo chmod 600` both; install the two units into `/etc/systemd/system/`;
     `sudo systemctl daemon-reload`
  6. `sudo systemctl enable --now smm-proxy-master` then `sudo systemctl enable --now smm-proxy-slave`
  7. `systemctl is-active smm-proxy-master smm-proxy-slave` → both print `active`
  8. `curl -sS http://127.0.0.1:9090/healthz` → `"slavesAlive":1`
  9. `npm run doctor --role=slave` → final line `verdict: PASS`
  10. `curl -sS -x http://<user>:<pass>@127.0.0.1:8080 https://ifconfig.co/ip` → an IPv6 inside the
      configured prefix
  If any step fails, the README must state precisely which one and include its real output. Never
  claim a deployment path works that you did not run.
- **P5-06** `deploy/add-ipv6-addresses.sh`. `#!/usr/bin/env bash` with `set -euo pipefail`.
  Usage: `add-ipv6-addresses.sh --iface <name> --prefix <cidr> --count <n> [--table <id>] [--dry-run]`.
  Defaults: `--table 100`, `--dry-run` off. Behaviour, in order:
  1. Require root or `sudo -n` availability; else print the exact `sudo` command and exit 1.
  2. Validate `--iface` exists (`ip -6 link show dev <iface>`), `--prefix` parses as CIDR,
     `1 <= --count <= 4096`, `--table` is an integer 1–252.
  3. Print every command it will run before running it. With `--dry-run`, print and exit 0.
  4. For `i` in `2..count+1`: `ip -6 addr add <base+i>/<len> dev <iface>` — starting at **+2**, not
     +1, because `base+1` is the conventional gateway. Skip silently if the address already exists
     (`ip -6 addr show` check) so the script is idempotent.
  5. `ip -6 rule add from <base>/<len> lookup <table>` (skip if present).
  6. `ip -6 route add default via <base+1> dev <iface> table <table>` (skip if present).
  7. Print a verification block: `curl -6 --interface <base+2> <DOCTOR_EGRESS_URL>` for the first
     three addresses, and the reminder to add the gateway to `IPV6_EXCLUDE`.
  Then write `docs/IPV6_HOST_SETUP.md` with, in this order: (a) how to confirm a prefix is routed to
  the host at all (`ip -6 route get <addr-in-prefix>`); (b) single-prefix setup using the script;
  (c) **multi-prefix setup** — one `--table` per prefix, explaining that stacking
  `ip -6 route add default via …` without tables does not work and that repo A's old README was
  wrong; (d) required sysctls: `net.ipv6.conf.all.forwarding=1`,
  `net.ipv6.conf.<iface>.accept_ra=0` when statically configuring; (e) the verification recipe
  `curl -6 --interface <addr> https://ifconfig.co/ip` must echo `<addr>`; (f) a mapping table from
  `IPV6_MODE` to when to use it, including that a /48 cannot be enumerated so `count` is required.
- **P5-07** `docs/TROUBLESHOOTING.md` — a `| Symptom | Cause | Fix |` table with at least these rows,
  each fix a concrete command or config change: `EADDRNOTAVAIL`; `ENETUNREACH`; `407 auth-required`;
  `407 auth-invalid`; `407 selector-invalid`; `502 tunnel-disconnected`; `503 no-slaves-connected`;
  `503 pool-empty`; `503 capacity-exceeded`; slave connects but advertises 0 addresses; two slaves
  with the same name; master sees the slave but requests hang; `systemctl status` shows the slave
  restarting every 3s (mismatched `TUNNEL_SECRET`, or `PROXY_SERVER` unreachable);
  `npm run doctor` egress test returns a different IP than the bound address; master restarts and
  every session changes IP (explain D-decision: in-memory sessions, expected).
- **P5-08** `docs/ARCHITECTURE.md` (the §0 diagram with roles correct, the component
  responsibilities from §3.1, the stream lifecycle from §3.9) and `docs/PROTOCOL.md` (the §3.2 tables
  verbatim plus §3.10's handshake). Add `test/unit/protocolDoc.test.js`: read `docs/PROTOCOL.md` and
  assert that **every** value in `EVENTS` from `src/shared/protocol.js` appears in the file, and that
  no `` `slave:`` or `` `proxy:`` backticked token in the doc is absent from `EVENTS`.

→ **Accept P5:** `npm run check && npm test` pass. `bash -n deploy/add-ipv6-addresses.sh` passes and
`--dry-run` prints the commands without executing any. `systemd-analyze verify
deploy/smm-proxy-master.service deploy/smm-proxy-slave.service` reports no errors.
`git ls-files | grep -iE 'dockerfile|docker-compose|dockerignore'` returns **nothing** in either repo.
`grep -rniE 'docker' .github/ src/ bin/ deploy/` returns nothing. The ten-step P5-05 run succeeds on
a clean Ubuntu 22.04 VM following **only** the README, with its real output pasted into the PR
description. CI goes red on a deliberately broken test pushed to a branch (prove it).

---

## 9. Phase 6 — usability for a stranger

- **P6-01** Write README §`Quick start` as a numbered, copy-pasteable sequence with the **expected
  output of every command** shown in a fenced block: clone → `nvm use` → `npm ci` →
  `cp .env.example .env` → generate the two secrets with
  `openssl rand -hex 24` → set `PROXY_AUTH_USERS` → start the master → start the slave on the IPv6
  box → `npm run doctor --role=slave` → `curl -sS http://127.0.0.1:9090/healthz` →
  `curl -sS -x http://john:<pass>@<master>:8080 https://ifconfig.co/ip`. Target: a reader with one
  master VPS and one IPv6 VPS reaches a working proxied request without asking a question.
- **P6-02** Write README §`Choosing an exit IPv6` as a table: intent → exact proxy URL, covering
  all four §3.3 modes, plus the spelled-out SMM case ("20 stable IPs for 20 accounts from one
  credential" ⇒ `john.sess-ig01` … `john.sess-ig20`). Then four client examples, each complete and
  runnable: `curl -x`, Python `requests` with `proxies=`, Node `https-proxy-agent`, PHP
  `CURLOPT_PROXY` + `CURLOPT_PROXYUSERPWD`.
- **P6-03** Write README §`Limitations` with exactly these bullets: single master, no HA, no
  clustering (a master restart drops every tunnel and re-homes every session); sessions are
  in-memory, so a restart changes every exit IP; IPv6 egress only, never IPv4 (D11); HTTP and HTTPS
  `CONNECT` only — no SOCKS5, no UDP, no HTTP/2, no HTTP/3, no WebSocket-over-UDP; one extra hop of
  latency through the tunnel; no per-user accounting, quotas or bandwidth stats (D7); the tunnel is
  cleartext unless TLS is configured (D9); block sizes larger than 4096 addresses per prefix are
  capped at `IPV6_PER_PREFIX_COUNT`; **there is no Docker image and no compose file** — install from
  source or use the supplied systemd units, container support is planned for a future release (D13).
- **P6-04** Create `CHANGELOG.md` with a `## 2.0.0` entry listing: the repo merge, the corrected
  roles, multi-slave routing, sticky sessions, the selector grammar, authentication, and
  `PROTOCOL_VERSION 2` (**breaking** — 1.x slaves cannot talk to a 2.x master). Add a
  `## 1.0.0` entry describing the pre-merge state. In the `## 2.0.0` entry also record the **Removed**
  item: Docker image and publish workflow deleted, container support deferred (D13), plus the owner's
  Docker Hub deprecation action from P5-01. Set `package.json` `"version": "2.0.0"`.
  Then add a final `## Planned — unscheduled` section listing Docker image + `docker-compose.yml`
  (D13) and master HA / clustering. **Attach no version number to these.** 2.0.0 is already the
  breaking merge release, so labelling Docker "version 2" would collide; the owner assigns the number
  when he schedules it.
  Bump policy, stated at the top of the file: semver; a `PROTOCOL_VERSION` change is always a major.
- **P6-05** Create `.github/ISSUE_TEMPLATE/bug_report.yml` (GitHub issue-form YAML) with required
  fields: version (`npm pkg get version`), role, `npm run doctor` output (required, textarea),
  `/healthz` JSON (required, textarea), config with secrets redacted (required, textarea), expected
  vs actual, and a checkbox confirming the reporter read `docs/TROUBLESHOOTING.md`. And
  `config_help.yml` with: role, `IPV6_MODE`, `npm run doctor` output, and the exact question.

→ **Accept P6:** For each capability claim in the README, point at the file or test that backs it —
produce that mapping as a comment in the PR description. A reader with no context can complete the
quick start. `CHANGELOG.md` exists and `package.json` reads `2.0.0`. Both issue templates render
(`github issue forms` YAML lint: valid YAML, every field has `id`, `type` and `attributes.label`).

---

## 10. Definition of done

- [ ] One repo; roles named correctly in the repo, README, `package.json` and CI.
- [ ] Repo B is a pointer; its workflow and its `Dockerfile` are deleted (D13).
- [ ] `package-lock.json` and `.env.example` committed; `.gitignore` unmodified.
- [ ] `npm test` runs the 6 unit + 4 integration files and passes; no `exit 1` placeholder.
- [ ] B1–B18 all fixed, each traceable to a passing test or a grep assertion in an `→ Accept` block.
- [ ] Two slaves with different blocks both serve traffic through one master (proven by a test).
- [ ] Sticky sessions hold an IPv6 for the TTL; `rotate`, `srv-`, `ip-` behave per §3.3/§3.7.
- [ ] A slave that dies, or a hostname collision, cannot silently blackhole a request.
- [ ] Both ports require a shared secret by default; the escape hatch is loud and in `/healthz`.
- [ ] Cross-slave stream injection is refused (passing test).
- [ ] Credentials never reach an upstream server (B17, passing test).
- [ ] RSS bounded under 200 concurrent throttled streams (B9, passing test).
- [ ] Streams idle-timeout, half-close and never leak (no missing `.destroy()`).
- [ ] `/healthz` on `127.0.0.1:9090` in both roles.
- [ ] `npm run doctor` diagnoses host IPv6 misconfiguration in both roles.
- [ ] No Docker asset exists in either repo (D13); `git ls-files | grep -i docker` is empty; the
      README states container support is planned for a future release; the owner has deprecated both
      Docker Hub images (manual action recorded in the PR description).
- [ ] The ten-step bare-metal run of P5-05 passed on a clean VM, with real output in the PR.
- [ ] CI is verify-only and green; actions current; no `docker/*` action present.
- [ ] `docs/` contains ARCHITECTURE, PROTOCOL, IPV6_HOST_SETUP, TROUBLESHOOTING; PROTOCOL is
      enforced in sync with `protocol.js` by a test.
- [ ] README: technical first, marketing last, zero unsupported claims.
- [ ] `npm run check` clean; runtime deps are exactly the four in rule 2.

---

## 11. Deferred / found-but-not-fixed

Add rows here for anything you find outside your current task. Do not fix it. The owner has declined
low-yield hygiene work before, so state the cost honestly rather than padding this list.

| Item | Why deferred |
|---|---|
| High availability / multiple masters / master clustering | Out of scope; documented as a limitation in P6-03 |
| Persisting sessions across master restarts (Redis/sqlite) | Adds a dependency; in-memory + re-home is acceptable for a single operator (D6) |
| SOCKS5 / UDP / HTTP2 / HTTP3 | Not requested; HTTP + HTTPS CONNECT covers the use case |
| Per-user accounting, quotas, billing, block allowlists | Excluded by D7 |
| ESLint / Prettier | Owner declined hygiene tooling; `npm run check` + tests are the gate (D19) |
| Publishing to npm | Not wanted; `"private": true` (P1-11) |
| **All Docker work** — Dockerfile, `docker-compose.yml`, `.dockerignore`, image build/publish, multi-arch, non-root user, `HEALTHCHECK`, init process | **Owner deferred it to a later version (D13).** P5-01 deletes the existing assets so a broken image cannot be auto-published after the merge. §1.5 keeps the findings list so the future work starts from known facts |
| Deprecating / unpublishing the two existing Docker Hub images | Needs the owner's hub.docker.com login; recorded as a manual action in P5-01 |
| IPv4 egress fallback | Excluded by D11 |
| Migrating repo B's git history into repo A | Excluded by D2 |
| Metrics endpoint (Prometheus) beyond `/healthz` | Not requested; `/healthz` + `doctor` answer the operator's real questions |
| Plain-HTTP keep-alive: only the **first** request of a proxy connection gets its head rewritten (P2-17). Later requests on the same client connection are forwarded byte for byte, so `Proxy-Authorization` (the proxy password) reaches the target again, and a second request may name a different host than the one the slave connected to. `CONNECT` is unaffected | P2-17 specifies a first-head rewrite only. Fixing it needs per-request HTTP framing on the master (or forcing `Connection: close`, which P2-17 forbids by requiring the head to be preserved). Real cost: a security-relevant edge for clients that reuse one proxy connection for several plain-HTTP requests |
| `IPV6_MODE=count` can enumerate addresses past the end of a small prefix (e.g. `/127` with `IPV6_PER_PREFIX_COUNT=8`); §3.6 says not to skip anything | Spec'd behaviour; the extra addresses fail later with `address-not-local`. Cheap to fix (clamp to the prefix size) once the owner decides it is wanted |
| Error responses can be lost when the client still has unread pipelined bytes at the moment the socket is destroyed (RST instead of a clean FIN; no lingering close) | §0.3 says `end()` then `destroy()`; implemented as `end(response, destroy)` so the response is flushed first. A lingering close is extra work with low yield |
| A slave whose `HEALTH_PORT` is taken exits 1 at start (fail-fast). With the default `9090` in both roles that is what happens when master and slave share one machine | Consistent with the fail-fast config rules; documented in the README quick start. Trial setups on one host must set a different `HEALTH_PORT` |

## 12. Blocked / unspecified

If you cannot proceed on a task because this document does not specify something, add a row here —
`Task ID | Exact question | What you did instead (must be: skip and continue with other tasks)` —
and keep working. Do not guess.

| Task | Question | Action taken |
|---|---|---|
| P1 (whole phase) / Rule 3 | The phase gates cannot be satisfied in order: the P1 acceptance requires :9090 bound, but the health server is P3-10; P2-14 says "§3.4 exactly" (both secrets mandatory) but D8 is P4-03; P2-16's harness needs P3 address discovery (`IPV6_MODE=list`), the hello handshake and the selector/credential model. | Phase 1 was done and its checks run on their own (everything except the :9090 bind, **NOT RUN** until the health server existed). Phases 2, 3 and 4 were then implemented together in their final form and **each phase's acceptance checks were run against the final tree** |
| P1-05 | Read `ROLE` in `bin/`? D3 says the role is the entrypoint and `.env.example` (exact content) has no `ROLE`. | `bin/master.js` is always `master`, `bin/slave.js` always `slave`; `ROLE` is not read |
| P1-01 / P1-05 | A TODO-only `config.js` cannot provide the `load(role)` that `bin/*` must call in Phase 1. | Phase-1 placeholder `load`, replaced by the real P2-14 implementation |
| P1-05 / D18 | `"test": "node --test test/"` fails on Node ≥ 21 (a directory operand is no longer expanded: `Cannot find module …/test`); the owner's machine only has Node 24. | Script is `node --test` (auto-discovers `test/` on Node 20 and on 24). Revert to `node --test test/` if only Node 20 is ever used |
| P1-09, P5-08 | "the §0-style diagram" / "the §0 diagram": §0 contains no diagram. | Drew one (based on repo B's README diagram, roles corrected) in the README and `docs/ARCHITECTURE.md` |
| §3.3 | `ip--1` is said to decode to `::1`, but by the rule `ip-<DASHED>` the dashed `::1` is `--1`, i.e. `ip---1`. Test (f) uses `ip--1`. | `fromDashed` also accepts a single leading dash as `::`; both `ip--1` and `ip---1` decode to `::1` |
| §3.3 vs §3.5 | An unknown mode is `selector-invalid` (message `unknown mode`) in §3.3 but the enum has `mode-invalid` ("mode prefix not one of the four"). | Followed §3.3; `mode-invalid` stays in the enum and is never produced |
| §3.6 vs P2-16 | §3.6 drops loopback in every mode and the default `IPV6_EXCLUDE` contains `::1`, but the harness must advertise `::1` with `IPV6_MODE=list`. Also "all four modes" (there are three). | The hard loopback/link-local drop applies to `auto` (interface scan) only; `list` and `count` honour `IPV6_EXCLUDE` only (plus IPv4-mapped rejection at parse). The harness sets `IPV6_EXCLUDE=fe80::/10` |
| P3-01 | `normalize` "zero-padded groups" vs every example (`2a13:3380:0:0:0:0:0:1`). | Unpadded lowercase groups, as in all examples |
| §3.7 | `h = (h * 16777619) >>> 0` loses precision in JS doubles, so it is not FNV-1a. `rrCounter` is called "module-level". | `Math.imul` (exact 32-bit FNV-1a); `rrCounter` is a per-pool closure (identical with one pool per process, deterministic in tests) |
| §3.8 | Overflow is described as emitting `proxy:connection-error`, which is S→M only. | Master-detected overflow sends `proxy:abort` (M→S); slave-detected overflow sends `proxy:connection-error` (S→M); both code `stream-buffer-overflow` |
| §3.9 | "A stream ends on the first of `proxy:client-end` / `proxy:server-end`" contradicts P2-08/P2-09 (half-close). | End events half-close; the stream ends when both directions ended, on error/abort/close, or on idle. Queued bytes are flushed before the client socket is destroyed |
| P4-04 | Literal `map.get(id) !== slaveId` also fires for a `correlationId` that is simply unknown (a stream that just closed), which would evict healthy slaves on a benign race. | Unknown ids are ignored; only an id owned by another slave evicts the sender |
| P2-09 | Which `code` goes in `proxy:abort` when the client itself closes? None fits. | `upstream-reset` with message `client closed the connection` |
| §3.10 | `reason` for a hello with an invalid `slaveId`/`slaveName`/`ips` is unspecified. | `hello-invalid: <field>` (not one of the §3.5 codes, never sent to a client) |
| D8 / P4-01 | Open mode (`ALLOW_INSECURE_OPEN_PROXY=true`) with no `Proxy-Authorization` header: no account to derive the sticky session or selector from. | Still `407 auth-required`; open mode only skips the password check |
| P4-07 | Says the :8080 TLS listener uses `TUNNEL_TLS_CERT_FILE`/`KEY` and the tunnel uses the same variables. §3.4 defines `TLS_CERT_FILE`/`TLS_KEY_FILE` for the proxy port. | `TLS_*` for the proxy port, `TUNNEL_TLS_*` for the tunnel (the only reading that gives both variables a purpose) |
| P3-11 | `npm run doctor --role=slave` is swallowed by npm (it becomes `npm_config_role`); "neither" in the role inference is undefined. | Doctor reads `--role=` from argv **and** `npm_config_role`; without a role: `PROXY_SERVER` set ⇒ slave, any of `PROXY_AUTH_USERS`, `ALLOW_INSECURE_OPEN_PROXY`, `PROXY_PORT`, `WS_PORT`, `PROXY_HOST`, `WS_HOST` set ⇒ master, else usage and exit 2 |
| §3.5, §0.3, §0.4 | The `describe()` texts are not given; the `status` value of a 503 `/healthz` is not given. | Wrote short lowercase messages in `errors.js`; `status` is always `"ok"` (the only value shown) |
| §3.3 / README | The documented example password `hunter2` is 7 characters; `PROXY_AUTH_USERS` requires 8–128, so that URL cannot work. | README examples use `change-me-please` (the value in `.env.example`); the tests use `test-password-1` |
| P2-04, P3-08, P3-10, P3-02 | Function placement and signatures: `armIdleTimer` lives in `streamBridge.js` (not `proxyServer.js`); the selector/head parsers are exported from `proxyServer.js`; `startHealthServer` takes a third `{host, port, logger}` argument; `createDiscovery` gained `onChange`/`rescan`/`scan`; registry/sessions/auth gained `stop()`, registry gained `onEvict()`; `config.js` exports `parse`, `redactConfig`, `CONSTANTS`. | Additive only; every spec'd export exists with its spec'd behaviour |
| §0 rule 1, §10 | Rule 1 names "## 8" and "## 7" but the tables are §12 and §11; the Definition of done says "6 unit files" but §3.1 lists 7. | Used §12/§11; created all 7 unit files |
| P5-05, P5-03/P5 accept, P5-04/P5 accept | **NOT RUN:** the ten-step clean-Ubuntu-22.04 VM run (no VM); `systemd-analyze verify` (no systemd on macOS); "CI goes red on a deliberately broken test" and CI green (nothing was pushed). Also **NOT RUN:** the non-dry-run path of `deploy/add-ipv6-addresses.sh` (no Linux `ip`); running under Node 20 (only Node 24 installed). | Everything else was run; results are in the final report. The README states no deployment path as verified that was not run |
