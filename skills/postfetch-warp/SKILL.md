---
name: postfetch-warp
description: Download public media (YouTube incl. time clips, TikTok, X, Reddit, Instagram, SoundCloud…) with @postfetch/core through Cloudflare WARP, the way Ultimate Media Manager does; use when yt-dlp or direct fetch is blocked.
---

# PostFetch through WARP

```sh
cd skills/postfetch-warp/scripts && bun install --frozen-lockfile   # once
bun skills/postfetch-warp/scripts/download.ts URL OUT_DIR [START[+DURATION]]
```

It prints the saved paths. `START+DURATION` (seconds) downloads only that YouTube window,
keyframe-aligned, so expect a few extra seconds. Videos come out as remuxed MP4 with audio.

## How it works (mirrors ExposedCat/ultimate-media-manager)

UMM runs a `wgcf` + `wireproxy` sidecar (`warp/`), points `WARP_PROXY` at its HTTP port, and
in `src/services/postfetch.ts`:

- passes one proxied `fetch` (Bun `fetch(input, { ...init, proxy })`) to both `postfetch()`
  and `downloadBlob()`: stream URLs are IP-bound, so resolution and download must share a route;
- passes the whole `MediaItem`, never `item.url`: YouTube and Reddit carry separate audio;
- uses `tryMaxBytes: 50_000_000` and `clip: { start, duration }` for timestamp links;
- on a YouTube "Sign in to confirm you're not a bot" or a Reddit `403`, resolves and downloads
  once more directly, then gives up.

`download.ts` does the same. `warp4.sh` is its proxy: pinned, checksummed `wgcf` and
`wireproxy` in `~/.local/opt/wgcf`, profile in `~/.local/state/loylex/warp4`, IPv4-only HTTP
proxy on `127.0.0.1:40081` (`warp4.sh trace` must show `warp=on`). The container's supervised
`loylex-warp` proxy (`:40000`) prefers IPv6, and YouTube rejected every IPv6 WARP attempt on
2026-12-11, while the IPv4 exit passed about one try in three. The DNS name
`engage.cloudflareclient.com` resolves to IPv6 here, so the profile uses `162.159.192.1:2408`.

## Limits

- YouTube bot checks are intermittent on every route this container has; after one failed
  WARP + direct pass, report it instead of looping. A new `wgcf` account kept the same exit IP
  and the registration API answers `429` after two quick registrations.
- TikTok answers `itemStruct not found` from this container (IP block page).
- Upgrade `@postfetch/core` by changing the pin in `scripts/package.json` and the lockfile;
  UMM tracks the latest release.
