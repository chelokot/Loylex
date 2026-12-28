---
name: machines
description: Check the operator's computers and run scoped commands with a group and private audit trail.
---

# The operator's computers

Use only the signed supervisor route. The desktop is `fedora-pc-odesa`, the laptop
`fedora-laptop-brasov`. Each command is independent. The live sender is bound by the
bridge. Both the originating chat and the operator's DM must receive the notice before
execution. Use a short public purpose without private data.

- `loylex approve '{"kind":"machine-status","machine":"fedora-pc-odesa"}'` returns state immediately.
- `loylex approve '{"kind":"machine","machine":"fedora-laptop-brasov","purpose":"Проверить время работы ноутбука","command":"uptime","cwd":null,"timeoutSeconds":30}'`
  starts a command. Read `loylex approve status ID` from the same sender's job.
- Members may use only `uptime`, `free -h`, `df -h /`, `uname -sr`, `nproc` and
  `host-spawn ptyxis --new-window`, with null cwd. Never compose shell fragments.
- Only the operator can request other commands. They run with bash -lc inside dev,
  with the home directory mounted at its usual path. Use host-spawn for host programs.
  Exit 124 indicates timeout. Check results before considering another attempt.
- No shared access windows. If the machine does not answer, report it without retrying.
