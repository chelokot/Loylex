import { createHash } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import type { ApprovalRequest, ApprovalStatus, T3ThreadStatus } from "../shared/protocol.ts";
import { retryTransient } from "./retry.ts";

export const t3Usage = `Usage: loylex t3 COMMAND MACHINE ...
  device-connect MACHINE EXACT_T3_COMPUTER_NAME
  connect MACHINE HTTPS_MCP_URL
  pair MACHINE TAILNET_COMPUTER
  pair artem APPROVED_KITKAT_MCP_URL (time-limited)
  confirm-pair MACHINE REDIRECT_URL
  connection MACHINE
  capabilities MACHINE
  projects MACHINE [CURSOR]
  use MACHINE PROJECT_ID EXACT_PROJECT_FOLDER
  run MACHINE PROJECT_ID MESSAGE [MODEL_JSON]
  model MACHINE PROJECT_ID THREAD_ID [MODEL_JSON]
  MODEL_JSON: {"instanceId":"…","model":"…","options":{"optionId":"value"}}
  Use exact IDs and values from capabilities. Omit MODEL_JSON on model to inspect.
  send MACHINE PROJECT_ID THREAD_ID MESSAGE
  run/send on artem wait for the run and include its audited read in the JSON result.
  sessions MACHINE PROJECT_ID [CURSOR]
  status MACHINE THREAD_ID
  read MACHINE THREAD_ID [AFTER_POSITION]
  continue MACHINE THREAD_ID ITEM_ID TEXT_OFFSET
  export MACHINE PROJECT_ID RELATIVE_FILE_PATH
  stop MACHINE THREAD_ID
  disconnect MACHINE
  result APPROVAL_ID
  save-export APPROVAL_ID OUTPUT_FILE EXPECTED_RELATIVE_PATH
  Add --purpose TEXT to any T3 action to describe it in the session audit log.
Live operator requests on enrolled operator machines run after dual notices.
Only Artem and the operator can use artem. Enrolled actions run after dual notices.
Artem approves enrollment for artem. Other machines retain operator approval.
Connection/status checks need no button.
Connect: approve → open T3 Connect login link → confirm device code → done.
Pair: approve → owner approves on the computer's T3 page → confirm-pair with the 127.0.0.1 address.
No domain, callback setup, SSH or local command is needed.
T3 access lasts up to 30 days. Reconnect after expiry/revocation.
Export starts a task for one non-secret project file up to 32 KiB. Request read
separately (including each continuation), then save-export and upload the file.`;

function integer(value: string | undefined, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback;
  if (!value || !/^\d+$/.test(value)) throw new Error(t3Usage);
  const result = Number(value);
  if (!Number.isSafeInteger(result)) throw new Error(t3Usage);
  return result;
}

function extractPurpose(args: string[]): { positional: string[]; purpose?: string } {
  const positional: string[] = [];
  let purpose: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--purpose") {
      const value = args[i + 1];
      if (purpose !== undefined || !value || !value.trim()) throw new Error(t3Usage);
      purpose = value;
      i += 1;
    } else {
      positional.push(args[i] as string);
    }
  }
  return purpose === undefined ? { positional } : { positional, purpose };
}

