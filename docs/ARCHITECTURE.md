# Architecture

## Roles

One package, two entrypoints. The role is chosen by the entrypoint you run: `bin/master.js` or `bin/slave.js`.

```
                 :8080 (HTTP proxy / CONNECT)              :3000 (socket.io tunnel, slaves dial in)
┌───────────┐  ────────────────────────────▶  ┌──────────────────┐  ◀────────────────────────  ┌────────────────────┐
│  Clients  │                                 │      MASTER      │                             │       SLAVE        │
│ (SMM      │  john.sess-ig01:pw@master:8080  │  bin/master.js   │   one tunnel per slave      │   bin/slave.js     │
│  panels)  │                                 │  auth + routing  │   (many slaves allowed)     │  owns IPv6 blocks  │
└───────────┘                                 └──────────────────┘                             └─────────┬──────────┘
                                                                                                         │ connects from a
                                                                                                         │ chosen IPv6 address
                                                                                                         ▼
                                                                                                    Target website
```

The master holds the public ports and all the decisions (who may connect, which exit address a request gets). Slaves hold the IPv6 blocks and do nothing but open the requested upstream connection from the requested address. A slave never listens on a port for traffic; it only dials the master.

## Components

| File | Responsibility |
|---|---|
| `src/shared/protocol.js` | The only definition of event names and `PROTOCOL_VERSION`. |
| `src/shared/config.js` | Environment parsing and validation for both roles, the fixed constants, exit 1 on any invalid value. |
| `src/shared/logger.js` | Leveled text/JSON logger; redacts secrets and credential headers. |
| `src/shared/errors.js` | The closed error-code enum with its HTTP status and default message. |
| `src/shared/ipv6.js` | Parse, normalize, prefix math, dashed form for usernames. |
| `src/master/index.js` | Builds and wires the master; start and graceful shutdown. |
| `src/master/proxyServer.js` | The :8080 listener: request-head parsing, credential check, selector parsing, allocation, dispatch, error responses. |
| `src/master/tunnelServer.js` | The :3000 socket.io server: hello handshake, liveness, slave events, ban check before upgrade. |
| `src/master/slaveRegistry.js` | The live pool of slaves keyed by `slaveId`, their advertised addresses, liveness sweep and eviction callbacks. |
| `src/master/ipPool.js` | Chooses `(slaveId, ipv6)` for a request: sticky sessions, rotation, `srv-` and `ip-` selectors. |
| `src/master/sessions.js` | In-memory sticky sessions with a TTL. |
| `src/master/auth.js` | Client credentials, tunnel secret, per-IP failure ban. |
| `src/master/streamBridge.js` | Every client stream: relay, backpressure, teardown, slave ownership. |
| `src/master/healthServer.js` | `GET /healthz` for the master. |
| `src/slave/index.js` | Builds and wires the slave; start and graceful shutdown. |
| `src/slave/tunnelClient.js` | The outbound socket.io connection: `SLAVE_ID`, hello, heartbeat, reconnects. |
| `src/slave/addressDiscovery.js` | Finds the addresses to advertise (`auto`, `list`, `count`) and watches for changes. |
| `src/slave/egress.js` | Opens upstream sockets from a chosen IPv6 address and relays their bytes. |
| `src/slave/healthServer.js` | `GET /healthz` for the slave. |

## Life of a request

