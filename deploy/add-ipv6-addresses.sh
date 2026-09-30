#!/usr/bin/env bash
# Adds a block of IPv6 addresses from a routed prefix to an interface and sets up
# source-based policy routing for it. Idempotent. base+1 is left alone: it is the
# conventional gateway, so addresses start at base+2.
#
# Usage: add-ipv6-addresses.sh --iface <name> --prefix <cidr> --count <n> [--table <id>] [--dry-run]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IPV6_MODULE="$SCRIPT_DIR/../src/shared/ipv6.js"

IFACE=""
PREFIX=""
COUNT=""
TABLE="100"
DRY_RUN="false"
ORIGINAL_ARGS=("$@")

usage() {
    echo "Usage: $0 --iface <name> --prefix <cidr> --count <n> [--table <id>] [--dry-run]" >&2
    echo "  --iface   network interface that receives the addresses" >&2
    echo "  --prefix  routed IPv6 prefix, e.g. 2a13:3380::/29" >&2
    echo "  --count   number of addresses to add, 1-4096 (starting at base+2)" >&2
    echo "  --table   routing table id for the policy rule, 1-252 (default 100)" >&2
    echo "  --dry-run print the commands and exit without running anything" >&2
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --iface) IFACE="${2:-}"; shift 2 ;;
        --prefix) PREFIX="${2:-}"; shift 2 ;;
        --count) COUNT="${2:-}"; shift 2 ;;
        --table) TABLE="${2:-}"; shift 2 ;;
        --dry-run) DRY_RUN="true"; shift ;;
        -h|--help) usage; exit 0 ;;
        *) echo "unknown argument: $1" >&2; usage; exit 1 ;;
    esac
done

if [ -z "$IFACE" ] || [ -z "$PREFIX" ] || [ -z "$COUNT" ]; then
    usage
    exit 1
fi

# 1. root or passwordless sudo
SUDO=""
if [ "$DRY_RUN" != "true" ] && [ "$(id -u)" -ne 0 ]; then
    if sudo -n true 2>/dev/null; then
        SUDO="sudo"
    else
        echo "This script must run as root. Run it again with:" >&2
        echo "  sudo $0 ${ORIGINAL_ARGS[*]}" >&2
        exit 1
    fi
fi

# 2. validate arguments
if ! command -v node >/dev/null 2>&1; then
    echo "node is required (Node 20, see .nvmrc): the script reuses src/shared/ipv6.js for IPv6 arithmetic" >&2
    exit 1
fi
if ! [[ "$COUNT" =~ ^[0-9]+$ ]] || [ "$COUNT" -lt 1 ] || [ "$COUNT" -gt 4096 ]; then
    echo "--count must be an integer from 1 to 4096 (got '$COUNT')" >&2
    exit 1
fi
if ! [[ "$TABLE" =~ ^[0-9]+$ ]] || [ "$TABLE" -lt 1 ] || [ "$TABLE" -gt 252 ]; then
    echo "--table must be an integer from 1 to 252 (got '$TABLE')" >&2
    exit 1
fi
if command -v ip >/dev/null 2>&1; then
    if ! ip -6 link show dev "$IFACE" >/dev/null 2>&1; then
        echo "interface '$IFACE' does not exist (ip -6 link show dev $IFACE failed)" >&2
        exit 1
    fi
elif [ "$DRY_RUN" = "true" ]; then
    echo "note: the 'ip' command is not available here; skipping the interface check (dry run)" >&2
else
    echo "the 'ip' command (iproute2) is required" >&2
    exit 1
fi

