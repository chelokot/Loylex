# The operator's own Telegram account

`loylex telegram` acts as the bot. To act as the operator, ask for a chain of MTProto
calls, one button for all of them:

```bash
cat > calls.json <<'EOF'
[{"method":"messages.sendMessage","params":{"peer":"@BotFather","message":"/newbot"},"delay":0,"expect":null},
 {"method":"messages.getHistory","params":{"peer":"@BotFather","offset_id":0,"offset_date":0,"add_offset":0,"limit":1,"max_id":0,"min_id":0,"hash":0},"delay":3,"expect":"choose a name"}]
EOF
jq -Rs '{kind:"telegram",purpose:"Создать Артёму бота @ChatWarsGame",calls:.}' calls.json > request.json && loylex approve @request.json
```

- `method` and the fields of `params` are those of https://core.telegram.org/methods, fields in
  snake_case. `calls` is JSON as text, so 64-bit ids keep every digit. Peers take a @username or
  `me`; other objects name their type in `_`, as in `{"_":"inputPeerUser","user_id":1,"access_hash":2}`;
  bytes are `{"_":"bytes","base64":"..."}`.
- `purpose` is one plain sentence in Russian saying what the person gets from this approval. The host
  puts it on top, describes every call in words and folds the exact calls.
- `delay` is the wait in seconds before a call; a chain has at most 20 calls and 300 s of delays.
  `expect` stops the chain unless the result of its call contains that text: in a dialog, read the
  answer with an `expect` before every message that depends on it. A stopped chain fails and still
  returns the results so far.
- Every request needs its own button, pressed by the operator or Artem, reads included, whoever
  asked for it. Read the result with
  `loylex approve status ID`. Ask for few calls and small limits, and never repeat a call that may
  have gone through before checking its effect.
- Results may hold private messages, login codes and bot tokens: give the task only what it needs and
  never post a token in a group.

Connect the account with `{"kind":"telegram-login","apiId":1,"apiHash":"...","phone":"+..."}`. After
Approve the notice says what Telegram asks for; pass it on within 10 minutes with
`{"kind":"telegram-login-answer","answer":"..."}`. Telegram blocks a login whose code was sent in a
chat, so the operator sends the code reversed: reverse it back. Disconnect with `auth.logOut`.
