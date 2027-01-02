# Approvals

The host supervisor owns every action that needs the operator. The agent asks through the bridge
(`POST /v1/approvals`); the bridge forwards to the supervisor's bridge listener.

## Bridge listener

TLS on port 8790 with the certificate in `~/.config/loylex/bridge-certificate.pem`, mounted in the
bridge as `loylex-bridge-supervisor-ca`. Every route needs `Authorization: Bearer` with
`~/.config/loylex/bridge-supervisor-token` (`loylex-bridge-supervisor-token` in the bridge).

| Route | Result |
| --- | --- |
| `POST /v1/approvals/submit {chatId, replyId, threadId, operation}` | `ApprovalStatus`, after the Telegram notice is sent; for `t3-status`, `t3-connection`, `machine-status` and `machine-key`, the answer at once |
| `GET /v1/approvals/<id>` | `ApprovalStatus` |
| `POST /v1/approvals/callback <Telegram callback query>` | `{accepted, state}` |
| `POST /v1/bridge/rollback-agent` | `{ok: true, slot}`: the previous agent slot is live again |
| `GET /v1/bridge/status` | `{deployedSha, activeSlot, components}` |

`operation` is `ApprovalRequest` from `src/shared/protocol.ts`. The bridge builds this body from
the agent's `ApprovalSubmission {chatId, replyTo, messageThreadId, request}`, filling a missing
`cwd` or `body` with `null`.

## Direct access

The bridge issues a random ticket on first delivery of a fresh Telegram message matching
the reviewed chat and user pairs. The router stores a random nonce in a separate SQLite table keyed by event sequence
and update ID. Only a running job matching both can use it. The bearer ticket is derived with HMAC using the existing bridge secret and never stored. Finishing the job removes it.
The bridge persists the digest, sender, chat, message and original one-hour deadline.
A restart no longer revokes this grant. A new job, edit or manual resume cannot inherit it.
No command is replayed. Reverting the change restores restart revocation. The two additive
tables and cleanup trigger can remain unused on rollback. The session socket strips caller-provided tickets.
The bridge supplies actor and purpose to the supervisor. POST /v1/approvals/result checks
the actor before returning a private result. The old GET cannot read direct results.

Machine commands, diagnostics and Telegram chains start only after both audit messages
are delivered. They show sender, purpose, action and completion without arguments or output.
Shared machine windows are disabled. The operator can run arbitrary machine commands and
Telegram chains. Other senders get exact commands and public lookups. A single numeric
delegation permits editing the pinned bot profile. Login and infrastructure still need
the operator. Interrupted work is failed on restart and never retried automatically.

Reviewed against adf9e3e. No new packages, images, mounts, endpoints outside the existing
bridge and supervisor, or changes to signing, deployment or health checks. The host installs
loylex_*.py through loylex_deploy.py. Revert the PR and redeploy to restore the previous
snapshot and approval flow. Preserve both private snapshot files for rollback.

## Operator requests

On a live operator ticket the same dual notice and private result apply to enrolled
operator T3 actions, GitHub API calls, opening a PR, and merging a reviewed PR with
`expectedHead`, each with a public purpose. The three GitHub kinds share one hourly session
message, like the commands of a computer. An API call that can reach `chelokot/Loylex`
(its path, `/graphql`, `/repositories/ID` or dot segments) keeps the button, so it cannot
replace the reviewed merge. On artem both Artem and the operator get direct audited T3 access. Only Artem approves enrollment.
A direct merge checks the full SHA against GitHub, excludes manual review paths, and
requires a successful GitHub Actions `check` on that commit. Without a live operator
ticket a pinned merge is rejected. Without the pin the existing button flow applies.

Reviewed against 9cd8ed6. The supervisor uses the existing GitHub client and checks API,
delivery path, ticket lifetime and SQLite tables. No new dependencies, permissions,
credentials, images or installation steps. Revert and redeploy to restore button handling.

## Kinds

| Kind | Telegram notice | Approve | Lifetime |
| --- | --- | --- | --- |
| `merge {pr}` | Title, link, author, head, base (only `main` is accepted), the number of protected paths changed, and the changed paths in `<details>`, protected first, 100 shown | Approve review (unless the operator wrote the PR), then GraphQL `mergePullRequest` with `expectedHeadOid` of the shown head and `REBASE` | 7 days |
| `command {command, cwd, timeoutSeconds}` | The exact command in a collapsed code block, cwd (`~` when `null`), timeout (1 to 3600 s) | `bash -lc` as `loylex`, process group killed at the timeout; result is the exit code and the last 64 KiB of combined output | 1 hour |
| `github {method, path, body}` | Method, path, body as JSON in `<details>` | The call on api.github.com with the operator token; result is the HTTP status and body | 1 hour |
| `telegram-login {apiId, apiHash, phone}` | The app id and the last two digits of the phone | Signs the operator's account in; the notice says when Telegram asks for the code and the cloud password | 1 hour |
| `t3 {machine, action, arguments}` | The T3 operation | The operation on that T3 machine | 1 hour |

