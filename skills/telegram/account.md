# The operator's own Telegram account

Use `loylex approve` for MTProto. Each chain starts after both the chat and the
operator's DM receive its public purpose and method list. No button is needed.
Only the operator can request private account operations. Others may resolve a public
username (peer ID only) or read the delegated bot profile via bots.getBotInfo.
Only Artem (849670500) and the operator may change that profile with bots.setBotInfo,
using bot ID 9205915318, an empty lang_code and nonempty name, about or description.
Never substitute a username or another account for Artem's ID.

```bash
loylex approve '{"kind":"telegram","purpose":"Проверить публичный ID","calls":"[{\"method\":\"contacts.resolveUsername\",\"params\":{\"username\":\"ChatWarsGame\"},\"delay\":0,\"expect\":null}]"}'
```

- `method` and the fields of `params` are those of https://core.telegram.org/methods, fields in
  snake_case. `calls` is JSON as text, so 64-bit ids keep every digit. Peers take a @username or
  `me`; other objects name their type in `_`, as in `{"_":"inputPeerUser","user_id":1,"access_hash":2}`;
  bytes are `{"_":"bytes","base64":"..."}`.
- `purpose` is a short public description without sensitive details.
- `delay` is the wait in seconds before a call; a chain has at most 20 calls and 300 s of delays.
  `expect` stops the chain unless the result of its call contains that text: in a dialog, read the
  answer with an `expect` before every message that depends on it. A stopped chain fails and still
  returns the results so far.
- Read the result with
  `loylex approve status ID`. Ask for few calls and small limits, and never repeat a call that may
  have gone through before checking its effect.
- Results may hold private messages, login codes and bot tokens: give the task only what it needs and
  never post a token in a group.

Connect the account with `{"kind":"telegram-login","apiId":1,"apiHash":"...","phone":"+..."}`. After
Approve the notice says what Telegram asks for; pass it on within 10 minutes with
`{"kind":"telegram-login-answer","answer":"..."}`. Telegram blocks a login whose code was sent in a
chat, so the operator sends the code reversed: reverse it back. Disconnect with `auth.logOut`.