# Plan: line 1 = normalized "base/len", line 2 = gateway (base+1), then base+2 .. base+count+1.
if ! PLAN="$(node -e '
const ipv6 = require(process.argv[1]);
const cidr = process.argv[2];
const count = Number(process.argv[3]);
const p = ipv6.parsePrefix(cidr);
if (!p.ok) { process.stderr.write("--prefix is not a valid IPv6 CIDR: " + cidr + " (" + p.reason + ")\n"); process.exit(1); }
if (p.len < 1 || p.len > 126) { process.stderr.write("--prefix length must be 1-126 to leave room for a gateway and addresses\n"); process.exit(1); }
const out = [p.address + "/" + p.len, ipv6.bytesToText(ipv6.add(p.base, 1))];
for (let i = 2; i <= count + 1; i++) out.push(ipv6.bytesToText(ipv6.add(p.base, i)));
process.stdout.write(out.join("\n") + "\n");
' "$IPV6_MODULE" "$PREFIX" "$COUNT")"; then
    exit 1
fi

BASE_CIDR="$(printf '%s\n' "$PLAN" | sed -n '1p')"
GATEWAY="$(printf '%s\n' "$PLAN" | sed -n '2p')"
PREFIX_LEN="${BASE_CIDR##*/}"
ADDRESSES=()
while IFS= read -r addr; do
    ADDRESSES+=("$addr")
done < <(printf '%s\n' "$PLAN" | sed -n '3,$p')

# 3. print every command before running any of them
COMMANDS=()
for addr in "${ADDRESSES[@]}"; do
    COMMANDS+=("ip -6 addr add $addr/$PREFIX_LEN dev $IFACE")
done
COMMANDS+=("ip -6 rule add from $BASE_CIDR lookup $TABLE")
COMMANDS+=("ip -6 route add default via $GATEWAY dev $IFACE table $TABLE")

echo "Planned commands (${#COMMANDS[@]}):"
for cmd in "${COMMANDS[@]}"; do
    echo "  $cmd"
done

if [ "$DRY_RUN" = "true" ]; then
    echo "Dry run: nothing was executed."
    exit 0
fi

# Existing addresses on the interface, normalized, so re-runs skip what is already there.
EXISTING="$(ip -6 -o addr show dev "$IFACE" | awk '{print $4}' | cut -d/ -f1 | node -e '
const ipv6 = require(process.argv[1]);
const lines = require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean);
for (const line of lines) { const r = ipv6.parse(line); if (r.ok) console.log(r.address); }
' "$IPV6_MODULE" || true)"

# 4. addresses, starting at base+2
for addr in "${ADDRESSES[@]}"; do
    if printf '%s\n' "$EXISTING" | grep -Fxq "$addr"; then
        continue
    fi
    echo "+ ip -6 addr add $addr/$PREFIX_LEN dev $IFACE"
    $SUDO ip -6 addr add "$addr/$PREFIX_LEN" dev "$IFACE"
done

# run_idempotent <command...>: an already-present rule or route ("File exists") is not an error.
run_idempotent() {
    echo "+ $*"
    local output
    if output="$($SUDO "$@" 2>&1)"; then
        return 0
    fi
    if printf '%s' "$output" | grep -q "File exists"; then
        echo "  (already present)"
        return 0
    fi
    printf '%s\n' "$output" >&2
    return 1
}

# 5. policy rule and 6. default route in the dedicated table
run_idempotent ip -6 rule add from "$BASE_CIDR" lookup "$TABLE"
run_idempotent ip -6 route add default via "$GATEWAY" dev "$IFACE" table "$TABLE"

# 7. verification
EGRESS_URL="${DOCTOR_EGRESS_URL:-https://ifconfig.co/ip}"
echo
echo "Done. Verify that each address really leaves from itself (the answer must echo the address):"
SHOWN=0
for addr in "${ADDRESSES[@]}"; do
    [ "$SHOWN" -ge 3 ] && break
    echo "  curl -6 --interface $addr $EGRESS_URL"
    SHOWN=$((SHOWN + 1))
done
echo
echo "Remember: $GATEWAY is the gateway. Keep it out of the advertised pool, e.g. IPV6_EXCLUDE=fe80::/10,::1,$GATEWAY"
