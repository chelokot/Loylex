# dreamdb

The archive: `events`, `messages`, `users` and `chats`, one mapping each in this directory.

- `events` is the immutable log: one document per bridge event (`update`, `sent` or `bridge`), id
  `<seq>`, never updated. Legacy v1 updates have id `legacy-<update_id>` and no `seq`. `text` holds
  the message text or caption, or the callback data; `raw` holds the whole payload.
- `messages`, `users` and `chats` are views of the latest state derived from it. `edit_count` on a
  message counts the `edited_message`/`edited_channel_post` updates and the edited messages that Bot
  API calls returned; when it is above 0, the earlier versions are in `events`. A message the bot
  deleted keeps its fields and gains `deleted_at`, the time of the `deleted` notice.

One image runs two servers on the volume `loylex-dreamdb` (catalog at `/var/lib/dreamdb/catalog`):

| Service | Port | Serves | Who calls it |
| --- | --- | --- | --- |
| `dreamdb-sync` | 8738 | upsert, query, aggregate, documents | the bridge (write key), agents (read key) |
| `dreamdb-search` | 8737 | search with `risk`, ~1 s behind sync | agents (read key) |

The image is built for x86-64-v2 by the `image` workflow of `chelokot/dreamdb` (run by hand; its
summary prints the digest to pin), and the servers need `nofile` 65536. `dreamdb-sync` needs
`RAYON_NUM_THREADS: "8"`: rayon sizes its pool from the container's CPU limit, and with as many
collections committing at once as it has threads every commit and query hangs for good (one CPU:
a single upsert).

Both services are pinned by digest in `deploy/compose/compose.yaml` and change only through an
operator-approved PR. When a deploy changes either pin, the supervisor restarts `loylex-dreamdb`
before the bridge and waits for both servers to pass their health checks; if anything fails, it
restores the previous compose file and restarts what it had restarted.

## Writes

- `POST /api/collections/<c>/sync/upsert {"documents": [...]}` is durable once answered.
- An upsert merges fields: an explicit `null` removes a field, and a missing field keeps its value
  only when no other document of the same request has that field; otherwise it is removed too. So
  the bridge writes deletion markers (`id`, `chat_id`, `message_id`, `deleted_at`) in their own
  upsert after the messages.
- Fields missing from the mapping are dropped silently, so every mapping declares every field.
- Objects are accepted only as array elements (`media`). `forward_origin`, `copy_of` and `raw` are
  JSON strings.
- Every upsert request adds a delta shard that a background merge folds in later, so the bridge
  writes one upsert per collection per flush window: 2 s, or as soon as 500 events are pending.
  Measured with one CPU and 3 GB per server, 20,000 messages at 100/s: 84 flushes in 202 s,
  upsert p50/p99 181 ms/2.7 s for `events` and 128 ms/1.4 s for `messages`, at most 8 `events` and
  9 `messages` delta shards, 857 open files and 166 MB in `dreamdb-sync`, 705 files and 37 MB in
  `dreamdb-search`. Ten seconds after the stream `messages` was down to 1 delta, `events` stayed
  at 6. Upserting every event on its own (50/s) instead piled up 568 delta shards and 30,825 open
  files in `dreamdb-search`, then hung `messages` upserts after 7,000 events.
- `events` are written with `"if_absent": true`, so a retried flush never rewrites one. The bridge
  keeps each message's `edit_count` in its own database and advances it only with the archive cursor.

## Bootstrap

A collection cannot be created empty, so the collections are built from the v1 archive.

1. Stop the v1 bridge cleanly. The legacy database is read as immutable, and both
   `migrate-archive` and `/v1/legacy/export` refuse it while `loylex.sqlite-wal` holds writes.
2. Write the create sources, then create each collection in a one-off container of the dreamdb
   image with the volume at `/var/lib/dreamdb`, this directory at `/mappings` and the sources at
   `/sources`. `sources` also seeds the legacy edit counts into the bridge's database (the
   `bridge-data` volume's `bridge.sqlite`), so run it before the bridge first starts; a re-run never
   lowers a count the bridge has advanced:

   ```bash
   bun src/bridge/migrate-archive.ts sources <sources> --legacy <legacy loylex.sqlite> \
     --database <bridge.sqlite>
   for c in events messages users chats; do
     dreamdb collection --catalog /var/lib/dreamdb/catalog --name $c create \
       --mapping /mappings/$c.mapping.json --source /sources/$c
   done
   ```

   Without a legacy archive, or for a collection whose source came out empty (`events` when the
   legacy `updates` table is empty), create it from a one-line `posts.jsonl` seed document,
   then remove it with `dreamdb collection --catalog /var/lib/dreamdb/catalog --name <c> delete --id <seed id>`.
3. In the same container, create the bridge's write key and the agents' read key. Each command
   prints JSON; save its `key` on the host as `/home/loylex/.config/loylex/dreamdb-write-key` and
   `/home/loylex/.config/loylex/dreamdb-read-key` (mode 0600). `install-host.sh` refuses to run
   without them and creates the Podman secrets `loylex-dreamdb-write-key` and
   `loylex-dreamdb-read-key` from them.

   ```bash
   collections="--collection events --collection messages --collection users --collection chats"
   dreamdb key create --catalog /var/lib/dreamdb/catalog --name loylex-bridge --scope sync.write $collections
   dreamdb key create --catalog /var/lib/dreamdb/catalog --name loylex-agent --scope sync.read --scope search $collections
   ```
4. Write `/var/lib/dreamdb/auth.json` as `{"master_key": {"sha256": "<hex digest of the master key>"}}`.
5. Run `install-host.sh` ([deploy-on-merge.md](../host/deploy-on-merge.md#5-host)). It registers
   the pm3 project `loylex-dreamdb` but leaves it disabled, because the servers crash-loop without
   the catalog and `auth.json`; enable it once, as `loylex`:

   ```bash
   pm3 enable loylex-dreamdb --now
   ```
6. With the v2 bridge and agents running, check that every legacy chat and every legacy update
   arrived:

   ```bash
   DREAMDB_SYNC_URL=http://loylex-dreamdb-sync:8738 DREAMDB_READ_KEY_FILE=<read key> \
     bun src/bridge/migrate-archive.ts compare --legacy <legacy loylex.sqlite>
   ```
