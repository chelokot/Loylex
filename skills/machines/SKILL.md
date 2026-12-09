---
name: machines
description: Read the state of the operator's computers (CPU, GPU, RAM, disks, battery, top processes) or run a command on one of them through an approval.
---

# The operator's computers

The computers are tailnet peers, named as in `tailscale status`: `fedora-pc-odesa` (desktop,
RX 7900 XTX) and `fedora-laptop-brasov` (laptop). Reach them only through `loylex approve`;
the supervisor signs every request, and a computer refuses anything else.

- State, no approval: `loylex approve '{"kind":"machine-status","machine":"fedora-pc-odesa"}'`.
  It returns JSON at once; answer from it rather than running a command for the same facts.
- Command: `loylex approve '{"kind":"machine","machine":"fedora-pc-odesa","command":"rocm-smi","cwd":null,"timeoutSeconds":60}'`.
  The operator sees the exact command and approves it, whoever asked. It runs once with
  `bash -lc` in the computer's `dev` container (Fedora, home mounted at the same path, host
  programs through `host-spawn`); `cwd: null` is the home directory. Exit 124 means the timeout
  stopped it. Read the result with `loylex approve status ID`.

Ask for the smallest command that answers the question and make it self-contained: nothing
carries over between runs except files. A computer that is asleep or off fails with
"No answer from …"; say so instead of retrying.