Reject closes the request. For `merge` it also comments "Rejected in Telegram" and
closes the PR. Every 30 seconds the supervisor polls pending merges: merged on GitHub becomes
`done`, closed becomes `rejected`, an operator approval on GitHub becomes `approved` (waiting for
the merge). Expired requests become `rejected`. A merge is pinned to the head and base shown in
Telegram: a push or a retarget after the request makes Approve fail. The paths come from the git
trees of the merge base and the shown head, so they cannot change after the notice, and they are
matched against `main`'s `.github/protected-paths`.

## T3 over the tailnet

A computer on the tailnet pairs without T3 Connect. `t3 pair MACHINE PEER` (approved) registers an
MCP client on `https://PEER.<MagicDNS suffix>`, keeps the PKCE verifier and state on the host for
10 minutes and sends the authorization link. The operator approves Full access on that computer's
T3 page and replies with the `http://127.0.0.1/t3-native-enrollment?…` address it redirects to;
`t3 confirm-pair MACHINE ADDRESS` (approved) consumes the attempt once, checks issuer and state and
exchanges the code with the host's verifier, so the code is useless on its own. The grant is stored
like a T3 Connect grant and later operations follow the same rules. A `*.ts.net` name
is resolved from the peer list of `tailscale status --json` under the tailnet's MagicDNS suffix,
never from DNS, and the tailnet policy must grant this host `tcp:443` on that computer.

## Computers over the tailnet

Each of the operator's computers runs `machine serve` from
[chelokot/machine](https://github.com/chelokot/machine) on port 7477 of its tailnet address. It
accepts only requests signed with the host's P-256 key, `~/.config/loylex/machine-key.json`
(created on first use, never mounted into a container); its public key, from `machine-key`, is
configured on the computers. The agent container can reach the tailnet itself, so the signature,
not the source address, keeps it from running anything without a signed order. Every request is
`POST`, the body is `{"stamp": {address, issuedAt, nonce}, ...}` and the header
`Loylex-Signature` is the base64url raw ECDSA signature of `PATH\nBODY`. A computer refuses a
stamp for another address, older than its own start, more than 60 s off its clock, or a nonce it
has seen.

- `machine` (audited) posts `/run {command, cwd, timeoutSeconds}`. The computer runs
  `bash -lc` in its `dev` container under `timeout`, so a timed-out command exits 124.
- `machine-status {machine}` (no approval, 20 a minute) posts `/status` and returns
  `{machine, status}`: system, CPU, memory, disks, GPUs, batteries, top processes and the dev
  container.
- `machine-key` (no approval) returns `{publicKey, port}`.

The machine name is a peer of `tailscale status --json`, as for T3, and the tailnet policy must
grant this host `tcp:7477` on that computer.

## The operator's Telegram account

`src/bridge/telegram-account/client.py` (Telethon) keeps the session and app credentials in
`/data/telegram-account` of the bridge. Nothing in the bridge starts it: the supervisor runs it with
`podman exec` for one audited request at a time, and once without connecting, before the notice, to
refuse a call that does not fit Telegram's schema. A login of any account but the operator's is logged
out at once. `telegram-login-answer {answer}` (no approval) passes the code or password to a login that
is waiting for one; the supervisor does not store it. The nightly backup of the bridge volume holds the
session, on the host only. End the session with an operator-requested `auth.logOut` or in Telegram, Devices.

Reviewed 2026-12-27: the Telethon 1.46.0 wheel equals Codeberg tag `v1.46.0` (commit `22e39ce3`),
including the code generated from its schemas. It and pyaes 1.6.1, rsa 4.9.1 and pyasn1 0.6.5 are pure
Python, pinned by hash and installed when the image is built; PyPI lists no advisories for these
versions. Residual risk: it runs beside the bot token in the bridge. Update by reviewing a new wheel
against its tag and changing the hash; roll back by reverting the pull request.

## Rules

- The operator (426043802) decides pending approvals except T3 alias `artem` (849670500).
- Only a live callback from the designated human approver, on the original chat and message of a
  pending, unexpired request decides it. The agent can edit any message of the bot, so the notice
  in the callback must have the text and buttons Telegram returned when it was sent. `edit_date`
  is ignored: a reaction sets it too. A callback whose `message` is an `InaccessibleMessage` or
  that carries only `inline_message_id` is refused: neither shows the notice.
- `pending -> executing` is committed before the single attempt. An execution interrupted by a
  restart is marked failed and never replayed.
- At most three active requests per chat, ten in total and thirty created per hour.
- The operator token is the Podman secret `loylex-github-token`; the bot token is
  `loylex-telegram-token`. Neither leaves the host.
- State: `~/.local/state/loylex-supervisor/approvals.sqlite`.

Admin bypass: branch protection does not apply to repository admins unless "Do not allow bypassing
the above settings" is enabled
([About protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)),
so the operator's merge of a PR that fails `guard` goes through. This path has not been exercised
live yet.
