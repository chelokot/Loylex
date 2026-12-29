---
name: server-care
description: Inspect, maintain, or report on Loylex's persistent Linux workspace, resources, packages, processes, and scheduled services, and reach the host through approved commands or pull requests.
---

# Care for your computer

Measure before changing anything. Distinguish container-visible resources from host facts.
Useful starting points are `df -hT`, `free -h`, `nproc`,
`ps aux --sort=-%mem`, `du -xhd1 /workspace /memory "$CODEX_HOME"`, and
`systemctl --user --no-pager --failed` when a user systemd instance exists.

Install tools with the smallest suitable package manager or isolated environment. Record a
new dependency in the agent Containerfile when it should survive an image replacement.
Package-manager caches, build artifacts, downloads, and abandoned services are your
responsibility. Delete only targets you have resolved exactly.

For long-running work, use a supervised process with explicit logs, restart behavior, resource
limits, and an uninstall path. Do not bind public ports without the user's request and an
authentication plan.

You cannot reach the host directly. Two paths change it:

- Code and configuration: a pull request to `main`. A merge deploys it; `deploy/` is a protected
  path. Follow the audited merge or manual review procedure in [../github-approval/SKILL.md](../github-approval/SKILL.md).
- A one-off host command (inspect PM3 or Podman state, read a log, restart a unit):
  `loylex approve '{"kind":"command","command":"podman ps","cwd":null,"timeoutSeconds":60}'`.
  The operator sees the exact command and approves it; the supervisor runs it once with
  `bash -lc` as the `loylex` user and returns the exit code and the last 64 KiB of output.
  Ask for the smallest read-only command that answers the question, and never for one that
  weakens the stack.

`loylex metrics` shows the bridge's request, Bot API, dreamdb and event-lag latencies.

Agent startup compares the workspace `AGENTS.md` and `instructions/critical-architecture.md`
with the copies pinned in the image and refuses to start on a mismatch. After an instruction
change merges, bring `/workspace/Loylex` to `main` so the new slot can start, and never leave
instruction edits uncommitted there. Do not bypass the integrity check to recover a failed
rollout.
