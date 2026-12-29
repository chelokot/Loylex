import type {
  ApprovalRequest,
  ApprovalSubmission,
  StatusCreate,
  StatusFinish,
  StatusUpdate,
} from "../shared/protocol.ts";

type Fields = Record<string, unknown>;

export async function fields(request: Request): Promise<Fields | null> {
  try {
    const value: unknown = await request.json();
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Fields)
      : null;
  } catch {
    return null;
  }
}

function isId(value: unknown): value is number {
  return Number.isSafeInteger(value);
}

function idOrNull(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return null;
  return isId(value) ? value : undefined;
}

function isPositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isText(value: unknown): value is string {
  return typeof value === "string";
}

function textOrNull(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return isText(value) ? value : undefined;
}

export function statusCreate(body: Fields): StatusCreate | null {
  const replyTo = idOrNull(body.replyTo);
  const messageThreadId = idOrNull(body.messageThreadId);
  const guestQueryId = textOrNull(body.guestQueryId);
  if (
    !isId(body.chatId) ||
    replyTo === undefined ||
    messageThreadId === undefined ||
    guestQueryId === undefined ||
    !isText(body.markdown) ||
    !isPositive(body.leaseSeconds) ||
    (body.origin !== null && !isText(body.origin))
  )
    return null;
  return {
    chatId: body.chatId,
    replyTo,
    messageThreadId,
    guestQueryId,
    markdown: body.markdown,
    leaseSeconds: body.leaseSeconds,
    origin: body.origin,
  };
}

export function statusUpdate(body: Fields): StatusUpdate | null {
  const markdown = body.markdown ?? null;
  const leaseSeconds = body.leaseSeconds ?? null;
  if (
    (markdown !== null && !isText(markdown)) ||
    (leaseSeconds !== null && !isPositive(leaseSeconds))
  )
    return null;
  return { markdown, leaseSeconds };
}

export function statusFinish(body: Fields): StatusFinish | null {
  if (body.keep === false) return { keep: false };
  return body.keep === true && isText(body.markdown)
    ? { keep: true, markdown: body.markdown }
    : null;
}

function approvalRequest(value: unknown): ApprovalRequest | null {
  if (typeof value !== "object" || value === null) return null;
  const request = value as Fields;
  switch (request.kind) {
    case "merge":
      if (!isId(request.pr)) return null;
      if (request.expectedHead === undefined) return { kind: "merge", pr: request.pr };
      return isText(request.expectedHead) && /^[a-f0-9]{40}$/.test(request.expectedHead)
        ? { kind: "merge", pr: request.pr, expectedHead: request.expectedHead }
        : null;
    case "command": {
      const cwd = request.cwd ?? null;
      return isText(request.command) &&
        (cwd === null || isText(cwd)) &&
        isPositive(request.timeoutSeconds)
        ? { kind: "command", command: request.command, cwd, timeoutSeconds: request.timeoutSeconds }
        : null;
    }
    case "machine": {
      const cwd = request.cwd ?? null;
      return isText(request.machine) &&
        isText(request.command) &&
        (cwd === null || isText(cwd)) &&
        isPositive(request.timeoutSeconds)
        ? {
            kind: "machine",
            machine: request.machine,
            command: request.command,
            cwd,
            timeoutSeconds: request.timeoutSeconds,
          }
        : null;
    }
    case "machine-session":
      return isText(request.machine) && isPositive(request.minutes)
        ? { kind: "machine-session", machine: request.machine, minutes: request.minutes }
        : null;
    case "machine-session-run": {
      const cwd = request.cwd ?? null;
      return isText(request.session) &&
        isText(request.command) &&
        (cwd === null || isText(cwd)) &&
        isPositive(request.timeoutSeconds)
        ? {
            kind: "machine-session-run",
            session: request.session,
            command: request.command,
            cwd,
            timeoutSeconds: request.timeoutSeconds,
          }
        : null;
    }
    case "github":
      return (request.method === "POST" ||
        request.method === "PUT" ||
        request.method === "PATCH" ||
        request.method === "DELETE") &&
        isText(request.path)
        ? { kind: "github", method: request.method, path: request.path, body: request.body ?? null }
        : null;
    case "pull-request":
      return isText(request.repository) &&
        isText(request.base) &&
        isText(request.title) &&
        isText(request.body) &&
        isText(request.patch)
        ? {
            kind: "pull-request",
            repository: request.repository,
            base: request.base,
            title: request.title,
            body: request.body,
            patch: request.patch,
          }
        : null;
    case "t3":
      return isText(request.machine) && isText(request.action)
        ? {
            kind: "t3",
            machine: request.machine,
            action: request.action,
            arguments: request.arguments ?? null,
          }
        : null;
    case "t3-status":
      return isText(request.machine) && isText(request.threadId)
        ? { kind: "t3-status", machine: request.machine, threadId: request.threadId }
        : null;
    case "t3-connection":
      return isText(request.machine) ? { kind: "t3-connection", machine: request.machine } : null;
    case "machine-status":
      return isText(request.machine) ? { kind: "machine-status", machine: request.machine } : null;
    case "machine-key":
      return { kind: "machine-key" };
    case "telegram":
      return isText(request.purpose) && isText(request.calls)
        ? { kind: "telegram", purpose: request.purpose, calls: request.calls }
        : null;
    case "telegram-login":
      return isId(request.apiId) && isText(request.apiHash) && isText(request.phone)
        ? {
            kind: "telegram-login",
            apiId: request.apiId,
            apiHash: request.apiHash,
            phone: request.phone,
          }
        : null;
    case "telegram-login-answer":
      return isText(request.answer)
        ? { kind: "telegram-login-answer", answer: request.answer }
        : null;
    default:
      return null;
  }
}

export function approvalSubmission(body: Fields): ApprovalSubmission | null {
  const messageThreadId = idOrNull(body.messageThreadId);
  const request = approvalRequest(body.request);
  if (
    !isId(body.chatId) ||
    !isId(body.replyTo) ||
    messageThreadId === undefined ||
    request === null
  )
    return null;
  return { chatId: body.chatId, replyTo: body.replyTo, messageThreadId, request };
}
