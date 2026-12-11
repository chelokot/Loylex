#!/usr/bin/env bash
set -euo pipefail
umask 077

port="${WARP4_PORT:-40081}"
opt="$HOME/.local/opt/wgcf"
state="$HOME/.local/state/loylex/warp4"
wgcf_url=https://github.com/ViRb3/wgcf/releases/download/v2.2.31/wgcf_2.2.31_linux_amd64
wgcf_sha=69147e1a517c66129edd8ac8cb60484d6c9515178d7b4a2f95e3c925f225572a
wireproxy_url=https://github.com/pufferffish/wireproxy/releases/download/v1.1.2/wireproxy_linux_amd64.tar.gz
wireproxy_sha=b7dcff8f6e9d3410364e432aff24154eaa8db8206e0c6faac35d6c6ab06dac51

install_binaries() {
  [[ -x "$opt/wgcf" && -x "$opt/wireproxy" ]] && return
  mkdir -p "$opt"
  curl -fsSL "$wgcf_url" -o "$opt/wgcf.download"
  echo "$wgcf_sha  $opt/wgcf.download" | sha256sum -c --quiet
  curl -fsSL "$wireproxy_url" -o "$opt/wireproxy.tar.gz"
  echo "$wireproxy_sha  $opt/wireproxy.tar.gz" | sha256sum -c --quiet
  tar -xzf "$opt/wireproxy.tar.gz" -C "$opt" wireproxy
  mv "$opt/wgcf.download" "$opt/wgcf"
  chmod +x "$opt/wgcf" "$opt/wireproxy"
  rm "$opt/wireproxy.tar.gz"
}

register() {
  (cd "$state" && "$opt/wgcf" register --accept-tos && "$opt/wgcf" generate) >/dev/null
  sed -i -e '/^Address = /s/,.*//' -e 's/^DNS = .*/DNS = 1.1.1.1, 1.0.0.1/' -e 's/^Endpoint = .*/Endpoint = 162.159.192.1:2408/' "$state/wgcf-profile.conf"
  printf '\n[http]\nBindAddress = 127.0.0.1:%s\n' "$port" >>"$state/wgcf-profile.conf"
}

trace() {
  curl -fsS -m 15 --proxy "http://127.0.0.1:$port" https://www.cloudflare.com/cdn-cgi/trace | grep -E '^(ip|warp)='
}

start() {
  install_binaries
  mkdir -p "$state"
  [[ -s "$state/wgcf-profile.conf" ]] || register
  pkill -u "$(id -u)" -x wireproxy || true
  setsid "$opt/wireproxy" --config "$state/wgcf-profile.conf" >"$state/wireproxy.log" 2>&1 </dev/null &
  for _ in {1..15}; do
    trace 2>/dev/null && return
    sleep 1
  done
  echo "wireproxy did not come up; see $state/wireproxy.log" >&2
  return 1
}

case "${1:-start}" in
  start) trace 2>/dev/null || start ;;
  trace) trace ;;
  url) echo "http://127.0.0.1:$port" ;;
  *) echo "usage: warp4.sh {start|trace|url}" >&2; exit 2 ;;
esac