export function t3Request(args: string[]): ApprovalRequest & { purpose?: string } {
  const { positional, purpose } = extractPurpose(args);
  const [command, machine, ...rest] = positional;
  if (!machine || !/^[a-zA-Z0-9_-]{1,80}$/.test(machine)) throw new Error(t3Usage);
  const arity: Record<string, [number, number]> = {
    connect: [1, 1],
    "device-connect": [1, 1],
    pair: [1, 1],
    "confirm-pair": [1, 1],
    connection: [0, 0],
    capabilities: [0, 0],
    projects: [0, 1],
    use: [2, 2],
    run: [2, 3],
    model: [2, 3],
    send: [3, 3],
    sessions: [1, 2],
    status: [1, 1],
    read: [1, 2],
    continue: [3, 3],
    export: [2, 2],
    stop: [1, 1],
    disconnect: [0, 0],
  };
  const range = command ? arity[command] : undefined;
  if (command === undefined || !range || rest.length < range[0] || rest.length > range[1])
    throw new Error(t3Usage);
  const [first, second, third] = rest;
  if (command === "status" && first !== undefined)
    return { kind: "t3-status", machine, threadId: first };
  if (command === "connection") return { kind: "t3-connection", machine };
  let action = command;
  let arguments_: object;
  switch (command) {
    case "device-connect":
      action = "connect";
      arguments_ = { environmentName: first };
      break;
    case "connect":
      arguments_ = { endpoint: first };
      break;
    case "pair":
      arguments_ = { peer: first };
      break;
    case "confirm-pair":
      arguments_ = { redirect: first };
      break;
    case "projects":
      arguments_ = { cursor: integer(first, 0), limit: 20 };
      break;
    case "use":
      action = "register";
      arguments_ = { projectId: first, workspaceRoot: second };
      break;
    case "run":
    case "model":
      action = command === "run" ? "launch" : "model";
      arguments_ = {
        projectId: first,
        ...(command === "run"
          ? { title: "Задача из Telegram", message: second }
          : { threadId: second }),
        ...(third === undefined ? {} : { modelSelection: JSON.parse(third) as unknown }),
      };
      break;
    case "send":
      arguments_ = { projectId: first, threadId: second, message: third };
      break;
    case "sessions":
      action = "list";
      arguments_ = { projectId: first, cursor: integer(second, 0), limit: 20 };
      break;
    case "read":
      arguments_ = { threadId: first, afterPosition: integer(second, 0), maxCharsPerItem: 50000 };
      break;
    case "continue":
      action = "read";
      arguments_ = {
        threadId: first,
        itemId: second,
        textOffset: integer(third),
        maxCharsPerItem: 50000,
      };
      break;
    case "export":
      arguments_ = { projectId: first, path: second };
      break;
    case "stop":
      action = "interrupt";
      arguments_ = { threadId: first };
      break;
    case "capabilities":
      arguments_ = {};
      break;
    case "disconnect":
      arguments_ = {};
      break;
    default:
      throw new Error(t3Usage);
  }
  return {
    kind: "t3",
    machine,
    action,
    arguments: arguments_,
    ...(purpose === undefined ? {} : { purpose }),
  };
}

export function exportBytes(approval: ApprovalStatus, expectedPath: string): Uint8Array {
  if (approval.state !== "done" || approval.result === null)
    throw new Error("Approve and finish a T3 read before saving its export");
  const read = JSON.parse(approval.result.output) as {
    items?: { text?: string; textTruncated?: boolean }[];
  };
  const candidates = new Map<string, Buffer>();
  for (const item of read.items ?? []) {
    if (typeof item.text !== "string" || item.textTruncated || item.text.length > 50000) continue;
    let value: {
      loylexExport?: number;
      path?: string;
      size?: number;
      sha256?: string;
      base64?: string;
    };
    try {
      value = JSON.parse(item.text);
    } catch {
      continue;
    }
    if (
      !value ||
      value.loylexExport !== 1 ||
      value.path !== expectedPath ||
      !Number.isSafeInteger(value.size) ||
      (value.size ?? -1) < 0 ||
      (value.size ?? 0) > 32768 ||
      typeof value.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.sha256) ||
      typeof value.base64 !== "string" ||
      value.base64.length > 43692 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.base64)
    )
      continue;
    const bytes = Buffer.from(value.base64, "base64");
    if (
      bytes.length !== value.size ||
      bytes.toString("base64") !== value.base64 ||
      createHash("sha256").update(bytes).digest("hex") !== value.sha256
    )
      continue;
    candidates.set(value.sha256, bytes);
  }
  if (candidates.size !== 1)
    throw new Error("No unambiguous complete export; approve the correct read/continuation");
  return [...candidates.values()][0] as Buffer;
}

