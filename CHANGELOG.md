# Changelog

Versioning is semver. A change of `PROTOCOL_VERSION` (see `src/shared/protocol.js`) is always a major release, because master and slaves of different protocol versions cannot talk to each other.

## 2.0.0

Not yet tagged.

### Changed (breaking)

- **`PROTOCOL_VERSION` 2.** The tunnel protocol changed: slaves say `slave:hello` with a shared secret and their addresses, streams carry half-close and abort events, and data events use acknowledgements for backpressure. A 1.x slave cannot talk to a 2.x master and vice versa; upgrade both roles together. The full wire format is in `docs/PROTOCOL.md`.
- **Authentication is mandatory.** The master refuses to start without `TUNNEL_SECRET` (slaves authenticate to the master) and `PROXY_AUTH_USERS` (clients authenticate to the proxy port). The escape hatch `ALLOW_INSECURE_OPEN_PROXY=true` prints a warning on every start and shows `"openProxy":true` in `/healthz`. In 1.x the proxy port had no authentication at all and the client's "password" was used as the exit IPv6 address.
- **Clients no longer type an IPv6 address.** The exit is chosen by the username: `ACCOUNT`, `ACCOUNT.sess-<TOKEN>`, `ACCOUNT.rotate`, `ACCOUNT.srv-<SLAVE_NAME>`, `ACCOUNT.ip-<DASHED>`. See the README, "Choosing an exit IPv6".
- **Entrypoints and configuration.** `node index.js` is replaced by `npm run start:master` (`bin/master.js`) and `npm run start:slave` (`bin/slave.js`). Configuration is validated at boot; any invalid value prints `config: <message>` and exits 1. See `.env.example`.
- **Egress is IPv6 only.** Both slave paths connect with `family: 6`. There is no IPv4 fallback.
- **Node.js 20 or newer** is required.

### Added

- **One repository.** The master (formerly in this repository, named as if it were the slave) and the slave (formerly `smm-panel-proxy-master`) now live in one package. The roles are named correctly in the repository, README, `package.json` and CI. `smm-panel-proxy-master` is reduced to a pointer README.
- **Multi-slave routing.** The master keeps a live pool of every connected slave and the addresses each one advertises (`IPV6_MODE=auto|list|count`). Slaves are keyed by a persistent `SLAVE_ID`; a duplicate hostname no longer collapses two slaves into one.
- **Sticky sessions.** A session keeps its slave and exit address for `SESSION_TTL_SECONDS`, and is re-homed transparently when its slave disappears.
- **Selector grammar** for the username (session, rotate, per-server, pinned address).
- **Health endpoint** `GET /healthz` on `HEALTH_HOST:HEALTH_PORT` (default `127.0.0.1:9090`) in both roles.
- **`npm run doctor`** for host diagnosis: Node version, IPv6 stack, discovered addresses, an egress request from every address and tunnel reachability.
- **Optional TLS** on the proxy port and on the tunnel (`TLS_*`, `TUNNEL_TLS_*`, `TUNNEL_TLS_CA_FILE`).
- Leveled logging (`LOG_LEVEL`, `LOG_JSON`) with secret redaction; graceful shutdown on `SIGTERM` and `SIGINT`.
- Deployment: systemd units in `deploy/`, `deploy/add-ipv6-addresses.sh`, `docs/IPV6_HOST_SETUP.md`, `docs/TROUBLESHOOTING.md`, `docs/ARCHITECTURE.md`, `docs/PROTOCOL.md`.
- Tests (`node --test`, no test framework) and a verify-only CI workflow; `package-lock.json`, `.env.example` and `.nvmrc` are committed.

### Fixed

- Client connections were killed after 100 seconds regardless of activity; streams now end on `STREAM_IDLE_TIMEOUT_SECONDS` of silence (B1).
- `proxy:connected` was sent before the upstream connect finished, so the client got `200` for a connection that could still fail (B2).
- A body chunk could be written before the request head on plain HTTP (B3).
- Ports other than 443 were broken for `CONNECT`, and `host:port` was used as the host for plain HTTP (B4).
- A request head split across TCP segments produced a bogus `407` (B5), and an unterminated head could grow without bound (B18: 64 KiB cap, then `431`).
- Error responses used LF line endings without `Content-Length`, and upstream errors were reported as `500` (B6).
- A dead slave stayed registered and requests to it hung (B7); dead streams were never destroyed and an upstream FIN never reached the client (B8).
- No backpressure anywhere: fast sources could grow memory without bound (B9).
- Plain HTTP requests did not force IPv6 (B10).
- The master had no `uncaughtException` / `unhandledRejection` handlers (B11); the unused express dependency and other junk dependencies were removed (B12, B14).
- A slave without `PROXY_SERVER` printed an error and idled forever instead of exiting non-zero (B13).
- Any slave could inject bytes into another slave's client stream (B15).
- Per-connection heartbeat logging at info level forever, without levels or redaction (B16).
- The client's `Proxy-Authorization` (the proxy password) was forwarded to the target website (B17).

### Removed

- The Docker image and its publish workflow. Both `Dockerfile`s and both Docker-publish workflows were deleted; container support is deferred to a later release (see Planned below). Deployment is bare Node plus the systemd units.
- **Manual action for the repository owner:** on hub.docker.com, mark both `heysmmprovider/smm-panel-ipv6-proxy` and `heysmmprovider/smm-panel-proxy-master` as deprecated or unpublish them, and set each repository description to `Deprecated - Docker support planned for a future release. Install from source: https://github.com/heysmmprovider/smm-panel-ipv6-proxy`. The published images still contain the old 1.x code and do not work with 2.x.

## 1.0.0

The state before the merge: two repositories that were named the wrong way round.

- `smm-panel-ipv6-proxy` contained the master (proxy listener on :8080 and socket.io server on :3000) although its README called it the slave connector.
- `smm-panel-proxy-master` contained the slave (a socket.io client that dials the master and opens the IPv6 connections) although its README called it the master.
- No authentication on either port, last-connected-wins routing, no tests, no lock file, untested Docker images published on every push.

## Planned — unscheduled

- Docker image and `docker-compose.yml`.
- Master high availability / clustering.
