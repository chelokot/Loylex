---
name: telegram
description: Send, upload, forward, delete or download Telegram content, call any Bot API method, and read the chat archive in dreamdb or your own session log.
---

# Telegram

Use the `loylex` command. The bridge owns the bot token; never seek or recreate it. Your final
text never reaches Telegram: every reply is a message you send, or `loylex silent`.

## Sending

- `loylex send CHAT_ID 'RICH MARKDOWN' [--reply-to MESSAGE_ID] [--thread THREAD_ID]` sends Rich
  Markdown. In groups reply to `telegram_message_id` and keep `telegram_message_thread_id`; in
  private chats send without a reply marker. Media blocks with a local path, such as
  `![caption](./shot.jpg)`, are uploaded with the message (see Photos and videos in answers).
- `loylex upload CHAT_ID FILE [CAPTION]` picks the type from the file: a JPEG or PNG up to 10 MB
  goes as a photo (`sendPhoto`), a `.gif` as an animation, a video as a video (`sendVideo`), and
  anything else as a document. To send an image as an uncompressed file, or one that `sendPhoto`
  refuses (width plus height above 10000, or a side ratio above 20), use
  `loylex telegram sendDocument '{"chat_id": ...}' --file document PATH`.
- `loylex upload-animation CHAT_ID FILE [CAPTION]` sends a GIF or silent MP4 animation (50 MB Bot
  API limit). GIFs are normalized to silent H.264/MPEG-4 first so Telegram builds a preview.
- `loylex upload-voice CHAT_ID FILE [CAPTION]` sends an OGG/Opus voice message.
- `loylex upload-album CHAT_ID FILE... [--caption TEXT]` sends 2–10 photos or videos; the caption
  goes on the first item.
- `loylex forward SOURCE_CHAT_ID MESSAGE_ID DESTINATION_CHAT_ID [--thread THREAD_ID]`.
- `loylex delete CHAT_ID MESSAGE_ID` deletes one live message; the archive keeps it. Use it only
  when the current request explicitly asks; Telegram still enforces permissions and age limits.
- `loylex media FILE_ID OUTPUT_PATH` downloads a Telegram file.
- `loylex silent` ends a turn that needs no message.

Wait for exit code 0 before treating a message as sent, and never send the same result twice.
Use the current request's metadata for chat and message IDs; never guess a destination.

## Any Bot API method

`loylex telegram METHOD [PARAMS_JSON] [--file FIELD PATH]...` calls any method except
`getUpdates`, `setWebhook`, `deleteWebhook`, `logOut` and `close`, and prints Telegram's `result`.
Files go as multipart fields named by `FIELD`; reference one in the params as `attach://FIELD`
where the method expects it. A single photo:

```bash
loylex telegram sendPhoto '{"chat_id": -1001234567890, "caption": "..."}' --file photo ./result.png
```

Look up a method on demand instead of guessing parameters: fetch
`https://core.telegram.org/bots/api.md` (the index of methods and types), then the linked page,
for example `https://core.telegram.org/bots/api/methods/sendmessage.md` or
`https://core.telegram.org/bots/api/types/message.md`.

To act from the operator's own account instead of the bot, read [account.md](account.md): the supervisor
checks the live sender and posts notices before executing delegated calls.

## Chat archive: dreamdb

`loylex query COLLECTION ENDPOINT JSON|@FILE` reads the archive. Collections:

- `messages`: the latest state of every message, id `CHAT_ID:MESSAGE_ID`, fields `chat_id`,
  `message_id`, `message_thread_id`, `date`, `edit_date`, `from_user_id`, `sender_chat_id`, `text`,
  `reply_to_message_id`, `media_group_id`, `forward_origin`, `copy_of`, `media`, `source`,
  `edit_count`, `deleted_at`, `raw`. `deleted_at` is set when the bot deleted the message; its
  text stays. `copy_of` names the source `{chat_id, message_ids}` of a copy or forward.
- `events`: the immutable log of every update, sent message and bridge notice, id `seq`, fields
  `seq`, `at`, `kind`, `update_type`, `chat_id`, `message_id`, `from_user_id`,
  `reply_to_message_id`, `text`, `raw`. Read it when `edit_count > 0`, for what was said before an
  edit, or for reactions and callbacks.
- `users` and `chats`: the latest profile of each.

`forward_origin`, `copy_of` and `raw` are JSON strings. `text` holds the text or caption. A `text`
filter needs every word of its query, in any order, each as a substring (`лочк` finds `ёлочка`);
it ignores case but not `ё`/`е`: put both spellings in an `or`. `_relevance` is a `search` sort
and needs a `text` filter.

Endpoints:

- `search` on the search server is about a second behind, takes a required `filter`, ranks text
  matches with the sort `_relevance`, and returns at most 100 hits per page. Prefer it risk-first:
  a `risk` contract such as `{"confidence": 0.99, "aggregate_rel_error": 0.1}` lets it answer
  faster with estimates and report the interval it achieved. Without `risk` (or with
  `"risk": null`) it is exact; use that when the result is critical.
