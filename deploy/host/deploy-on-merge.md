# Deploy on merge: one-time setup

A push to `main` builds the images (`.github/workflows/images.yml`), then the `deploy` job joins the
tailnet as `tag:loylex-ci` and calls `POST http://$LOYLEX_DEPLOY_HOST:8791/v1/deploy {"sha"}` with
`Authorization: Bearer` and the repository secret `LOYLEX_DEPLOY_TOKEN` (401 without it).
The supervisor deploys only the current head of `main`, read from the public GitHub API; any other
sha gets 409, the deployed sha is a 200 noop. Changed paths since the deployed commit pick the work:

- `deploy/**` reinstalls the host files (scripts, Compose, systemd units), carrying over the
  deployed bridge and agent pins. When that changes a dreamdb pin, `loylex-dreamdb` restarts
  first and must pass its health checks;
- a bridge change pins `loylex-bridge:sha-<40>`, and a bridge or Compose change restarts the bridge;
- an agent change pins `loylex-agent:sha-<40>` (a Compose change alone keeps the live image), and
  either rolls the agent into the inactive slot: it starts and passes its health check, then the
  old slot drains its jobs and stops. Every roll, `/rollback` included, first writes the slot's
  `LOYLEX_AGENT_GENERATION` in the Compose file: the roll time in ms, above both slots' values, so
  the recreated container keeps it across restarts and only a newer roll supersedes it;
- changed units reload systemd, and changed supervisor files restart the supervisor 10 s later.

Images are built only on pushes to `main` (or a manual run by the operator) and tagged with the full
commit sha, so no other ref can produce a tag the supervisor pulls.

A failure before the new agent slot is live restores the host files and the Compose file and
restarts what was restarted; once the new slot is live it stays, and the systemd reload and
supervisor restart still run. The deployed sha is recorded only after success, and those steps
follow the paths changed since it, so a retry of the same sha repeats them.

## 1. Branch protection

`check` and `guard` must come from GitHub Actions (app id 15368), with linear history and no
required approvals. Admins are not enforced, so the operator can merge a PR that fails `guard`.

Since 2026-12-02 GitHub blocks `pull_request_target` in public repositories unless an Actions
policy allows it, so `guard` needs one, scoped to its own file:

```sh
gh api -X POST repos/chelokot/Loylex/actions/policies --input - <<'EOF'
{
  "name": "Allow pull_request_target for guard",
  "enforcement": "active",
  "conditions": {"workflow_path": {"include": [".github/workflows/guard.yml"], "exclude": []}},
  "rules": [{"type": "restrict_action_events", "parameters": {"allowed_events": ["pull_request_target"]}}]
}
EOF
```

```sh
gh api -X PUT repos/chelokot/Loylex/branches/main/protection --input - <<'EOF'
{
  "required_status_checks": {
    "strict": true,
    "checks": [
      {"context": "check", "app_id": 15368},
      {"context": "guard", "app_id": 15368}
    ]
  },
  "enforce_admins": false,
  "required_pull_request_reviews": {
    "dismiss_stale_reviews": false,
    "require_code_owner_reviews": false,
    "required_approving_review_count": 0,
    "require_last_push_approval": false
  },
  "restrictions": null,
  "required_linear_history": true,
  "allow_force_pushes": false,
  "allow_deletions": false
}
EOF
```

## 2. GitHub App for the agent

The App is `loylex-agent` (id 6037946, installation 188541260), owned by `chelokot`, installed
only on `chelokot/Loylex`, with no webhook and these repository permissions:

| Permission | Access |
| --- | --- |
| Contents | Read and write |
| Pull requests | Read and write |
| Metadata | Read |
| Workflows | No access |
| Administration | No access |

Everything else stays at no access. The bridge holds its private key and proxies `/v1/github/*`
and `/v1/git/*` for the agent. Save its private key on the host as
`/home/loylex/.config/loylex/github-app-key.pem` (mode 0600); `install-host.sh` creates the Podman
secret `loylex-github-app-key` from it. Its ids are set on the bridge in
`deploy/compose/compose.yaml`.

## 3. Tailscale

The deploy job joins the tailnet through workload identity federation, without a stored secret:
a trust credential (OpenID Connect, issuer GitHub) with the `auth_keys` write scope, tag
`tag:loylex-ci` and subject `repo:chelokot@33162553/Loylex@1317220659:ref:refs/heads/main`, so only
runs on main can use it. Its client id and audience are the repository secrets
`TS_OAUTH_CLIENT_ID` and `TS_AUDIENCE`. The tailnet policy (`chelokot/tailnet`) owns
`tag:loylex-ci` and grants it only `tcp:8791` on the Loylex host; no other grant may include it.

## 4. Repository variable

Set it to the output of `tailscale ip -4` on the host:

```sh
gh variable set LOYLEX_DEPLOY_HOST -R chelokot/Loylex --body 100.77.232.19
```

## 5. Host

Put the operator files in `/home/loylex/.config/loylex/` first: `github-app-key.pem` (section 2)
and `dreamdb-write-key` and `dreamdb-read-key` (the dreamdb bootstrap in
[`deploy/dreamdb/README.md`](../dreamdb/README.md)). The installer refuses to start while one is
missing and creates the Podman secret of each one that does not exist yet.

Run `deploy/scripts/install-host.sh` as root from a checkout of a `main` commit whose images
`ghcr.io/chelokot/loylex-{bridge,agent}:sha-<40>` already exist. It pins those digests, records the
commit in `~/.local/state/loylex-supervisor/state.json`, sets both agent generations to the install
time in ms, binds the deploy listener to the host's tailnet IPv4 and opens 8791/tcp only on
`tailscale0` (zone `loylex-tailnet`, which also allows SSH).
It also creates `/home/loylex/.config/loylex/deploy-token` (mode 0600) when it is missing; the
supervisor does not start without it. Store it as the deploy secret right after the installer:

```sh
sudo cat /home/loylex/.config/loylex/deploy-token | gh secret set LOYLEX_DEPLOY_TOKEN -R chelokot/Loylex
```

The squid proxy (`deploy/host/squid.conf`, installed only by this installer) refuses every
destination on the host itself, the tailnet and private or link-local networks, so a container
cannot use it to reach the supervisor's listeners or the operator's machines.
