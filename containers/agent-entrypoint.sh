#!/usr/bin/env bash
set -euo pipefail

umask 077
repository_path="${LOYLEX_REPOSITORY_PATH:-/workspace/Loylex}"
worker_ready_path="${LOYLEX_WORKER_READY_PATH:-/tmp/loylex-worker-ready}"
rm -f "$worker_ready_path"
mkdir -p "$CODEX_HOME" /memory/buckets /memory/journal /memory/knowledge "$(dirname "$repository_path")" \
  "$(dirname "${LOYLEX_STATE_PATH:-/home/loylex/state/loylex.sqlite}")"

if [[ -d /private-skills/skills ]]; then
  for target_dir in "$CODEX_HOME/skills" "$HOME/.claude/skills" "$HOME/.agents/skills" "$HOME/.gemini/antigravity/skills"; do
    mkdir -p "$target_dir"
    for existing in "$target_dir"/*; do
      [[ -L "$existing" ]] || continue
      dest="$(readlink "$existing")"
      case "$dest" in
        /private-skills/skills/*)
          [[ -f "$dest/SKILL.md" ]] || rm -f "$existing"
          ;;
      esac
    done
    for skill_dir in /private-skills/skills/personal-*; do
      [[ -f "$skill_dir/SKILL.md" ]] || continue
      ln -sfn "$skill_dir" "$target_dir/$(basename "$skill_dir")"
    done
  done
fi

if [[ ! -f /memory/buckets/index.json ]]; then
  cp -a /opt/loylex/memory-seed/. /memory/
fi

if [[ ! -f "$CODEX_HOME/config.toml" ]]; then
  printf '%s\n' \
    'model = "gpt-6.1-sol"' \
    'model_reasoning_effort = "low"' \
    'check_for_update_on_startup = false' \
    'cli_auth_credentials_store = "file"' \
    >"$CODEX_HOME/config.toml"
fi

cron_pid=""
warp_pid=""
agent_pid=""

cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n "$cron_pid" ]]; then
    sudo -n kill -TERM "$cron_pid" 2>/dev/null || true
    wait "$cron_pid" 2>/dev/null || true
  fi
  if [[ -n "$warp_pid" ]]; then
    kill -TERM "$warp_pid" 2>/dev/null || true
    wait "$warp_pid" 2>/dev/null || true
  fi
  exit "$status"
}

forward_signal() {
  if [[ -n "$agent_pid" ]]; then
    kill -TERM "$agent_pid" 2>/dev/null || true
  fi
}

trap cleanup EXIT
trap 'forward_signal' INT TERM
if [[ -x /usr/local/bin/loylex-warp-supervisor ]] && command -v sudo >/dev/null 2>&1; then
  /usr/local/bin/loylex-warp-supervisor &
  warp_pid=$!
fi

bridge_git_url="${LOYLEX_BRIDGE_URL:-http://loylex-bridge:8787}/v1/git/"
if [[ -n "${LOYLEX_BRIDGE_TOKEN_FILE:-}" ]]; then
  bridge_token="$(<"$LOYLEX_BRIDGE_TOKEN_FILE")"
else
  bridge_token="$LOYLEX_BRIDGE_TOKEN"
fi
git config --global --replace-all url."$bridge_git_url".insteadOf https://github.com/
git config --global --replace-all http."$bridge_git_url".extraHeader "Authorization: Bearer $bridge_token"
repository_url="https://github.com/chelokot/Loylex.git"

until [[ -d "$repository_path/.git" ]]; do
  rm -rf "$repository_path"
  git clone "$repository_url" "$repository_path" || sleep 5
done
git -C "$repository_path" remote set-url origin "$repository_url"

while [[ ! -f "$CODEX_HOME/auth.json" ]]; do
  sleep 5
done

git config --global user.name "Loylex"
git config --global user.email "loylex@users.noreply.github.com"
git config --global pull.rebase true
git config --global --replace-all safe.directory "$repository_path"
git -C "$repository_path" config core.hooksPath .githooks
loylex-workspace-sync "$repository_path"

cd "$repository_path"
sudo -n install -d -m 0700 /run/cron
if [[ -f "$HOME/crontab" ]] && ! crontab "$HOME/crontab"; then
  printf 'Ignoring invalid %s\n' "$HOME/crontab" >&2
fi
sudo -n crond -n -s >/dev/null 2>&1 &
cron_pid=$!
bun /opt/loylex/app/src/agent/main.ts &
agent_pid=$!
agent_status=0
wait "$agent_pid" || agent_status=$?
while kill -0 "$agent_pid" 2>/dev/null; do
  agent_status=0
  wait "$agent_pid" || agent_status=$?
done
exit "$agent_status"
