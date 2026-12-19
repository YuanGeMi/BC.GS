"use server";

import { revalidatePath } from "next/cache";

import { routing, type Locale } from "@/i18n/routing";
import { requireAdmin, requireVerifiedAdmin } from "@/lib/auth/require-admin";
import {
  TELEGRAM_MEDIA_BUCKET,
  TELEGRAM_RANKINGS_MEDIA_FOLDER,
  listMediaNames,
  mediaFileSize,
  mediaPublicPrefix,
  readMediaFile,
  removeMediaFiles,
} from "@/lib/media";
import { prisma } from "@/lib/prisma";
import { TELEGRAM_RANKINGS_KEYS } from "@/lib/site";
import {
  isTelegramRankingsEmpty,
  parseStoredTelegramRankings,
  parseTelegramRankingsInput,
  sniffTelegramMediaMime,
  type TelegramRankingsBanner,
  type TelegramRankingsByLocale,
  type TelegramRankingsInputError,
} from "@/lib/telegram-rankings";
import {
  TELEGRAM_WELCOME_MEDIA_MIME,
  type TelegramWelcomeMediaType,
} from "@/lib/telegram-welcome";

export type TelegramRankingsSaveResult =
  | { ok: true; value: TelegramRankingsBanner }
  | { ok: false; error: TelegramRankingsInputError | "invalidLocale" };

export type TelegramRankingsUploadError =
  "invalidLocale" | "invalidType" | "tooLarge" | "uploadFailed";

export type FinalizeTelegramRankingsMediaResult =
  | { ok: true; url: string; mediaType: TelegramWelcomeMediaType }
  | { ok: false; error: TelegramRankingsUploadError };

function isLocale(value: unknown): value is Locale {
  return (
    typeof value === "string" &&
    (routing.locales as readonly string[]).includes(value)
  );
}

const MEDIA_EXTENSIONS = Object.values(TELEGRAM_WELCOME_MEDIA_MIME)
  .map((item) => item.ext)
  .join("|");

/** `<random>.<ext>`; a new name on every upload. */
const MEDIA_FILE_NAME = new RegExp(
  `^[a-z0-9]{8,40}\\.(?:${MEDIA_EXTENSIONS})$`,
);

/** `rankings/<locale>`: each language has its own folder, so a save only ever cleans its own files. */
function localeFolder(locale: Locale) {
  return `${TELEGRAM_RANKINGS_MEDIA_FOLDER}/${locale}`;
}

function mediaPublicUrlPrefix(locale: Locale) {
  return mediaPublicPrefix(TELEGRAM_MEDIA_BUCKET, localeFolder(locale));
}

function mediaFileNameFromUrl(locale: Locale, url: string): string | null {
  const prefix = mediaPublicUrlPrefix(locale);
  if (!url.startsWith(prefix)) return null;
  const name = url.slice(prefix.length);
  return MEDIA_FILE_NAME.test(name) ? name : null;
}

function ownMediaUrlCheck(locale: Locale) {
  return (url: string) => mediaFileNameFromUrl(locale, url) !== null;
}

function revalidateTelegramPage() {
  for (const locale of routing.locales) {
    revalidatePath(`/${locale}/admin/telegram`);
  }
}

export async function getTelegramRankingsSettings(): Promise<TelegramRankingsByLocale> {
  await requireAdmin();
  const rows = await prisma.siteSetting.findMany({
    where: { key: { in: Object.values(TELEGRAM_RANKINGS_KEYS) } },
  });
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  return {
    en: parseStoredTelegramRankings(
      byKey.get(TELEGRAM_RANKINGS_KEYS.en),
      ownMediaUrlCheck("en"),
    ),
    zh: parseStoredTelegramRankings(
      byKey.get(TELEGRAM_RANKINGS_KEYS.zh),
      ownMediaUrlCheck("zh"),
    ),
    th: parseStoredTelegramRankings(
      byKey.get(TELEGRAM_RANKINGS_KEYS.th),
      ownMediaUrlCheck("th"),
    ),
  };
}