export async function saveExport(path: string, data: Uint8Array): Promise<void> {
  // A remote filename never selects a local path. Exclusive create also refuses symlinks.
  const file = await open(path, "wx", 0o600);
  let complete = false;
  try {
    await file.writeFile(data);
    await file.sync();
    complete = true;
  } finally {
    await file.close();
    if (!complete) await unlink(path);
  }
}

export type T3BridgeRequest = <T = unknown>(
  path: string,
  init?: RequestInit,
  retry?: boolean,
) => Promise<T>;

export async function runT3(arguments_: string[], requestJson: T3BridgeRequest): Promise<void> {
  const [action, identifier, output, expectedPath] = arguments_;
  if (action === "help" || !action) {
    console.log(t3Usage);
    return;
  }
  if (action === "result" || action === "save-export") {
    if (!identifier || !/^[a-f0-9]{32}$/.test(identifier)) throw new Error(t3Usage);
    const result = await requestJson<ApprovalStatus>(`/v1/approvals/${identifier}`);
    if (action === "save-export") {
      if (!output || !expectedPath || arguments_.length !== 4) throw new Error(t3Usage);
      const data = exportBytes(result, expectedPath);
      await saveExport(output, data);
      console.log(JSON.stringify({ path: output, bytes: data.byteLength }));
    } else {
      console.log(JSON.stringify(result, null, 2));
    }
    return;
  }
  const operation = t3Request(arguments_);
  const submitted = await submit(requestJson, operation);
  if (
    operation.kind === "t3" &&
    operation.machine === "artem" &&
    (operation.action === "launch" || operation.action === "send")
  ) {
    console.log(JSON.stringify(await followRun(submitted, requestJson), null, 2));
    return;
  }
  console.log(JSON.stringify(submitted, null, 2));
}

function submit<T = ApprovalStatus>(request: T3BridgeRequest, operation: ApprovalRequest) {
  return request<T>("/v1/approvals", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(operation),
  });
}

export async function followRun(
  initial: ApprovalStatus,
  request: T3BridgeRequest,
  sleep: (ms: number) => Promise<void> = Bun.sleep,
) {
  const wait = async (value: ApprovalStatus) => {
    for (let i = 0; i < 60 && (value.state === "executing" || value.state === "approved"); i++) {
      await sleep(1000);
      value = await request<ApprovalStatus>(`/v1/approvals/${value.id}`, undefined, true);
    }
    return value;
  };
  const launch = await wait(initial);
  if (launch.state !== "done" || !launch.result) return launch;
  const receipt: Partial<T3ThreadStatus> = JSON.parse(launch.result.output);
  const { threadId, runId } = receipt;
  if (!threadId || !runId) return { ...launch, followError: "Missing T3 run identity" };
  const status = () =>
    retryTransient(() => submit<T3ThreadStatus>(request, t3Request(["status", "artem", threadId])));
  let seen = false;
  for (let poll = 0; poll < 360; poll++) {
    if (poll) await sleep(5000);
    const current = await status();
    if (current.runId !== runId) {
      if (!seen && receipt.status === "queued" && current.status !== "idle") continue;
      return { ...launch, followError: "T3 run changed" };
    }
    seen = true;
    if (["queued", "preparing", "starting", "running"].includes(current.status)) continue;
    if (current.status !== "completed") return { ...launch, current };
    const read = await wait(
      await retryTransient(() =>
        submit(
          request,
          t3Request(["read", "artem", threadId, "--purpose", "Получить итог задачи T3"]),
        ),
      ),
    );
    if (read.state !== "done" || !read.result) return { ...launch, current, read };
    const page: {
      items: {
        runId: string;
        text: string;
        type: string;
        status: string;
        textTruncated: boolean;
        itemId: string;
      }[];
      hasMore: boolean;
      nextPosition: number;
    } = JSON.parse(read.result.output);
    const items = page.items.filter(
      (item) => item.runId === runId && item.type === "assistant_message",
    );
    return {
      ...launch,
      current,
      readId: read.id,
      items,
      hasMore: page.hasMore,
      nextPosition: page.nextPosition,
    };
  }
  return { ...launch, followError: "T3 still running or queued after 360 checks" };
}
