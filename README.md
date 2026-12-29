# Loylex

Loylex is a persistent, self-evolving agent that lives in Telegram and owns a sandboxed Fedora
workbench on its personal VPS. It works in its terminal for as long as a task needs, remembers
its own past sessions, improves its own code and skills through pull requests, searches the
complete chat archive, and answers with native Telegram Rich Messages.

## Talking to Loylex

In a private chat, a normal message continues the latest thread; if that thread is still working,
the message starts a parallel one. Reply to an older answer to continue its thread, or write
`/newchat …` to start clean.

In groups, start a message with a trigger name, mention the bot, or reply to a Loylex answer.
The trigger names are rows in the agent's state database, seeded with `loylex`, `лойлекс`,
`лойликс`, `чмох`, `чипа`, `сипа`, `лилс`, `лейлоекс`, `лейлодекс`, `лойдекс` and `лейдекс`;
`loylex trigger list|add NAME|remove NAME` changes them without a deploy. `/blind …` asks without
the chat history. A reply resumes the exact thread of the replied message; any group member may
continue a group thread, because its history is public.

## Shape

```text
Telegram Bot API
      |
      v
bridge (only holder of the bot token,          dreamdb
GitHub App key and dreamdb write key)          - sync :8738  exact query/aggregate/documents
- ingest + durable event log     -- writes --> - search :8737 ranked, risk-first
- WebSocket event stream with acks             - events, messages, users, chats
- Bot API passthrough, live statuses                     ^
- safe mode, GitHub and git proxy                        | read key
      |                                                  |
      | events / Bot API / approvals          agent blue / agent green
      +-------------------------------------- - router: triggers, threads, steering, games
      |                                       - provider sessions send their own replies
      v                                       - session log = memory
host supervisor (tailnet + bridge only)       - one live generation, the old one drains
- deploy on merge to main, blue/green rollover
- approvals: merge, command, github, t3
```

The agent has no host Podman socket, host PID namespace, host devices, privileged mode or host
mounts. Root inside it is root only in a rootless user namespace. Its runtime and the `loylex` CLI
run from the root-owned image layer `/opt/loylex/app`, not the writable workspace, and before it
connects it checks that the workspace `AGENTS.md` matches the image-pinned copy. Root filesystems
are read-only; `/tmp`, home, memory and workspace are the only writable areas.

The full contract is [docs/v2.md](docs/v2.md).

## Persistence

| Volume | Contents |
| --- | --- |
| `loylex-gateway-data` | The v1 database, mounted read-only into the bridge for the one-time migration |
| `loylex-bridge-data` | Event log, cursors, live statuses, archive edit counts |
| `loylex-dreamdb` | The dreamdb catalog and `auth.json` |
| `loylex-agent-home` | State database (jobs, threads, triggers, games, session log), provider logins and sessions |
| `loylex-memory` | `/memory`: the optional fact cache in `buckets` and private notes |
| `loylex-workspace` | The Loylex clone and every other project |

Private memory never enters the bridge or Git. A daily backup at 04:20 exports these six volumes
(caches, toolchains and scratch clones are left out of home and workspace) and keeps them about
3 days; a sizes-only manifest per run is kept 30 days and mounted read-only at `/backup-manifests`.
Archives never leave the host.

## Telegram behaviour

- Every update and every message the bot sends is logged with a `seq` before Telegram's offset
  advances, then archived in dreamdb; edits keep their earlier versions in `events`.
- While a turn works, its live status streams as a draft in private chats and as one edited
  message in groups. When the turn ends it becomes the work history if `/progress` is on for the
  requester, and disappears otherwise. The session itself sends the answer;
  a turn that sends nothing and does not call `loylex silent` reports a failure.
- Group answers reply to the request and keep the forum topic; private answers carry no reply marker.
- Replying `/steer text` to a working message, replying to your own running request, or editing
  it sends the text to the running turn without interrupting it.
