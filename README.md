# Loylex

Loylex is a persistent, self-evolving Codex agent that lives in Telegram and owns a
sandboxed Fedora workbench on its personal VPS.

In a private chat, write a normal message to continue the latest idle Codex thread, reply to an old
message to use that message's thread, or write `/newchat …` to start a clean thread. If the latest
thread is still working, a normal message starts an independent thread so both requests can run
in parallel. In groups,
write `loylex …`, `лойлекс …`, `лойликс …`, `чмох …`, `чипа …`, `сипа …`, `лилс …`,
`лейлоекс …`, `лейлодекс …`, `лойдекс …`, or `лейдекс …` in any supported case, or reply to a
Loylex answer.
A reply resumes the exact Codex thread. The agent can work in its terminal for as long as needed,
remember private context, improve its own skills, search the complete archived chat, and deliver
native Telegram Rich Messages.

## Shape

```text
Telegram Bot API 10.2
        |
        v
gateway container                 agent blue / agent green
- only holder of bot token        - one active worker generation
- raw update archive              - old generation drains its jobs
- SQLite WAL + FTS5               - Fedora 44 workbench
- trigger/thread routing          - terminal, sudo, packages, subagents
- rich streaming/editing          - private memory and buckets
                                  - repo-scoped Git push key
        |                                  |
        +------ authenticated bridge ------+
                          |
                          v
                 PM3 + Podman Compose
                 - gateway project
                 - one enabled worker project
                 - inactive blue/green project
                           |
                           v
                 host supervisor
                 - fixed restart/deploy API
                 - no arbitrary host commands
```

The bridge exposes jobs, archive search and read-only SQL queries, media transfer, status, usage analytics, and scoped outbound
Telegram operations. The agent can natively forward one archived message with
`loylex forward SOURCE_CHAT_ID MESSAGE_ID DESTINATION_CHAT_ID`, or request deletion of one live message with
`loylex delete CHAT_ID MESSAGE_ID`; this leaves the archived copy intact. It never exposes the
Telegram token. For other Bot API methods, use
`loylex telegram METHOD [PARAMS_JSON] [--file FIELD PATH ...]`; parameters are passed as JSON and optional local files are
sent as multipart fields, so new Bot API methods do not require a new Loylex wrapper. The agent has no host Podman
socket, host PID namespace, host devices, privileged mode, or host mounts. The gateway image
is pinned by digest, and `main` requires review, so an agent-authored branch cannot replace
the component holding the secret.

The worker runtime is loaded from the image's root-owned `/opt/loylex/app`, not the writable
workspace volume. Before registering, it compares the workspace `AGENTS.md` with the image-pinned
copy and refuses to process jobs on any mismatch or when required security clauses are missing.
Worker root filesystems are read-only; `/tmp`, the persistent home, memory, and workspace are the
only writable areas.

PM3 runs the host's rootless Podman Compose projects as a user service. The gateway and both
worker slots have separate PM3 registrations, while only one worker registration is enabled
at a time. An authenticated host-local supervisor lets the agent restart or deploy only the
Loylex agent and gateway. It validates workspace changes, pins pulled images by digest,
verifies container health, and performs a blue-green agent rollover: the new slot starts and
registers with the gateway first, new jobs go to its generation, and the old slot drains its
own jobs before it is stopped. If the drain cannot finish, the new generation remains live
and the operation reports the timeout. The agent never receives a Podman socket, systemd bus,
general host shell, or host reboot capability.

Root inside the agent is root only in a rootless user namespace. It can maintain its own
computer but cannot reboot or kill the Rocky Linux host.

## Persistence

Five named volumes survive image replacement:

| Volume | Contents |
| --- | --- |
| `loylex-gateway-data` | SQLite archive, jobs, Telegram/Codex thread mapping |
| `loylex-audit` | Host-prepared append-only NDJSON record of inbound Telegram messages |
| `loylex-agent-home` | Codex auth and sessions, SSH deploy key, user config |
| `loylex-memory` | Private memories, journals, knowledge, conditional buckets |
| `loylex-workspace` | Loylex repo and all agent projects/experiments |

The repository contains public skills and personality/instructions. Private memory is never
mounted into the gateway and is never committed. Daily compressed volume backups (caches, toolchains, build output and scratch clones are left out of the agent-home and workspace volumes) are kept
for 3 days. Each run also writes a sizes-only manifest to `~/backups/loylex-manifests` (kept 30
days); the agents mount that directory read-only at `/backup-manifests`, and the archives never
leave the host.

