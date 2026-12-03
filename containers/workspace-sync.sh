#!/usr/bin/env bash
set -euo pipefail

repository_path="$1"
branch="$(git -C "$repository_path" symbolic-ref --quiet --short HEAD || true)"
if [[ "$branch" != main ]]; then
  echo "Workspace is on ${branch:-a detached HEAD}, not main: left as it is" >&2
  exit 0
fi
if ! git -C "$repository_path" diff --quiet HEAD --; then
  echo "Workspace main has uncommitted changes: left as it is" >&2
  exit 0
fi
if ! git -C "$repository_path" fetch --quiet origin main; then
  echo "Fetching main failed: workspace left as it is" >&2
  exit 0
fi
if ! git -C "$repository_path" merge --ff-only --quiet origin/main; then
  echo "Workspace main cannot fast-forward to origin/main: left as it is" >&2
fi
