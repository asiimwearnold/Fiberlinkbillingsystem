#!/usr/bin/env bash
# =============================================================================
# Private WireGuard tunnel for routers (server address 10.77.0.1/24).
# Routers use this tunnel to reach RADIUS, so RADIUS never has to be exposed to
# the internet. Does not need FreeRADIUS to be running.
#
#   sudo deploy/setup-wireguard.sh install
#   sudo deploy/setup-wireguard.sh add-peer bakuli-hub 10.77.0.2
#   sudo deploy/setup-wireguard.sh status
#
# Optional: WG_ENDPOINT=203.0.113.10 (server public IP or domain; detected if unset)
# =============================================================================
set -euo pipefail

WG_IF="${WG_IF:-wg0}"
WG_PORT="${WG_PORT:-51820}"
WG_ADDRESS="${WG_ADDRESS:-10.77.0.1/24}"
WG_DIR="/etc/wireguard"
PEER_DIR="$WG_DIR/peers"

log() { printf '\n\033[1;32m==>\033[0m %s\n' "$*"; }
die() { printf '\n\033[1;31mxx\033[0m %s\n' "$*" >&2; exit 1; }
need_root() { if [[ $EUID -ne 0 ]]; then die "Run as root: sudo $0 ${1:-}"; fi; }

install_wireguard() {
  if ! command -v wg >/dev/null 2>&1; then
    log "Installing WireGuard tools"
    apt-get update -y
    apt-get install -y wireguard-tools
  fi
  install -d -m 700 "$WG_DIR" "$PEER_DIR"
  if [[ ! -f "$WG_DIR/server.key" ]]; then
    umask 077
    wg genkey > "$WG_DIR/server.key"
    wg pubkey < "$WG_DIR/server.key" > "$WG_DIR/server.pub"
  fi
  chmod 600 "$WG_DIR/server.key"
  chmod 644 "$WG_DIR/server.pub"

  if [[ ! -f "$WG_DIR/$WG_IF.conf" ]]; then
    umask 077
    cat > "$WG_DIR/$WG_IF.conf" <<EOS
[Interface]
Address = ${WG_ADDRESS}
ListenPort = ${WG_PORT}
PrivateKey = $(cat "$WG_DIR/server.key")
EOS
    chmod 600 "$WG_DIR/$WG_IF.conf"
  fi

  # Let the kernel forward packets inside the tunnel and make the service start on boot.
  sysctl -w net.ipv4.ip_forward=1 >/dev/null 2>&1 || true
  systemctl enable "wg-quick@${WG_IF}" >/dev/null
  systemctl restart "wg-quick@${WG_IF}"
  log "WireGuard tunnel ${WG_IF} is up on ${WG_ADDRESS} (UDP ${WG_PORT})"
  log "Server public key: $(cat "$WG_DIR/server.pub")"
  log "Add a router with: sudo $0 add-peer bakuli-hub 10.77.0.2"
}

add_peer() {
  need_root add-peer
  local name="${1:-}" ip="${2:-}"
  [[ -n "$name" && -n "$ip" ]] || die "Usage: $0 add-peer NAME TUNNEL_IP"
  [[ "$name" =~ ^[A-Za-z0-9_-]+$ ]] || die "NAME may only contain letters, digits, - and _"
  [[ "$ip" =~ ^10\.77\.[0-9]{1,3}\.[0-9]{1,3}$ ]] || die "TUNNEL_IP must be inside 10.77.0.0/24, for example 10.77.0.2"
  [[ -f "$WG_DIR/$WG_IF.conf" ]] || die "Run '$0 install' first."
  [[ ! -f "$PEER_DIR/$name.conf" ]] || die "A peer named $name already exists. Remove $PEER_DIR/$name.conf first if you need to redo it."

  install -d -m 700 "$PEER_DIR"
  local priv pub server_pub endpoint
  endpoint="${WG_ENDPOINT:-}"
  if [[ -z "$endpoint" ]]; then
    endpoint="$(curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)"
  fi
  if [[ -z "$endpoint" ]]; then
    endpoint="$(hostname -I 2>/dev/null | awk '{print $1}')"
  fi
  [[ -n "$endpoint" ]] || die "Could not find the server's public address. Set WG_ENDPOINT=your.server.address and rerun."

  umask 077
  priv="$(wg genkey)"
  pub="$(printf '%s' "$priv" | wg pubkey)"
  server_pub="$(cat "$WG_DIR/server.pub")"

  cat >> "$WG_DIR/$WG_IF.conf" <<EOS

[Peer]
# ${name}
PublicKey = ${pub}
AllowedIPs = ${ip}/32
EOS

  cat > "$PEER_DIR/$name.conf" <<EOS
[Interface]
PrivateKey = ${priv}
Address = ${ip}/24

[Peer]
PublicKey = ${server_pub}
Endpoint = ${endpoint}:${WG_PORT}
AllowedIPs = 10.77.0.0/24
PersistentKeepalive = 25
EOS
  chmod 600 "$PEER_DIR/$name.conf"

  systemctl restart "wg-quick@${WG_IF}"
  log "Peer ${name} (${ip}) added. Router config file: $PEER_DIR/${name}.conf"
  cat <<EOT

MikroTik commands (paste in a New Terminal in WinBox):
/interface wireguard add name=wgtunnel private-key="${priv}"
/ip address add address=${ip}/24 interface=wgtunnel
/interface wireguard peers add interface=wgtunnel public-key="${server_pub}" endpoint-address=${endpoint} endpoint-port=${WG_PORT} allowed-address=10.77.0.0/24 persistent-keepalive=25s

Standard WireGuard config (for any WireGuard client):
$(cat "$PEER_DIR/$name.conf")
EOT
}

show_status() {
  if ! command -v wg >/dev/null 2>&1; then
    echo "WireGuard is not installed."
    return 0
  fi
  echo "Interface ${WG_IF}:"
  if systemctl is-active --quiet "wg-quick@${WG_IF}" 2>/dev/null; then
    wg show "$WG_IF" || true
  else
    echo "  not running (run '$0 install')"
  fi
  echo
  echo "Saved peer configs:"
  ls -1 "$PEER_DIR" 2>/dev/null || echo "  none yet"
}

case "${1:-}" in
  install) install_wireguard ;;
  add-peer) shift; add_peer "$@" ;;
  status) show_status ;;
  *) echo "Usage: sudo $0 {install | add-peer NAME TUNNEL_IP | status}"; exit 1 ;;
esac