The image-pinned worker runtime and `loylex` control CLI run from the root-owned image layer.
The mounted workspace remains available for projects, experiments, and reviewed source changes,
but changing it cannot replace the running worker or the CLI used for bridge and supervisor calls.
After checks pass, a supervised rollout replaces the image while preserving memory, Codex sessions,
and the workspace.

## Usage analytics

Each Codex turn reports its exact token usage back to the gateway. The durable job record keeps
input, cached input, cache-write input, output, reasoning output, and total tokens together with
the Telegram user, chat, forum topic, and Codex thread. The authenticated agent CLI exposes a
JSON report suitable for charts:

```bash
loylex usage
loylex usage CHAT_ID
loylex usage CHAT_ID 500
```

The report contains totals, top users, Telegram topics, Codex threads with per-user contributions,
and a daily series. `cachedInputTokens` is a subset of `inputTokens`; `nonCachedInputTokens` is
derived from those two values. Jobs created before the telemetry change, or runs whose Codex
version did not emit usage, remain visible as `unmeteredJobs` and are never estimated from text
length.

## Archive queries

The agent can run complete, programmable archive analysis without receiving the SQLite file:

```bash
loylex query \
  'SELECT message_id, date, text FROM messages WHERE chat_id = ? AND text LIKE ? ORDER BY date ASC, message_id ASC LIMIT 100' \
  '[-1001234567890,"%word%"]' \
  100
```

The gateway executes one parameterized `SELECT`, `VALUES`, read-only `WITH`, or read-only
`EXPLAIN` statement in a separate process on a read-only SQLite connection, so a slow query never
blocks Telegram polling or the bridge. Mutations, transactions, `PRAGMA`, `ATTACH`, and multiple
statements are rejected. The JSON response contains `columns`, `rows`, and `truncated`; results
are capped at 10,000 rows and 8 MB, and a query is stopped after 60 seconds. Paginate with a deterministic keyset or
`LIMIT`/`OFFSET`, and check `truncated` before treating a result as complete. `loylex search`
remains useful for quick FTS relevance searches, but it is not a chronological or exhaustive query.

## Self-management

```bash
loylex system status
loylex system restart agent
loylex system restart gateway
loylex system restart all
loylex system deploy agent
loylex system deploy gateway
loylex system deploy all
```

The agent image includes a pinned Cloudflare WARP client in local proxy mode. Each blue/green
agent slot has its own persistent WARP registration state, and the entrypoint supervises
`warp-svc` without routing unrelated container traffic through it. Inside an agent container:

```bash
loylex-warp status
loylex-warp health
loylex-warp restart
loylex-warp proxy-url
loylex-warp cli settings
```

The proxy is loopback-only at `127.0.0.1:40000`; use it explicitly from PostFetch/Bun. WARP
is an opt-in Cloudflare egress, not a residential or anonymity proxy. The package URL, RPM
SHA-256, repository-key SHA-256, and signature check are pinned in
[`containers/agent.Containerfile`](containers/agent.Containerfile). Updating them is an
explicit reviewed image change, not a runtime package update. The checked signing-key
fingerprint is `C068 A2B5 7717 7519 3CBE 1F2F 6E2D D217 4FA1 C3BA`.

On an existing host, from a freshly pulled `main` checkout, sync the stack definition,
create the two persistent state volumes, and deploy the image:

```bash
sudo install -m 0644 deploy/compose/compose.yaml /home/loylex/stack/compose.yaml
sudo -u loylex env HOME=/home/loylex XDG_RUNTIME_DIR=/run/user/$(id -u loylex) \
  sh -c 'for volume in loylex-warp-state-blue loylex-warp-state-green; do
    podman volume inspect "$volume" >/dev/null 2>&1 || podman volume create "$volume"
  done'
loylex system deploy agent
```

Fresh host installs create these volumes automatically.

Restart and deploy operations default to a 15-second delay so the scheduling Telegram task
can send its final response. An optional final argument changes the delay from 5 to 300
seconds. Deploying runs the repository checks for agent changes, pulls the selected `main`
images, records exact digests in the active Compose file, and performs live health checks.
Agent restart/deploy operations use the inactive blue or green PM3 project and keep the active
slot serving until its in-flight and queued generation work has drained. During that short
overlap both agent containers share the persistent volumes and their resource limits apply
simultaneously. The supervisor itself stays outside both containers.

## Telegram behavior

