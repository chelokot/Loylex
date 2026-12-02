# dreamdb

The archive: `messages`, `users` and `chats`, one mapping each in this directory. One image runs
two servers on the volume `loylex-dreamdb` (catalog at `/var/lib/dreamdb/catalog`):

| Service | Port | Serves | Who calls it |
| --- | --- | --- | --- |
| `dreamdb-sync` | 8738 | upsert, query, aggregate, documents | the bridge (write key), agents (read key) |
| `dreamdb-search` | 8737 | search with `risk`, ~1 s behind sync | agents (read key) |

The image must be built for x86-64-v2, and the servers need `nofile` 65536.

## Writes

- `POST /api/collections/<c>/sync/upsert {"documents": [...]}` is durable once answered.
- An upsert merges fields: a missing field keeps its value, an explicit `null` removes it.
- Fields missing from the mapping are dropped silently, so every mapping declares every field.
- Objects are accepted only as array elements (`media`). `forward_origin` and `raw` are JSON strings.
- Every upsert request adds a shard that is not merged while the server runs, so the bridge writes
  one upsert per collection per flush window (2 s, or sooner at 500 events).

## Bootstrap

A collection cannot be created empty. Stop the v1 bridge, then build the collections from the
legacy archive:

```bash
bun src/bridge/migrate-archive.ts sources /tmp/archive --legacy <legacy loylex.sqlite>
for c in messages users chats; do
  dreamdb collection --catalog /var/lib/dreamdb/catalog --name $c create \
    --mapping deploy/dreamdb/$c.mapping.json --source /tmp/archive/$c
done
```

Without a legacy archive, create each collection from a one-line `posts.jsonl` seed document, then
remove it with `dreamdb collection --catalog /var/lib/dreamdb/catalog --name <c> delete --id <seed id>`.

`/var/lib/dreamdb/auth.json` holds `{"master_key": {"sha256": "<hex digest of the master key>"}}`.
With the master key, create the two keys once and store them as the podman secrets
`loylex-dreamdb-write-key` and `loylex-dreamdb-read-key`:

```bash
curl -H "Authorization: Bearer $MASTER" -d '{"name": "loylex-bridge", "scopes": ["sync.write"], "collections": ["messages", "users", "chats"]}' http://loylex-dreamdb-sync:8738/api/keys
curl -H "Authorization: Bearer $MASTER" -d '{"name": "loylex-agent", "scopes": ["sync.read", "search"], "collections": ["messages", "users", "chats"]}' http://loylex-dreamdb-sync:8738/api/keys
```

Start the servers and the v2 bridge, then check that every legacy chat arrived:

```bash
DREAMDB_SYNC_URL=http://loylex-dreamdb-sync:8738 DREAMDB_READ_KEY_FILE=<read key> \
  bun src/bridge/migrate-archive.ts compare --legacy <legacy loylex.sqlite>
```
