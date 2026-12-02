import { createPrivateKey } from "node:crypto";
import type { GitHubAppConfig } from "./config.ts";

type InstallationToken = { token: string; expiresAt: number };

const tokenRefreshMarginMs = 5 * 60 * 1_000;
const forwardedRequestHeaders = [
  "accept",
  "content-type",
  "content-encoding",
  "git-protocol",
  "if-none-match",
  "x-github-api-version",
];
const droppedResponseHeaders = [
  "connection",
  "content-encoding",
  "content-length",
  "keep-alive",
  "transfer-encoding",
];

function base64url(bytes: ArrayBuffer | Uint8Array | string): string {
  return Buffer.from(typeof bytes === "string" ? bytes : new Uint8Array(bytes)).toString(
    "base64url",
  );
}

export class GitHubApp {
  readonly #signingKey: Promise<CryptoKey>;
  #token: InstallationToken | null = null;
  #pending: Promise<InstallationToken> | null = null;

  constructor(private readonly config: GitHubAppConfig) {
    const pkcs8 = createPrivateKey(config.privateKeyPem).export({ format: "der", type: "pkcs8" });
    this.#signingKey = crypto.subtle.importKey(
      "pkcs8",
      pkcs8,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  }

  async proxyApi(request: Request, path: string): Promise<Response> {
    return this.#proxy(
      request,
      `${this.config.apiUrl}/${path}`,
      `Bearer ${await this.#installationToken()}`,
    );
  }

  async proxyGit(request: Request, path: string): Promise<Response> {
    const credentials = Buffer.from(`x-access-token:${await this.#installationToken()}`).toString(
      "base64",
    );
    return this.#proxy(request, `${this.config.gitUrl}/${path}`, `Basic ${credentials}`);
  }

  async #proxy(request: Request, target: string, authorization: string): Promise<Response> {
    const headers = new Headers({ authorization, "user-agent": "loylex-bridge" });
    for (const name of forwardedRequestHeaders) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    const upstream = await fetch(`${target}${new URL(request.url).search}`, {
      method: request.method,
      headers,
      body: request.body,
      redirect: "manual",
      signal: request.signal,
    });
    const responseHeaders = new Headers(upstream.headers);
    for (const name of droppedResponseHeaders) responseHeaders.delete(name);
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  }

  async #installationToken(): Promise<string> {
    if (this.#token !== null && this.#token.expiresAt - tokenRefreshMarginMs > Date.now())
      return this.#token.token;
    this.#pending ??= this.#mintToken().finally(() => {
      this.#pending = null;
    });
    this.#token = await this.#pending;
    return this.#token.token;
  }

  async #mintToken(): Promise<InstallationToken> {
    const response = await fetch(
      `${this.config.apiUrl}/app/installations/${this.config.installationId}/access_tokens`,
      {
        method: "POST",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${await this.#jwt()}`,
          "user-agent": "loylex-bridge",
        },
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!response.ok)
      throw new Error(`GitHub installation token ${response.status}: ${await response.text()}`);
    const body = (await response.json()) as { token: string; expires_at: string };
    return { token: body.token, expiresAt: Date.parse(body.expires_at) };
  }

  async #jwt(): Promise<string> {
    const now = Math.floor(Date.now() / 1_000);
    const unsigned = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(
      JSON.stringify({ iat: now - 60, exp: now + 540, iss: this.config.appId }),
    )}`;
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      await this.#signingKey,
      new TextEncoder().encode(unsigned),
    );
    return `${unsigned}.${base64url(signature)}`;
  }
}
