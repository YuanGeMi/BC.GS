import { createWriteStream } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  TELEGRAM_WELCOME_MEDIA_MIME,
  isTelegramWelcomeMediaMime,
} from "@/lib/telegram-welcome";
import { BOT_AVATAR_MAX_BYTES } from "@/lib/telegram-bot-avatar";

export const CASINO_LOGOS_BUCKET = "casino-logos";
export const SITE_BRANDING_BUCKET = "site-branding";
export const TELEGRAM_MEDIA_BUCKET = "telegram-media";
export const TELEGRAM_WELCOME_MEDIA_FOLDER = "welcome";
export const TELEGRAM_RANKINGS_MEDIA_FOLDER = "rankings";
export const TELEGRAM_BOT_AVATAR_FOLDER = "avatar";

export const CASINO_LOGO_MAX_BYTES = 2 * 1024 * 1024;
export const SITE_ASSET_MAX_BYTES = 2 * 1024 * 1024;

const BUCKETS = new Set([
  CASINO_LOGOS_BUCKET,
  SITE_BRANDING_BUCKET,
  TELEGRAM_MEDIA_BUCKET,
]);

export const CASINO_LOGO_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/svg+xml",
] as const;

export type CasinoLogoMime = (typeof CASINO_LOGO_MIME_TYPES)[number];

export function isCasinoLogoMime(value: string): value is CasinoLogoMime {
  return (CASINO_LOGO_MIME_TYPES as readonly string[]).includes(value);
}

export function extensionForLogoMime(mime: CasinoLogoMime): string {
  switch (mime) {
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/svg+xml":
      return "svg";
  }
}

/** Folder segment for logo paths — casino id or a draft key. */
export function sanitizeLogoFolder(value: string): string | null {
  const trimmed = value.trim();
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(trimmed)) return null;
  return trimmed;
}

export const SITE_ASSET_KINDS = ["logo", "og", "favicon"] as const;
export type SiteAssetKind = (typeof SITE_ASSET_KINDS)[number];

export function isSiteAssetKind(value: string): value is SiteAssetKind {
  return (SITE_ASSET_KINDS as readonly string[]).includes(value);
}

export const FAVICON_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
] as const;

export function isFaviconMime(
  value: string,
): value is (typeof FAVICON_MIME_TYPES)[number] {
  return (FAVICON_MIME_TYPES as readonly string[]).includes(value);
}

export function mediaDir() {
  const dir = process.env.MEDIA_DIR?.trim();
  if (!dir) throw new Error("Missing MEDIA_DIR");
  return dir;
}

export function mediaPublicBase() {
  const base = process.env.MEDIA_PUBLIC_BASE?.trim().replace(/\/$/, "");
  if (!base) throw new Error("Missing MEDIA_PUBLIC_BASE");
  return base;
}

/** `{base}/{bucket}/{folder}/` used by the admin prefix checks. */
export function mediaPublicPrefix(bucket: string, folder = "") {
  const suffix = folder ? `${objectPath(bucket, folder)}/` : "";
  return `${mediaPublicBase()}/${bucket}/${suffix}`;
}

export function mediaPublicUrl(bucket: string, objectPath: string) {
  return `${mediaPublicBase()}/${bucket}/${objectPathSafe(bucket, objectPath)}`;
}

function objectPath(bucket: string, value: string) {
  if (!BUCKETS.has(bucket)) throw new Error("Invalid media bucket");
  const parts = value.split("/").filter(Boolean);
  if (
    parts.length === 0 ||
    parts.some((part) => part === "." || part === ".." || part.includes("\\"))
  ) {
    throw new Error("Invalid media path");
  }
  return parts.join("/");
}

function objectPathSafe(bucket: string, value: string) {
  return objectPath(bucket, value);
}

export function mediaDiskPath(bucket: string, objectPathValue: string) {
  return path.join(mediaDir(), bucket, objectPath(bucket, objectPathValue));
}

function bucketRoot(bucket: string) {
  if (!BUCKETS.has(bucket)) throw new Error("Invalid media bucket");
  return path.resolve(mediaDir(), bucket);
}

export async function writeMediaFile(
  bucket: string,
  objectPathValue: string,
  bytes: Uint8Array,
) {
  const dest = mediaDiskPath(bucket, objectPathValue);
  await mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  await writeFile(tmp, bytes);
  await rename(tmp, dest);
}

