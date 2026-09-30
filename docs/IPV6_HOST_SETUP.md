# IPv6 host setup

The slave can only send from addresses that are assigned to the machine **and** whose replies find their way back. This page covers both. Everything here needs root and Linux with `iproute2`.

## a. Confirm the prefix is routed to your host

Your provider must route the prefix to this machine (usually towards the host's link-local address or a gateway address on the interface). Check what the kernel would do for an address inside the prefix:

```bash
ip -6 route get 2a13:3380::2
```

Before you have configured anything, a routed prefix normally still answers with your default route via the provider's gateway. What matters is that the provider forwards traffic **to** you: from another machine, `ping -6 2a13:3380::2` must reach this host once the address is assigned. If it never does, the prefix is not routed to you yet — fix that with the provider before going further.

## b. Single prefix

`deploy/add-ipv6-addresses.sh` assigns a block of addresses and sets up source-based policy routing for the prefix. Preview first:

```bash
sudo deploy/add-ipv6-addresses.sh --iface eth0 --prefix 2a13:3380::/29 --count 8 --dry-run
sudo deploy/add-ipv6-addresses.sh --iface eth0 --prefix 2a13:3380::/29 --count 8
```

What it runs, in order: `ip -6 addr add <base+i>/<len> dev <iface>` for `i` from 2 to `count+1` (it starts at `base+2` because `base+1` is the conventional gateway), then `ip -6 rule add from <base>/<len> lookup <table>` and `ip -6 route add default via <base+1> dev <iface> table <table>`. It is idempotent: addresses, rule and route that already exist are skipped. `--table` defaults to `100`.

The changes are not persistent across reboots. Re-run the script at boot (for example from a oneshot systemd unit ordered before `smm-proxy-slave.service`) or put the same addresses and rules into your distribution's network configuration.

Tell the slave to leave the gateway out of the advertised pool:

```
IPV6_MODE=auto
IPV6_EXCLUDE=fe80::/10,::1,2a13:3380:0:0:0:0:0:1
```

## c. Several prefixes

Use **one routing table per prefix**, one script run per prefix:

```bash
sudo deploy/add-ipv6-addresses.sh --iface eth0 --prefix 2a13:3380::/29 --count 8 --table 100
sudo deploy/add-ipv6-addresses.sh --iface eth0 --prefix 2a0f:dfc0::/29 --count 8 --table 101
sudo deploy/add-ipv6-addresses.sh --iface eth0 --prefix 2a0f:0a00::/29 --count 8 --table 102
```

Each prefix gets `ip -6 rule add from <prefix> lookup <table>` plus a default route in that table via that prefix's own gateway, so a connection sourced from a prefix leaves through that prefix's gateway.

Do **not** stack `ip -6 route add default via … dev eth0` three times without tables. The main table holds one default route at a given metric, so the later commands fail with `File exists`. Even if you force them in, the kernel then picks one gateway for every source address, and traffic from the other prefixes leaves through the wrong gateway (where the provider drops it). The 1.x README of this project showed exactly that sequence; it was wrong.

## d. Required sysctls

```bash
sudo tee /etc/sysctl.d/99-smm-proxy.conf >/dev/null <<'CONF'
net.ipv6.conf.all.forwarding=1
net.ipv6.conf.eth0.accept_ra=0
CONF
sudo sysctl --system
```

Replace `eth0` with your interface. `accept_ra=0` is required when you configure addresses statically: with forwarding enabled the kernel otherwise ignores router advertisements, and with them enabled a static setup can be overwritten by a dynamic one.

## e. Verify

For each address, ask an external service which address it sees. The answer must echo the address you bound:

```bash
curl -6 --interface 2a13:3380:0:0:0:0:0:2 https://ifconfig.co/ip
```

If it prints another address, or times out, the source-based routing is wrong. `npm run doctor --role=slave` runs the same test for every address the slave would advertise.

## f. Choosing IPV6_MODE

| Mode | Use it when | Notes |
|---|---|---|
| `auto` | The addresses are already assigned to interfaces (for example by the script above). The slave advertises every global IPv6 address it finds and rescans every `IPV6_REDISCOVER_SECONDS`. | Loopback and link-local addresses are ignored. Add the gateway to `IPV6_EXCLUDE`. |
| `list` | You want to advertise a fixed, hand-picked set. | `IPV6_ADDRESSES` is a comma-separated list, 1–4096 entries. Addresses are advertised as configured; they must already be assigned to the host. |
| `count` | The addresses are assigned in bulk (for example a whole prefix is bound to a dummy interface or handled with `AnyIP`) and you do not want to enumerate them. | `IPV6_PREFIXES` lists 1–64 CIDRs; for each the slave advertises `base+1` … `base+IPV6_PER_PREFIX_COUNT` (at most 4096). A /48 has 2^80 addresses and cannot be enumerated, so `count` with an explicit `IPV6_PER_PREFIX_COUNT` is required for it. The gateway is not skipped automatically: put it in `IPV6_EXCLUDE`. |

There are exactly three modes; there is no `prefixes` mode.