/** Delete every file in this locale's folder except the one still in use (replaced, removed or abandoned uploads). */
async function removeUnusedMedia(locale: Locale, keepUrl: string | null) {
  const keep = keepUrl ? mediaFileNameFromUrl(locale, keepUrl) : null;
  const folder = localeFolder(locale);
  let names: string[] = [];
  try {
    names = await listMediaNames(TELEGRAM_MEDIA_BUCKET, folder);
  } catch (error) {
    console.error("[telegramRankings.cleanup]", error);
    return;
  }
  const stale = names
    .filter((name) => MEDIA_FILE_NAME.test(name) && name !== keep)
    .map((name) => `${folder}/${name}`);
  if (!stale.length) return;
  try {
    await removeMediaFiles(TELEGRAM_MEDIA_BUCKET, stale);
  } catch (error) {
    console.error("[telegramRankings.cleanup]", error);
  }
}

/** Saves one language only. Empty content stores "" (not set → English banner, then the text ranking). */
export async function updateTelegramRankings(
  locale: unknown,
  input: unknown,
): Promise<TelegramRankingsSaveResult> {
  await requireAdmin();
  if (!isLocale(locale)) return { ok: false, error: "invalidLocale" };

  const parsed = parseTelegramRankingsInput(input, ownMediaUrlCheck(locale));
  if (!parsed.ok) return parsed;

  const key = TELEGRAM_RANKINGS_KEYS[locale];
  const value = isTelegramRankingsEmpty(parsed.value)
    ? ""
    : JSON.stringify(parsed.value);
  await prisma.siteSetting.upsert({
    where: { key },
    create: { key, value },
    update: { value },
  });

  await removeUnusedMedia(locale, parsed.value.mediaUrl);
  revalidateTelegramPage();
  return { ok: true, value: parsed.value };
}

/** First bytes of the file on disk. */
async function readFileHead(objectPath: string): Promise<Uint8Array | null> {
  try {
    const bytes = await readMediaFile(TELEGRAM_MEDIA_BUCKET, objectPath);
    return bytes.subarray(0, 32);
  } catch {
    return null;
  }
}

/**
 * Confirm the file on disk matches the limits and that its first bytes are the
 * declared type, then return its public URL.
 */
export async function finalizeTelegramRankingsMediaUpload(input: {
  locale: unknown;
  path: unknown;
}): Promise<FinalizeTelegramRankingsMediaResult> {
  await requireVerifiedAdmin();
  if (!isLocale(input.locale)) return { ok: false, error: "invalidLocale" };
  const folder = localeFolder(input.locale);
  const path = typeof input.path === "string" ? input.path : "";
  const name = path.startsWith(`${folder}/`)
    ? path.slice(folder.length + 1)
    : "";
  if (!MEDIA_FILE_NAME.test(name)) {
    return { ok: false, error: "uploadFailed" };
  }

  let size = 0;
  try {
    size = await mediaFileSize(TELEGRAM_MEDIA_BUCKET, path);
  } catch (error) {
    console.error("[finalizeTelegramRankingsMediaUpload]", error);
    return { ok: false, error: "uploadFailed" };
  }

  const ext = name.slice(name.lastIndexOf(".") + 1);
  const entry = Object.entries(TELEGRAM_WELCOME_MEDIA_MIME).find(
    ([, item]) => item.ext === ext,
  );
  const spec = entry?.[1] ?? null;
  const mime = entry?.[0] ?? "";
  let problem: TelegramRankingsUploadError | null = !spec
    ? "invalidType"
    : size < 1 || size > spec.maxBytes
      ? "tooLarge"
      : null;

  if (!problem) {
    const head = await readFileHead(path);
    if (!head) {
      console.warn(
        "[finalizeTelegramRankingsMediaUpload]",
        "content check skipped: file not readable",
      );
    } else if (sniffTelegramMediaMime(head) !== mime) {
      problem = "invalidType";
    }
  }
  if (problem || !spec) {
    await removeMediaFiles(TELEGRAM_MEDIA_BUCKET, [path]);
    return { ok: false, error: problem ?? "invalidType" };
  }

  return {
    ok: true,
    url: `${mediaPublicUrlPrefix(input.locale)}${name}`,
    mediaType: spec.type,
  };
}
