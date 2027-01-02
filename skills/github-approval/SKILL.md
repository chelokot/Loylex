---
name: github-approval
description: Change Loylex through a pull request, merge it, and audit protected merges, host commands or GitHub calls that need the operator's account.
---

# Changing Loylex

Every change to chelokot/Loylex is a pull request to `main`. A merge deploys itself: CI builds the
images and the host supervisor rolls out what changed.

1. Work on a branch in your clone. Git goes through the bridge
   (`git config url."http://loylex-bridge:8787/v1/git/".insteadOf https://github.com/`), so
   `git push origin BRANCH` works without credentials.
2. Open the PR through the bridge GitHub proxy, which calls api.github.com as the Loylex app:
   `POST http://loylex-bridge:8787/v1/github/repos/chelokot/Loylex/pulls` with
   `{"title", "head": "BRANCH", "base": "main", "body"}` and
   `Authorization: Bearer $(cat "$LOYLEX_BRIDGE_TOKEN_FILE")`.
3. Wait for the `check` and `guard` checks.
   - Both pass: merge it yourself with
     `PUT /v1/github/repos/chelokot/Loylex/pulls/N/merge {"merge_method": "rebase"}`.
   - If only `guard` fails on protected paths and the live requester is the operator,
     use `loylex approve '{"kind":"merge","pr":N,"expectedHead":"FULL_REVIEWED_SHA","purpose":"PUBLIC_REASON"}'`.
     The supervisor checks the pinned commit and CI and logs to both chats before merging.
     If the head moves, review the new diff and wait for its checks again.
   - For the security constitution, authentication, approval checks, other senders or a
     manual-review response, request the operator button with
     `loylex approve '{"kind":"merge","pr":N}'`. The operator sees the title, link and files in
     Telegram; Approve merges the head that was shown, Reject comments and closes it. Approving or
     merging on GitHub counts too. A push after the request makes Approve fail: ask again.
   - `check` fails: fix the branch and push again.

Only the operator may decide a protected request.

# Other approvals

- Host command, run by the supervisor as the `loylex` user:
  `loylex approve '{"kind":"command","command":"systemctl --user status pm3","cwd":null,"timeoutSeconds":60}'`.
  The result has the exit code and the last 64 KiB of output.
- GitHub call with the operator's account (POST, PUT, PATCH or DELETE on api.github.com):
  `loylex approve '{"kind":"github","method":"POST","path":"/repos/OWNER/NAME/issues","body":{"title":"..."},"purpose":"PUBLIC_REASON"}'`.
  A live operator request runs at once, without a button. Calls, merges and pull requests share one
  hourly GitHub message in both chats; it shows the method, path and purpose, never the body.
  Calls on chelokot/Loylex itself, `/graphql` and `/repositories/ID` still ask for the button:
  use the bridge GitHub proxy or `merge` for Loylex.
- Pull request to another repository (one you cannot push to): commit in a clone, then send
  `{"kind":"pull-request","repository":"OWNER/NAME","base":"main","title":"...","body":"...","patch":"..."}`
  with `patch` = `git format-patch --stdout BASE..HEAD` against the current tip of `base`.
  Include a short public `purpose` for a live operator request. Both chats receive the audit
  without the patch. Other senders need the operator to approve the diff. The host applies it with `git am`, pushes it to the operator's fork
  (the repository itself when the operator owns it) and opens the PR. Every notice fits one
  Telegram message (32 KiB), so a bigger diff must be split into several pull requests.

`loylex approve` prints the request id and state; `pending` means it waits for the operator. Check
the state and the result later with `loylex approve status ID`. A request expires after an hour
(a pull request after a day, a merge after a week). A failed or interrupted request is never
retried: check what happened before asking again.