Every inbound Telegram message and edit is first written and fsynced to the host-prepared
append-only audit volume as a minimal record containing its IDs, author ID, Telegram timestamp,
and text or caption. The gateway refuses to process the update when this append fails. The
normal Bot API archive then stores updates raw; messages and edits are normalized, reply relationships
and media file IDs are retained, and text is indexed with FTS5. On a trigger, a new Codex
thread receives the latest public chat window for group requests; private memory buckets are
loaded only for private-chat requests. A reply in a group or supergroup resumes the exact shared
Codex thread for any participant because that history is public. Private-chat thread resumption
remains bound to the authenticated Telegram user. A resumed thread receives only archived messages
since its previous turn because the saved Codex transcript already contains the earlier prompt and
context.

While Codex works, commentary, terminal, and tool events update an ephemeral rich draft in
private chats, or create/edit one persistent Rich Message with a collapsed `<details>` history in
groups. The single chronological history keeps Codex's intermediate text alongside concrete
actions such as bold `Run`, `Searched for`, and the fallback `Used` labels; command previews are
single-line inline-code snippets capped at 160 characters. Completion keeps that history above
the final answer and removes the temporary group progress message. This keeps the final answer at
the bottom of the chat; group messages reply to the request, while private-chat messages remain
ordinary unthreaded messages.
Rich API errors are surfaced instead of silently sending the same document as unformatted text.
Private-chat responses are sent as ordinary messages without reply markers; group responses keep
the reply to the triggering message.
When the operator reacts with 👎 to a completed Loylex answer, the gateway saves the answer,
queues one idempotent recovery job, and resumes the original Codex thread. The recovery prompt
requires a substantive postmortem, a durable fix where appropriate, verification, and a complete
rerun of the original task. The corrected response is sent as a new reply; a dislike on that
recovery response does not recurse indefinitely.
Replying `/steer Message` (or `/steer@loylex_bot Message`) to the same working
bot message sends the text to the active Codex turn without interrupting it.
The bot reports whether Codex accepted the input; completed tasks cannot be steered.
Pending linked jobs receive their input once they start. Steering preserves the
current message sender's authenticated metadata and does not inherit the original
requester's authority. Empty input shows command usage.

Replying `/stop` to any Loylex message belonging to an active job cancels that Codex thread,
and Loylex replies with the cancellation result; the command is consumed and is not submitted
as a new prompt. `/tasks` shows the five latest jobs in the current chat with their status,
timestamps, and a link to the related Loylex message.
Other slash-prefixed messages are ignored and never submitted as prompts.
The agent runs up to 50 jobs concurrently by default; the durable SQLite job queue remains as
backpressure and restart recovery for work beyond that limit. Jobs that resume the same Codex
thread are serialized to avoid concurrent writers, while unrelated threads still run in parallel.
In private chats, a normal message automatically uses a separate thread when the latest one is
busy; replying to a message still targets that message's exact thread.
Telegram Bot API 10.2 supports up to 32,768 UTF-8 characters,
500 rich blocks, tables, LaTeX, inline media, collages, slideshows, audio, custom emoji,
quotes, and headings.

Loylex uses the same persistent editable Rich Message path in groups and private chats.

## Initial chat backfill

Bots cannot request arbitrary old group history from the Bot API. Export the chat as
machine-readable JSON from Telegram Desktop and import it:

```bash
podman cp result.json loylex-gateway:/tmp/result.json
podman exec loylex-gateway \
  bun /app/src/gateway/import.ts /tmp/result.json --chat-id -1001234567890
```

When the JSON is available in the agent workspace, the authenticated agent CLI can import it
without direct access to the gateway volume:

```bash
loylex import result.json -1001234567890
```

The importer understands Telegram Desktop text entities, edits, replies, and exported media
paths. Future updates are archived automatically.

For a group archive to include ordinary future messages, disable privacy mode for the bot in
BotFather. Without that setting Telegram intentionally sends the bot only commands, replies,
and service events.

## Development

```bash
bun install
bun run check
podman build -f containers/gateway.Containerfile -t loylex-gateway .
podman build -f containers/agent.Containerfile -t loylex-agent .
```

`bun install` and the agent entrypoint enable `.githooks`. Its pre-commit hook rejects staged
hand-written files over 5000 tokens (bytes / 4) and explains how to split them; lockfiles and
generated code are excluded with `linguist-generated` in `.gitattributes`.

