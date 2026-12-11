import { downloadBlob, postfetch } from "@postfetch/core";

const [url, outDir = ".", clipArg] = process.argv.slice(2);
if (!url) throw new Error("usage: bun download.ts URL [OUT_DIR] [START[+DURATION]]");

const warp4 = `${import.meta.dir}/warp4.sh`;
const started = Bun.spawnSync([warp4, "start"], { stderr: "inherit" });
if (!started.success) throw new Error("the IPv4 WARP proxy is down");
const proxy = Bun.spawnSync([warp4, "url"]).stdout.toString().trim();
const viaWarp = ((input: string | URL | Request, init?: RequestInit) =>
  fetch(input, { ...init, proxy } as RequestInit)) as typeof fetch;

const clip = clipArg
  ? (([start, duration]) => ({ start, duration }))(clipArg.split("+").map(Number))
  : undefined;

const isRouteBlocked = (error: unknown) =>
  /sign in to confirm you[’']re not a bot|^Reddit (?:auth|post) failed:\s*403\b/im.test(
    error instanceof Error ? error.message : String(error),
  );

async function download(fetcher: typeof fetch) {
  const result = await postfetch(url, { fetch: fetcher, tryMaxBytes: 50_000_000, clip });
  return Promise.all(
    result.items.map(async (item) => {
      const blob =
        item.mime === "video/mp4"
          ? (await downloadBlob(item, { fetch: fetcher, remux: true })).blob
          : await downloadBlob(item, { fetch: fetcher });
      const path = `${outDir}/${item.filename}`;
      await Bun.write(path, blob);
      return path;
    }),
  );
}

const paths = await download(viaWarp).catch((error) => {
  if (!isRouteBlocked(error)) throw error;
  console.error("blocked through WARP, retrying directly");
  return download(fetch);
});
console.log(paths.join("\n"));
