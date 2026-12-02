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
  one upsert per collection per flush window: 2 s, or as soon as 500 events are pending.

## Bootstrap

A collection cannot be created empty, so the collections are built from the v1 archive.

1. Stop the v1 bridge cleanly. The legacy database is read as immutable, and both
   `migrate-archive` and `/v1/legacy/export` refuse it while `loylex.sqlite-wal` holds writes.
2. Write the create sources, then create each collection in a one-off container of the dreamdb
   image with the volume at `/var/lib/dreamdb`, this directory at `/mappings` and the sources at
   `/sources`:

   ```bash
   bun src/bridge/migrate-archive.ts sources <sources> --legacy <legacy loylex.sqlite>
   for c in messages users chats; do
     dreamdb collection --catalog /var/lib/dreamdb/catalog --name $c create \
       --mapping /mappings/$c.mapping.json --source /sources/$c
   done
   ```

   Without a legacy archive, create each collection from a one-line `posts.jsonl` seed document,
   then remove it with `dreamdb collection --catalog /var/lib/dreamdb/catalog --name <c> delete --id <seed id>`.
3. Write `/var/lib/dreamdb/auth.json` as `{"master_key": {"sha256": "<hex digest of the master key>"}}`
   and start `dreamdb-sync` and `dreamdb-search` (pm3 project `loylex-dreamdb`).
4. With the master key, create the two keys once and store them as the podman secrets
   `loylex-dreamdb-write-key` and `loylex-dreamdb-read-key`:

   ```bash
   curl -H "Authorization: Bearer $MASTER" -d '{"name": "loylex-bridge", "scopes": ["sync.write"], "collections": ["messages", "users", "chats"]}' http://loylex-dreamdb-sync:8738/api/keys
   curl -H "Authorization: Bearer $MASTER" -d '{"name": "loylex-agent", "scopes": ["sync.read", "search"], "collections": ["messages", "users", "chats"]}' http://loylex-dreamdb-sync:8738/api/keys
   ```

5. Start the v2 bridge and agents, then check that every legacy chat arrived:

   ```bash
   DREAMDB_SYNC_URL=http://loylex-dreamdb-sync:8738 DREAMDB_READ_KEY_FILE=<read key> \
     bun src/bridge/migrate-archive.ts compare --legacy <legacy loylex.sqlite>
   ```