- `/stop` (as a reply, or alone for your latest task) and `/cancel_N` cancel; `/tasks` lists the
  five latest jobs in the chat; `/resume_N` continues an earlier task; `/progress` keeps the work
  history after your answers (off by default); `/mines` and `/packer` are the games.
- An operator 👎 on a finished answer queues one recovery turn that resumes the thread, finds the
  cause, fixes it durably and reruns the task.
- A reply chain with another bot stops after 10 exchanges.
- If the agent stops acknowledging events for 60 seconds, the bridge tells the operator and
  answers `/rollback` and `/status` in the operator's private chat.

For a group archive to include ordinary messages, disable privacy mode for the bot in BotFather.

## CLI

Inside the agent, `loylex` talks to the router's socket, which tags each call with the session
and forwards it to the bridge.

| Command | Does |
| --- | --- |
| `telegram METHOD [PARAMS_JSON] [--file FIELD PATH]...` | Any Bot API method except the five the bridge keeps |
| `send CHAT_ID MARKDOWN [--reply-to ID] [--thread ID]` | A Rich Markdown message |
| `upload`, `upload-animation`, `upload-voice CHAT_ID FILE [CAPTION]` | A photo, animation, video or document by file type; an animation; a voice message |
| `upload-album CHAT_ID FILE... [--caption TEXT]` | 2–10 photos or videos |
| `forward SOURCE_CHAT MESSAGE_ID DEST_CHAT [--thread ID]` | Forward one message |
| `delete CHAT_ID MESSAGE_ID` | Delete one live message; the archive keeps it |
| `media FILE_ID OUTPUT_PATH` | Download a Telegram file |
| `silent` | End the turn without a message |
| `approve REQUEST_JSON` / `approve status ID` | Ask the operator, or read the result |
| `query COLLECTION search\|query\|aggregate\|documents JSON` | Read dreamdb |
| `memory describe\|search\|query` | Read the session log |
| `metrics` | Bridge metrics |
| `usage [CHAT_ID] [LIMIT]` | Token usage by user, topic, thread and day |
| `trigger list\|add NAME\|remove NAME` | Trigger names |
| `t3 …` | Operator-approved work on T3 Code machines |

`loylex-warp status|health|restart|proxy-url|cli …` controls the pinned Cloudflare WARP client in
local proxy mode at `127.0.0.1:40000`, an opt-in egress per slot.

## Changing Loylex

Every change is a pull request to `main`, and every merge deploys:

1. The agent pushes a branch through the bridge's git proxy and opens a PR as the GitHub App.
2. `check` (typecheck, lint, tests) and `guard` run. `guard` fails when the PR touches a protected
   path: `.github/`, `src/bridge/`, `src/shared/`, `containers/bridge.Containerfile*`, `deploy/`,
   and the instructions `AGENTS.md`, `CLAUDE.md` and `instructions/`.
3. An unprotected PR is merged by the agent. A protected one needs
   `loylex approve '{"kind":"merge","pr":N}'`: the operator sees title, link and files in
   Telegram, and Approve merges it with the operator's token; Reject comments and closes it.
   Approving or merging on GitHub works too.
4. The `images` workflow builds `ghcr.io/chelokot/loylex-{bridge,agent}:sha-<40>` and calls the
   supervisor over the tailnet. It deploys only the head of `main` and only what changed: host
   files for `deploy/`, dreamdb when its pins change, the bridge, and a blue/green agent rollover
   in which the new slot connects first and the old one finishes its jobs.

Other approvals, all shown verbatim in Telegram and decided only by operator `426043802`:
`command` runs a host command as `loylex`, `github` makes an api.github.com call as the operator,
`t3` runs a T3 Code operation. See [skills/github-approval/SKILL.md](skills/github-approval/SKILL.md)
and [deploy/host/approvals.md](deploy/host/approvals.md).

## Host installation