1. The client connects to :8080. The master registers a stream, starts a `HANDSHAKE_TIMEOUT_MS` timer and buffers bytes until the first `\r\n\r\n`. More than 64 KiB without one answers `431`; a timeout answers `408`; an unparseable request line answers `400`.
2. The master checks `Proxy-Authorization` (`407 auth-required` / `auth-invalid`), then parses the username selector (`407 selector-invalid`), then the request target (`400`).
3. `ipPool.allocate` picks a slave and one of its addresses. If nothing fits, the client gets `503` immediately; nobody waits silently.
4. The master emits `proxy:create-connection` (CONNECT) or `proxy:request` (plain HTTP, with the head rewritten so `Proxy-Authorization` and `Proxy-Connection` never reach the target) to that slave only.
5. The slave checks the address is one it advertises and opens `net.connect({ family: 6, localAddress, allowHalfOpen: true })`. For CONNECT it answers `proxy:connected` once the upstream connect succeeded and the master then writes `HTTP/1.1 200 Connection established`. For plain HTTP the head is written immediately and the response simply flows back.
6. Bytes flow as `proxy:client-data` and `proxy:server-data`. A half-close travels as `proxy:client-end` / `proxy:server-end`.
7. The stream ends when both directions have ended, when either socket closes or errors, on `proxy:connection-error` / `proxy:abort`, or when it has been idle for `STREAM_IDLE_TIMEOUT_SECONDS`.

## Stream teardown

A stream ends on the first of: both halves ended, `proxy:connection-error`, `proxy:abort`, a client or upstream socket `close` / `error`, or the idle timer. Teardown is idempotent (a `closed` flag guards it) and always, in this order:

1. clear the idle timer;
2. remove the `correlationId` from the owning map;
3. `destroy()` both sockets (never `end()` alone);
4. give back the stream's bytes to the per-tunnel counters and re-evaluate backpressure;
5. if the client is still in the head phase (nothing answered yet), the mapped HTTP error response is written first, then the socket is ended and destroyed.

The master listens with `allowHalfOpen: true`, and slave upstream sockets use `allowHalfOpen: true`, so a FIN from one side does not destroy the other side before its own FIN arrives. The idle timer is reset on every byte in either direction.

## Backpressure

Each emit of `proxy:client-data` or `proxy:server-data` adds its length to the stream's `bufferedBytes` and to the tunnel's `connBufferedBytes`; the acknowledgement callback subtracts it again once the receiver has written the bytes to its socket.

| Threshold | Bytes | Effect |
|---|---|---|
| `STREAM_PAUSE_BYTES` | 4 MiB | pause the TCP socket that feeds the stream |
| `STREAM_RESUME_BYTES` | 1 MiB | resume it |
| `STREAM_ABORT_BYTES` | 32 MiB | destroy the stream, `stream-buffer-overflow` |
| `CONN_PAUSE_BYTES` | 64 MiB | pause every socket feeding that tunnel |
| `CONN_RESUME_BYTES` | 16 MiB | resume them |

The receiving side also aborts a stream whose socket write queue passes `STREAM_ABORT_BYTES`, which protects it from a peer that ignores the acknowledgements. `setNoDelay(true)` is set on every client and upstream socket.

## Routing state

- **Registry** — `slaveId` (a UUID persisted by the slave in `SLAVE_ID_FILE`) is the key; `slaveName` is only a label and may repeat. Slaves are iterated sorted by `slaveId`, which makes allocation deterministic.
- **Sessions** — `sess:<token or account>` and `srv:<name>:<account>` map to `(slaveId, ipv6, expiresAt)`. A hit is used only if the slave is still alive and still advertises that address; otherwise the session is re-homed with a round-robin slave choice and an address chosen by a 32-bit FNV-1a hash of the session key. Sessions live in memory: a master restart changes every exit IP.
- **Ownership** — the master remembers which slave owns each `correlationId`. A slave that sends `proxy:server-data`, `proxy:server-end` or `proxy:connection-error` for a stream owned by another slave is evicted and the event ignored.
- **Eviction** — for any reason (disconnect, liveness timeout, duplicate `slaveId`, ownership violation) the slave leaves the registry, its streams fail with `tunnel-disconnected` (`502`), its sessions are dropped and its socket is closed.

## Shutdown

On `SIGTERM` or `SIGINT` each role stops accepting new work, waits up to 10 seconds for in-flight streams to end, destroys the remainder and exits 0. An uncaught exception or unhandled rejection is logged with its stack and exits 1, so systemd's `Restart=always` can do its job.
