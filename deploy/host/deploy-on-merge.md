# Deploy on merge: one-time setup

A push to `main` builds the images (`.github/workflows/images.yml`), then the `deploy` job joins the
tailnet as `tag:loylex-ci` and calls `POST http://$LOYLEX_DEPLOY_HOST:8791/v1/deploy {"sha"}`.
The supervisor deploys only the current head of `main`, read from the public GitHub API; any other
sha gets 409, the deployed sha is a 200 noop. Changed paths since the deployed commit pick the work:
the bridge image, the agent image (blue/green), and `deploy/**` host files. A failed health check
restores the previous Compose file and bridge; the deployed sha is recorded only after success.

## 1. Branch protection

`check` and `guard` must come from GitHub Actions (app id 15368), with linear history and no
required approvals. Admins are not enforced, so the operator can merge a PR that fails `guard`.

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
    "required_approving_review_count": 0
  },
  "restrictions": null,
  "required_linear_history": true,
  "allow_force_pushes": false,
  "allow_deletions": false
}
EOF
```

## 2. GitHub App for the agent

Create a GitHub App owned by `chelokot`, installed only on `chelokot/Loylex`, with no webhook and
these repository permissions:

| Permission | Access |
| --- | --- |
| Contents | Read and write |
| Pull requests | Read and write |
| Metadata | Read |
| Workflows | No access |
| Administration | No access |

Everything else stays at no access. The bridge holds its private key and proxies `/v1/github/*`
and `/v1/git/*` for the agent.

## 3. Tailscale

Create an OAuth client with the `auth_keys` write scope and tag `tag:loylex-ci`, and store it as the
repository secrets `TS_OAUTH_CLIENT_ID` and `TS_OAUTH_SECRET`. Add to the tailnet policy:

```json
{
  "tagOwners": { "tag:loylex-ci": ["autogroup:admin"] },
  "grants": [
    { "src": ["tag:loylex-ci"], "dst": ["<host tailnet IPv4>"], "ip": ["tcp:8791"] }
  ]
}
```

`<host tailnet IPv4>` is `tailscale ip -4` on the Loylex host. No other grant may include `tag:loylex-ci`.

## 4. Repository variable

Set it to the output of `tailscale ip -4` on the host:

```sh
gh variable set LOYLEX_DEPLOY_HOST -R chelokot/Loylex --body 100.x.y.z
```

## 5. Host

Run `deploy/scripts/install-host.sh` as root from a checkout of a `main` commit whose images
`ghcr.io/chelokot/loylex-{bridge,agent}:sha-<7>` already exist. It pins those digests, records the
commit in `~/.local/state/loylex-supervisor/state.json`, binds the deploy listener to the host's
tailnet IPv4 and opens 8791/tcp only on `tailscale0` (zone `loylex-tailnet`, which also allows SSH).