/** Stream onto disk and stop once the byte cap is passed. */
export async function writeMediaStream(
  bucket: string,
  objectPathValue: string,
  source: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{ ok: true; size: number } | { ok: false; error: "tooLarge" }> {
  const dest = mediaDiskPath(bucket, objectPathValue);
  await mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  let size = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > maxBytes) {
        callback(new Error("tooLarge"));
        return;
      }
      callback(null, chunk);
    },
  });
  try {
    await pipeline(
      Readable.fromWeb(
        source as unknown as import("node:stream/web").ReadableStream<Uint8Array>,
      ),
      limit,
      createWriteStream(tmp),
    );
    await rename(tmp, dest);
    return { ok: true, size };
  } catch (error) {
    await rm(tmp, { force: true });
    if (error instanceof Error && error.message === "tooLarge") {
      return { ok: false, error: "tooLarge" };
    }
    throw error;
  }
}

export async function readMediaFile(bucket: string, objectPathValue: string) {
  return readFile(mediaDiskPath(bucket, objectPathValue));
}

export async function mediaFileSize(bucket: string, objectPathValue: string) {
  const info = await stat(mediaDiskPath(bucket, objectPathValue));
  return info.size;
}

export async function listMediaNames(bucket: string, folder = "") {
  const dir = folder ? mediaDiskPath(bucket, folder) : bucketRoot(bucket);
  try {
    return await readdir(dir);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return [];
    }
    throw error;
  }
}

export async function removeMediaFiles(bucket: string, objectPaths: string[]) {
  await Promise.all(
    objectPaths.map((objectPathValue) =>
      rm(mediaDiskPath(bucket, objectPathValue), { force: true }),
    ),
  );
}

export function assessCasinoLogo(input: {
  mime: string;
  size: number;
  folder: string;
}):
  | { ok: true; path: string }
  | {
      ok: false;
      error: "missingFile" | "invalidFolder" | "invalidType" | "tooLarge";
    } {
  const folder = sanitizeLogoFolder(input.folder);
  if (!folder) return { ok: false, error: "invalidFolder" };
  if (input.size < 1) return { ok: false, error: "missingFile" };
  if (!isCasinoLogoMime(input.mime)) return { ok: false, error: "invalidType" };
  if (input.size > CASINO_LOGO_MAX_BYTES) {
    return { ok: false, error: "tooLarge" };
  }
  return {
    ok: true,
    path: `${folder}/logo.${extensionForLogoMime(input.mime)}`,
  };
}

export function assessSiteAsset(input: {
  mime: string;
  size: number;
  kind: string;
}):
  | { ok: true; path: string; kind: SiteAssetKind }
  | {
      ok: false;
      error: "missingFile" | "invalidKind" | "invalidType" | "tooLarge";
    } {
  if (!isSiteAssetKind(input.kind)) return { ok: false, error: "invalidKind" };
  if (input.size < 1) return { ok: false, error: "missingFile" };
  const mimeOk =
    input.kind === "favicon"
      ? isFaviconMime(input.mime)
      : isCasinoLogoMime(input.mime);
  if (!mimeOk) return { ok: false, error: "invalidType" };
  if (input.size > SITE_ASSET_MAX_BYTES) {
    return { ok: false, error: "tooLarge" };
  }
  const ext = extensionForLogoMime(input.mime as CasinoLogoMime);
  return { ok: true, path: `${input.kind}.${ext}`, kind: input.kind };
}

export function assessTelegramUpload(input: {
  purpose: "welcome" | "rankings" | "avatar";
  mime: string;
  size: number;
}):
  | { ok: true; maxBytes: number; ext: string }
  | { ok: false; error: "missingFile" | "invalidType" | "tooLarge" } {
  if (input.size < 1) return { ok: false, error: "missingFile" };
  if (input.purpose === "avatar") {
    if (input.mime !== "image/jpeg") return { ok: false, error: "invalidType" };
    if (input.size > BOT_AVATAR_MAX_BYTES) {
      return { ok: false, error: "tooLarge" };
    }
    return { ok: true, maxBytes: BOT_AVATAR_MAX_BYTES, ext: "jpg" };
  }
  if (!isTelegramWelcomeMediaMime(input.mime)) {
    return { ok: false, error: "invalidType" };
  }
  const spec = TELEGRAM_WELCOME_MEDIA_MIME[input.mime];
  if (input.size > spec.maxBytes) return { ok: false, error: "tooLarge" };
  return { ok: true, maxBytes: spec.maxBytes, ext: spec.ext };
}
