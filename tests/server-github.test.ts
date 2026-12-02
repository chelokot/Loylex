import { afterEach, beforeEach, expect, test } from "bun:test";
import { createVerify } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridgeToken, githubKeys, TestBridge } from "./support/bridge.ts";

const installationToken = "ghs_installation";

let bridge: TestBridge;
let api: ReturnType<typeof Bun.serve>;
const hosts: Array<ReturnType<typeof Bun.serve>> = [];
const directories: string[] = [];
let mints: Array<{ iss: string; iat: number; exp: number }>;
let tokenLifetimeMs: number;

function verifiedJwt(authorization: string | null): { iss: string; iat: number; exp: number } {
  const [header = "", payload = "", signature = ""] = (authorization ?? "")
    .replace("Bearer ", "")
    .split(".");
  const verifier = createVerify("RSA-SHA256").update(`${header}.${payload}`);
  if (!verifier.verify(githubKeys.publicKey, Buffer.from(signature, "base64url")))
    throw new Error("bad JWT signature");
  expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
    alg: "RS256",
    typ: "JWT",
  });
  return JSON.parse(Buffer.from(payload, "base64url").toString());
}

function fakeGitHubApi(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/app/installations/77/access_tokens" && request.method === "POST") {
        mints.push(verifiedJwt(request.headers.get("authorization")));
        return Response.json(
          {
            token: installationToken,
            expires_at: new Date(Date.now() + tokenLifetimeMs).toISOString(),
          },
          { status: 201 },
        );
      }
      if (request.headers.get("authorization") !== `Bearer ${installationToken}`)
        return Response.json({ message: "Bad credentials" }, { status: 401 });
      const echoed = {
        method: request.method,
        path: url.pathname,
        query: url.search,
        accept: request.headers.get("accept"),
        body: request.body ? await request.json() : null,
      };
      return new Response(Bun.gzipSync(JSON.stringify(echoed)), {
        status: request.method === "POST" ? 201 : 200,
        headers: { "content-type": "application/json", "content-encoding": "gzip" },
      });
    },
  });
}

const gitEnvironment = {
  PATH: process.env.PATH ?? "",
  HOME: "/nonexistent",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Loylex",
  GIT_AUTHOR_EMAIL: "loylex@example.com",
  GIT_COMMITTER_NAME: "Loylex",
  GIT_COMMITTER_EMAIL: "loylex@example.com",
};

async function runGit(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(["git", ...args], { cwd, env: gitEnvironment, stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
  return stdout.trim();
}

function fakeGitHost(root: string): ReturnType<typeof Bun.serve> {
  const credentials = `Basic ${Buffer.from(`x-access-token:${installationToken}`).toString("base64")}`;
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== credentials)
        return new Response("denied", { status: 401 });
      const url = new URL(request.url);
      const body = new Uint8Array(await request.arrayBuffer());
      const backend = Bun.spawn(["git", "http-backend"], {
        env: {
          ...gitEnvironment,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          REMOTE_USER: "x-access-token",
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: request.method,
          CONTENT_TYPE: request.headers.get("content-type") ?? "",
          CONTENT_LENGTH: String(body.length),
          HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
          GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
        },
        stdin: body,
      });
      const output = Buffer.from(await new Response(backend.stdout).arrayBuffer());
      const split = output.indexOf("\r\n\r\n");
      const headers = new Headers();
      let status = 200;
      for (const line of output.subarray(0, split).toString().split("\r\n")) {
        const [name = "", value = ""] = line.split(/:\s*/, 2);
        if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else headers.set(name, value);
      }
      return new Response(output.subarray(split + 4), { status, headers });
    },
  });
}

beforeEach(() => {
  mints = [];
  tokenLifetimeMs = 60 * 60 * 1_000;
  api = fakeGitHubApi();
});

afterEach(async () => {
  await bridge.stop();
  api.stop(true);
  for (const server of hosts.splice(0)) server.stop(true);
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

test("the API proxy signs as the app, caches the installation token and decodes responses", async () => {
  bridge = await new TestBridge({ github: { apiUrl: api.url.origin } }).start();
  const listed = await bridge.fetch("/v1/github/repos/o/r/pulls?state=open", {
    headers: { accept: "application/vnd.github+json" },
  });
  expect(listed.status).toBe(200);
  expect(listed.headers.get("content-encoding")).toBeNull();
  expect(await listed.json()).toEqual({
    method: "GET",
    path: "/repos/o/r/pulls",
    query: "?state=open",
    accept: "application/vnd.github+json",
    body: null,
  });
  const created = await bridge.fetch("/v1/github/repos/o/r/issues", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "bug" }),
  });
  expect(created.status).toBe(201);
  expect(await created.json()).toMatchObject({ method: "POST", body: { title: "bug" } });

  expect(mints).toHaveLength(1);
  const [jwt] = mints;
  expect(jwt?.iss).toBe("4242");
  expect((jwt?.exp ?? 0) - (jwt?.iat ?? 0)).toBeLessThanOrEqual(600);
  expect(jwt?.iat).toBeLessThanOrEqual(Math.floor(Date.now() / 1_000));
});

test("an installation token close to expiry is minted again", async () => {
  tokenLifetimeMs = 60 * 1_000;
  bridge = await new TestBridge({ github: { apiUrl: api.url.origin } }).start();
  for (let call = 0; call < 2; call++)
    expect((await bridge.fetch("/v1/github/user")).status).toBe(200);
  expect(mints).toHaveLength(2);
});

test("git clones and pushes through the smart HTTP proxy", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "loylex-git-"));
  directories.push(workspace);
  const repositories = join(workspace, "github");
  mkdirSync(join(repositories, "o"), { recursive: true });
  await runGit(repositories, "init", "--bare", "-b", "main", "o/r.git");
  const seed = join(workspace, "seed");
  mkdirSync(seed);
  await runGit(seed, "init", "-b", "main");
  writeFileSync(join(seed, "README.md"), "hello\n");
  await runGit(seed, "add", "README.md");
  await runGit(seed, "commit", "-m", "Seed");
  await runGit(seed, "push", join(repositories, "o/r.git"), "main");
  const git = fakeGitHost(repositories);
  hosts.push(git);
  bridge = await new TestBridge({
    github: { apiUrl: api.url.origin, gitUrl: git.url.origin },
  }).start();

  const viaBridge = [
    "-c",
    `http.extraHeader=Authorization: Bearer ${bridgeToken}`,
    "-c",
    `url.${bridge.url}/v1/git/.insteadOf=https://github.com/`,
  ];
  await runGit(workspace, ...viaBridge, "clone", "https://github.com/o/r.git", "work");
  const work = join(workspace, "work");
  expect(await Bun.file(join(work, "README.md")).text()).toBe("hello\n");
  writeFileSync(join(work, "change.txt"), "pushed\n");
  await runGit(work, "add", "change.txt");
  await runGit(work, "commit", "-m", "Push through the bridge");
  await runGit(work, ...viaBridge, "push", "origin", "main");
  expect(await runGit(repositories, "--git-dir", "o/r.git", "log", "-1", "--format=%s")).toBe(
    "Push through the bridge",
  );
  expect(mints).toHaveLength(1);
});
