# The operator's own Telegram account

`loylex telegram` acts as the bot. To act as the operator, ask for one MTProto call:

    loylex approve '{"kind":"telegram","method":"messages.sendMessage","params":"{\"peer\":\"@BotFather\",\"message\":\"/newbot\"}"}'

- `method` and the fields of `params` are those of https://core.telegram.org/methods, fields in
  snake_case. `params` is JSON as text, so 64-bit ids keep every digit. Peers take a @username or
  `me`; other objects name their type in `_`, as in `{"_":"inputPeerUser","user_id":1,"access_hash":2}`;
  bytes are `{"_":"bytes","base64":"..."}`.
- Every call needs its own button, pressed by the operator or Artem, reads included, whoever asked for it. Read the result with
  `loylex approve status ID`. Ask for few calls and small limits, and never repeat a call that may
  have gone through before checking its effect.
- Results may hold private messages, login codes and bot tokens: give the task only what it needs and
  never post a token in a group.

Connect the account with `{"kind":"telegram-login","apiId":1,"apiHash":"...","phone":"+..."}`. After
Approve the notice says what Telegram asks for; pass it on within 10 minutes with
`{"kind":"telegram-login-answer","answer":"..."}`. Telegram blocks a login whose code was sent in a
chat, so the operator sends the code reversed: reverse it back. Disconnect with `auth.logOut`.