On Fedora 43/44 or the Rocky Linux host, create root-readable files with the Telegram token, a
random bridge secret and the OpenAI API key. Put the GitHub App key and the two dreamdb keys in
`/home/loylex/.config/loylex/` as `github-app-key.pem`, `dreamdb-write-key` and `dreamdb-read-key`
([deploy-on-merge.md](deploy/host/deploy-on-merge.md), [dreamdb](deploy/dreamdb/README.md)), and
the one-year token printed by `claude setup-token` as `claude-oauth-token`
([renewal](deploy/host/claude-code-audit.md#login)).
From a `main` checkout whose images exist run:

```bash
sudo deploy/scripts/install-host.sh /root/loylex-telegram-token /root/loylex-bridge-token /root/loylex-openai-api-key
```

It creates the locked `loylex` user with rootless Podman, installs and version-locks the pinned
PM3 (`deploy/host/versions.env`), Podman and Podman Compose, creates the volumes and secrets,
registers the PM3 projects `loylex-bridge`, `loylex-dreamdb` (left disabled until bootstrapped)
and `loylex-worker-blue|green` (one enabled), and starts backups and the supervisor.

Then:

1. Branch protection, the GitHub App, the tailnet grant and `LOYLEX_DEPLOY_HOST`:
   [deploy/host/deploy-on-merge.md](deploy/host/deploy-on-merge.md).
2. The operator token as the Podman secret `loylex-github-token` for approvals.
3. Enabling dreamdb and the count comparison: [deploy/dreamdb/README.md](deploy/dreamdb/README.md).
4. Provider logins in the agent home: Codex (`codex login --device-auth`), optional second Codex
   fallback (`CODEX_HOME=/home/loylex/.codex-fallback codex login --device-auth`), and Antigravity
   accounts (`ANTIGRAVITY_HOME`, default `/home/loylex/.antigravity`, and
   `ANTIGRAVITY_FALLBACK_HOME`, default `/home/loylex/.antigravity-fallback`).

On first start the agent imports its v1 tables through `/v1/legacy/export`.

Jobs run on Claude Code by default and fall back through Codex, Codex 2
(`CODEX_FALLBACK_HOME`, default `/home/loylex/.codex-fallback`), Antigravity
(`ANTIGRAVITY_HOME`, default `/home/loylex/.antigravity`), and Antigravity 2
(`ANTIGRAVITY_FALLBACK_HOME`, default `/home/loylex/.antigravity-fallback`) when a provider hits
a usage limit or its login fails; a thread otherwise resumes on the provider that created it.
Claude Code and Antigravity go through the host proxy in [deploy/host/squid.conf](deploy/host/squid.conf).
Never commit Telegram, GitHub or provider credentials.

## Backfilling a chat

Bots cannot read old history. Export the chat as JSON from Telegram Desktop and import it into
dreamdb with the bridge's write key:

```bash
podman cp result.json loylex-bridge:/tmp/result.json
podman exec loylex-bridge bun /app/src/bridge/import.ts /tmp/result.json --chat-id=-1001234567890
```

The import keeps messages that are already stored. `--replace` overwrites them with the export's
version, including messages the bot archived live.

## Development

```bash
bun install
bun run check
podman build -f containers/bridge.Containerfile -t loylex-bridge .
podman build -f containers/agent.Containerfile -t loylex-agent .
```

`bun install` enables `.githooks`, whose pre-commit hook rejects hand-written files over 5000
tokens (bytes / 4).

## Credit and provenance

Loylex is a GitHub fork of
[ExposedCat/context-tg](https://github.com/ExposedCat/context-tg), created by Artem Prokop.
The original commit history remains intact. Artem's durable-thread, remembered-chat, media,
and rich-message work was the conceptual launchpad; респект Артёму.

The upstream repository did not contain a license file when this fork was created. See
[NOTICE.md](NOTICE.md) before redistributing derivative code.
