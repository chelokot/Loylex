import { rename, rm } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { JsonObject } from "../shared/types.ts";
import { prepareAnimationFile } from "./animation.ts";
import {
  chatIdArgument,
  deliveryFlags,
  deliveryParams,
  printJson,
  routerFetch,
  splitTrailingFlags,
  telegramCall,
  type UploadFile,
} from "./cli-router.ts";
import { retryTransient } from "./retry.ts";

const captionLimit = 1_024;
const deliveryUsage = "[--reply-to MESSAGE_ID] [--thread THREAD_ID]";
const photoBytesLimit = 10_000_000;
const photoExtensions = new Set(["jpeg", "jpg", "png"]);
const videoExtensions = new Set([
  "3gp",
  "avi",
  "m4v",
  "mkv",
  "mov",
  "mp4",
  "mpeg",
  "mpg",
  "ogv",
  "webm",
]);

type SingleUpload = { method: string; field: string };
type MediaKind = "photo" | "animation" | "video" | "document";

const uploads: Record<MediaKind, SingleUpload> = {
  photo: { method: "sendPhoto", field: "photo" },
  animation: { method: "sendAnimation", field: "animation" },
  video: { method: "sendVideo", field: "video" },
  document: { method: "sendDocument", field: "document" },
};
const voice: SingleUpload = { method: "sendVoice", field: "voice" };
const richMediaLinks: Record<MediaKind, string> = {
  photo: "photo",
  animation: "video",
  video: "video",
  document: "document",
};
const localMediaTarget = /(!\[[^\]]*\]\()(?![a-z][a-z\d+.-]*:|<)([^\s)]+)/gi;

export type EmbeddedMedia = { markdown: string; media: JsonObject[]; files: UploadFile[] };

function mediaKind(path: string): MediaKind {
  const extension = extname(path).slice(1).toLowerCase();
  const file = Bun.file(path);
  if (extension === "gif") return "animation";
  if (photoExtensions.has(extension)) return file.size <= photoBytesLimit ? "photo" : "document";
  if (videoExtensions.has(extension) || file.type.toLowerCase().startsWith("video/"))
    return "video";
  return "document";
}

const singleUploads = new Map<string, (path: string) => SingleUpload>([
  ["upload", (path) => uploads[mediaKind(path)]],
  ["upload-animation", () => uploads.animation],
  ["upload-voice", () => voice],
]);

function mediaGroupType(path: string): "photo" | "video" {
  return ["animation", "video"].includes(mediaKind(path)) ? "video" : "photo";
}

export function embedLocalMedia(markdown: string): EmbeddedMedia {
  const media: JsonObject[] = [];
  const files: UploadFile[] = [];
  const rewritten = markdown.replace(localMediaTarget, (_, opening: string, path: string) => {
    const id = `media${files.length}`;
    const kind = mediaKind(path);
    files.push({ field: id, path, filename: basename(path) });
    media.push({ id, media: { type: kind, media: `attach://${id}` } });
    return `${opening}tg://${richMediaLinks[kind]}?id=${id}`;
  });
  return { markdown: rewritten, media, files };
}

function captionParams(caption: string | undefined): JsonObject {
  return caption ? { caption: caption.slice(0, captionLimit) } : {};
}

async function downloadMedia(fileId: string, output: string): Promise<void> {
  const temporary = `${output}.loylex-part`;
  try {
    await retryTransient(async () => {
      await rm(temporary, { force: true });
      const response = await routerFetch(`/v1/media?file_id=${encodeURIComponent(fileId)}`);
      await Bun.write(temporary, response);
      await rename(temporary, output);
    });
  } finally {
    await rm(temporary, { force: true });
  }
}

async function uploadSingle(
  command: string,
  target: (path: string) => SingleUpload,
  arguments_: string[],
): Promise<unknown> {
  const usage = `Usage: loylex ${command} CHAT_ID FILE [CAPTION] ${deliveryUsage}`;
  const { positional, values } = splitTrailingFlags(arguments_, deliveryFlags);
  const [rawChatId, path, ...caption] = positional;
  if (path === undefined) throw new Error(usage);
  const params = {
    chat_id: chatIdArgument(rawChatId, usage),
    ...captionParams(caption.join(" ")),
    ...deliveryParams(values, usage),
  };
  const upload = target(path);
  const prepared = await prepareAnimationFile(path);
  try {
    return await telegramCall(upload.method, params, [
      { field: upload.field, path: prepared.path, filename: prepared.filename },
    ]);
  } finally {
    await prepared.cleanup();
  }
}

function uploadAlbum(arguments_: string[]): Promise<unknown> {
  const usage = `Usage: loylex upload-album CHAT_ID FILE... [--caption CAPTION] ${deliveryUsage}`;
  const { positional, values } = splitTrailingFlags(arguments_, ["--caption", ...deliveryFlags]);
  const [rawChatId, ...paths] = positional;
  if (paths.length < 2 || paths.length > 10) throw new Error(usage);
  const caption = captionParams(values.get("--caption"));
  return telegramCall(
    "sendMediaGroup",
    {
      chat_id: chatIdArgument(rawChatId, usage),
      media: paths.map((path, index) => ({
        type: mediaGroupType(path),
        media: `attach://file${index}`,
        ...(index === 0 ? caption : {}),
      })),
      ...deliveryParams(values, usage),
    },
    paths.map((path, index) => ({ field: `file${index}`, path, filename: basename(path) })),
  );
}

export async function runMediaCommand(command: string, arguments_: string[]): Promise<boolean> {
  if (command === "media") {
    const [fileId, output] = arguments_;
    if (!fileId || !output || arguments_.length !== 2) {
      throw new Error("Usage: loylex media FILE_ID OUTPUT_PATH");
    }
    await downloadMedia(fileId, output);
    console.log(output);
    return true;
  }
  if (command === "upload-album") {
    printJson(await uploadAlbum(arguments_));
    return true;
  }
  const target = singleUploads.get(command);
  if (target === undefined) return false;
  printJson(await uploadSingle(command, target, arguments_));
  return true;
}