Reviewed main-branch pushes test the TypeScript runtime and publish
`ghcr.io/chelokot/loylex-gateway:main` and
`ghcr.io/chelokot/loylex-agent:main`. The deployed gateway and initial agent references are
immutable references; agent rollouts resolve `:main` to a digest, while gateway updates require
operator approval and a host build from the reviewed commit and base-image digest.
PM3 is pinned to the reviewed `3.2.3-1` release
in [`deploy/host/versions.env`](deploy/host/versions.env), with a verified upstream checksum for
Rocky and verified Fedora 43/44 COPR checksums. The installer version-locks PM3, Podman Compose,
and Podman, so they change only during an explicit reviewed installer run.

## Host installation

On Fedora 43/44, or on the existing Rocky Linux host using the pinned upstream PM3 RPM fallback,
create three root-readable files containing the Telegram token, a random bridge secret, and
the OpenAI API key the agent uses for OpenAI API tasks. From the freshly pulled `main` checkout,
run this once:

```bash
sudo deploy/scripts/install-host.sh /root/loylex-telegram-token /root/loylex-bridge-token /root/loylex-openai-api-key
```

The installer creates the locked `loylex` host user, enables lingering rootless Podman, installs
Podman Compose (from EPEL on Rocky) and the exact pinned PM3 RPM (from the `exposedcat/pm3` COPR on Fedora),
adds a 4 GiB swap file when
the server has no swap, opens only SSH, and enables backups plus the narrow self-management
supervisor. Existing Quadlet units are stopped and their definitions deleted, because Quadlet
regenerates them on every boot; exact old container names are removed during migration;
the five named volumes are preserved. The installer creates and verifies the host-managed
append-only audit file; see [`deploy/host/inbound-audit.md`](deploy/host/inbound-audit.md).

Critical dependency updates are deliberate: update [`deploy/host/versions.env`](deploy/host/versions.env)
only after the due-diligence gate in `AGENTS.md`, then run the installer explicitly on the host.
The installer replaces only the PM3 lock, preserves the Podman and Podman Compose locks,
verifies the new PM3 RPM, and never performs a background package update. The isolated agent
cannot run the host package manager directly.

The agent still needs:

1. a writable GitHub deploy key scoped only to `chelokot/Loylex` in its persistent
   home volume; protected `main` rejects direct changes while personal branches remain
   writable;
2. `$CODEX_HOME/auth.json` created with `codex login --device-auth` or copied
   through a trusted channel, a Claude Code login (`claude auth login`), and an Antigravity CLI
   login (`agy`, or `GEMINI_API_KEY`) in its home volume;
3. the PM3 projects registered by the installer: `loylex-gateway`,
   `loylex-worker-blue`, and `loylex-worker-green`. Only the active worker project is enabled;
   the supervisor uses the inactive one for the next rollover.

Never commit Telegram, Codex, Claude or Antigravity credentials.

Jobs default to Claude Code (`LOYLEX_AGENT_PROVIDER=claude`, or `codex`/`antigravity`), with
automatic fallback from Claude Code to Codex (never to Antigravity) when a provider hits
rate/usage limits. Each thread otherwise resumes on the provider that created it. Claude Code
reaches Anthropic through the host proxy in [`deploy/host/squid.conf`](deploy/host/squid.conf);
see [`deploy/host/claude-code-2.1.311-audit.md`](deploy/host/claude-code-2.1.311-audit.md).

External GitHub operations are proposed with `loylex approve submit REQUEST.json`; see
[`skills/github-approval/SKILL.md`](skills/github-approval/SKILL.md) for request shapes.
The host snapshots the operation, sends its full package and advisory TLDR to the originating
chat, and accepts only operator ID 426043802 pressing that request's own button.
Execution is single-use; approval messages cannot be edited or deleted through agent APIs.

Bootstrap needs loylex-github-token as a Podman secret owned by loylex. The host supervisor
reads it; the agent and reviewer never receive it. The installer creates a separate
loylex-gateway-supervisor-token, mounted only in the gateway. TLDR uses a disposable container
with the agent's Codex authorization, no other secrets, tools or persistent workspace.
A failed review does not prevent manual approval of the full package.

## Credit and provenance

Loylex is a GitHub fork of
[ExposedCat/context-tg](https://github.com/ExposedCat/context-tg), created by Artem Prokop.
The original commit history remains intact. Artem's durable-thread, remembered-chat, media,
and rich-message work was the conceptual launchpad; респект Артёму.

The upstream repository did not contain a license file when this fork was created. See
[NOTICE.md](NOTICE.md) before redistributing derivative code.