- `query`, `aggregate` and `documents` on the sync server are exact and fresh. Use them for
  chronological ranges, counts and anything you will state as a fact.

```bash
loylex query messages search '{"filter": {"and": [{"terms": {"field": "chat_id", "values": [-1001234567890]}}, {"text": {"field": "text", "query": "лейло"}}]}, "sort": [{"field": "_relevance", "direction": "desc"}], "limit": 50, "risk": {"confidence": 0.99, "aggregate_rel_error": 0.1}}'
loylex query messages query '{"filter": {"and": [{"terms": {"field": "chat_id", "values": [-1001234567890]}}, {"range": {"field": "message_id", "min": 5000}}]}, "sort": [{"field": "message_id", "direction": "asc"}], "columns": ["message_id", "from_user_id", "text"], "limit": 200}'
loylex query messages documents '{"ids": ["-1001234567890:5001"]}'
loylex query messages aggregate '{"filter": {"terms": {"field": "chat_id", "values": [-1001234567890]}}, "aggs": {"senders": {"terms": {"field": "from_user_id"}}}}'
```

A `query` answer has `revision`, `total` and `hits` of `{id, values}` with every column as a
string. For the next page send the same request with that `revision` and an `offset`; stop when
you have `total` hits.

## Your own sessions: memory

`loylex memory describe | search FTS_QUERY [--limit N] | query SQL [PARAMS_JSON] [--max-rows N]`
reads your session log: read-only SQL over `turns`, `jobs` and `threads`, covering every group
and channel plus the current chat. Start with `describe`.

## Evidence gate for image-specific searches

When a user asks for a particular meme, screenshot, or other image, treat text matches,
captions, sender/date, forwarding metadata, and image dimensions as candidate evidence only.
Report an exact match only after downloading the live media with `loylex media` and checking
the image contents (visually or with OCR as appropriate). Inspect every item in a media group
when the request could refer to any of them.

An old `telegram_export` placeholder such as `File not included` cannot verify the image.
Keep it explicitly labeled as an unconfirmed candidate and request a fresh forward or upload
if exact identification is required; never present it as the found image.

## Reliable animation delivery

Treat transport success and a usable Telegram preview as separate outcomes. If a user reports a
black, static, or otherwise broken animation, inspect the actual source and reproduce the failure
boundary. Then send one corrected animation and verify its codec, dimensions, duration, and
successful bridge response before reporting completion. If the failure reveals a missing reusable
capability, fix the upload path and its tests through a pull request and complete the original
delivery in the same task rather than stopping at a diagnosis.

## Photos and videos in answers

When people want to see something (a game, a place, a product, a result), show it inside one rich
message: the text with the media in it, several shots as a `<tg-slideshow>` (swipeable) or a
`<tg-collage>` (grid), a trailer or a key photo as its own block. Not an album with the text in a
separate message.

Embed local files, not remote URLs. Telegram fetches remote media itself, and one URL it refuses
rejects the whole message: on 2026-11-22 a wohnglueck.de JPEG (curl got `200 image/jpeg`) returned
`RICH_MESSAGE_PHOTO_URL_INVALID`. `loylex send` uploads every Markdown media block whose target is
a local path, at most 10 per message; the optional title becomes the caption.

1. Download each file into a new, empty directory with a browser User-Agent, and check the bytes
   with `file`: JPEG or PNG for photos, MP4 for video (turn an HLS or DASH trailer into MP4 with
   `ffmpeg -c copy`).
2. Look at each file before sending. Drop logos, placeholders and near-duplicates, cover the
   whole subject (a game's latest content, not only its launch shots), and say when a photo is
   only a view, a staged render, or a broker's watermarked image.
3. Send one message and wait for exit code 0:

   ```bash
   loylex send -1001234567890 '# Valheim

   <tg-slideshow>
   ![](./valheim/ashlands.jpg)
   ![](./valheim/longship.jpg)
   </tg-slideshow>

   Co-op survival about dead Vikings...

   ![](./valheim/trailer.mp4 "1.0 trailer")' --reply-to 42
   ```

Use `upload` or `upload-album` only when the files themselves are what was asked for, for example
to save or forward them. Never copy a raw tool error into a message; fix the cause or leave it out.

## Formatting

Rich Markdown supports GitHub-flavored Markdown, tables, `$$LaTeX$$`, supported Rich HTML,
`<details>`, `<tg-collage>`, `<tg-slideshow>`, and media blocks. Keep a rich message within 32,768
UTF-8 characters and 500 blocks. A fenced `latex` block displays the source instead of rendering
it, so use one only when the user explicitly asks for raw LaTeX.

For dollar amounts in Rich Markdown prose, write `50 USD` or escape the currency sign as
`\$50` (preserve the backslash with shell single quotes). Two bare dollar signs can turn the
text between them into a formula.

Archive and memory results are private chat data: quote or forward them only when the user's
request authorizes it.
