"use server";

import { revalidatePath } from "next/cache";

import { routing, type Locale } from "@/i18n/routing";
import { requireAdmin, requireVerifiedAdmin } from "@/lib/auth/require-admin";
import {
  TELEGRAM_MEDIA_BUCKET,
  TELEGRAM_WELCOME_MEDIA_FOLDER,
  listMediaNames,
  mediaFileSize,
  mediaPublicPrefix,
  removeMediaFiles,
} from "@/lib/media";
import { prisma } from "@/lib/prisma";
import { TELEGRAM_WELCOME_KEYS } from "@/lib/site";
import {
  TELEGRAM_WELCOME_MEDIA_MIME,
  isTelegramWelcomeEmpty,
  parseStoredTelegramWelcome,
  parseTelegramWelcomeInput,
  type TelegramWelcome,
  type TelegramWelcomeByLocale,
  type TelegramWelcomeInputError,
  type TelegramWelcomeMediaType,
} from "@/lib/telegram-welcome";

export type TelegramWelcomeSaveResult =
  | { ok: true; value: TelegramWelcome }
  | {
      ok: false;
      error: TelegramWelcomeInputError | "invalidLocale";
      buttonIndex?: number;
    };

export type TelegramMediaUploadError =
  "invalidLocale" | "invalidType" | "tooLarge" | "uploadFailed";

export type FinalizeTelegramMediaResult =
  | { ok: true; url: string; mediaType: TelegramWelcomeMediaType }
  | { ok: false; error: TelegramMediaUploadError };

function isLocale(value: unknown): value is Locale {
  return (
    typeof value === "string" &&
    (routing.locales as readonly string[]).includes(value)
  );
}

const MEDIA_EXTENSIONS = Object.values(TELEGRAM_WELCOME_MEDIA_MIME)
  .map((item) => item.ext)
  .join("|");

/** `<locale>-<random>.<ext>` — one locale per file so saves never touch other languages. */
function mediaFileNamePattern(locale?: Locale) {
  const prefix = locale ?? routing.locales.join("|");
  return new RegExp(`^(?:${prefix})-[a-z0-9]{8,40}\\.(?:${MEDIA_EXTENSIONS})$`);
}

function mediaPublicUrlPrefix() {
  return mediaPublicPrefix(
    TELEGRAM_MEDIA_BUCKET,
    TELEGRAM_WELCOME_MEDIA_FOLDER,
  );
}

function mediaFileNameFromUrl(url: string): string | null {
  const prefix = mediaPublicUrlPrefix();
  if (!url.startsWith(prefix)) return null;
  const name = url.slice(prefix.length);
  return mediaFileNamePattern().test(name) ? name : null;
}

function ownMediaUrlCheck(locale: Locale) {
  return (url: string) => {
    const name = mediaFileNameFromUrl(url);
    return Boolean(name && mediaFileNamePattern(locale).test(name));
  };
}

function revalidateTelegramPage() {
  for (const locale of routing.locales) {
    revalidatePath(`/${locale}/admin/telegram`);
  }
}

export async function getTelegramWelcomeSettings(): Promise<TelegramWelcomeByLocale> {
  await requireAdmin();
  const rows = await prisma.siteSetting.findMany({
    where: { key: { in: Object.values(TELEGRAM_WELCOME_KEYS) } },
  });
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  return {
    en: parseStoredTelegramWelcome(
      byKey.get(TELEGRAM_WELCOME_KEYS.en),
      ownMediaUrlCheck("en"),
    ),
    zh: parseStoredTelegramWelcome(
      byKey.get(TELEGRAM_WELCOME_KEYS.zh),
      ownMediaUrlCheck("zh"),
    ),
    th: parseStoredTelegramWelcome(
      byKey.get(TELEGRAM_WELCOME_KEYS.th),
      ownMediaUrlCheck("th"),
    ),
  };
}

/** Delete this locale's media files except the one still in use. */
async function removeUnusedMedia(locale: Locale, keepUrl: string | null) {
  const keep = keepUrl ? mediaFileNameFromUrl(keepUrl) : null;
  const pattern = mediaFileNamePattern(locale);
  let names: string[] = [];
  try {
    names = await listMediaNames(
      TELEGRAM_MEDIA_BUCKET,
      TELEGRAM_WELCOME_MEDIA_FOLDER,
    );
  } catch (error) {
    console.error("[telegramWelcome.cleanup]", error);
    return;
  }
  const stale = names
    .filter((name) => pattern.test(name) && name !== keep)
    .map((name) => `${TELEGRAM_WELCOME_MEDIA_FOLDER}/${name}`);
  if (!stale.length) return;
  try {
    await removeMediaFiles(TELEGRAM_MEDIA_BUCKET, stale);
  } catch (error) {
    console.error("[telegramWelcome.cleanup]", error);
  }
}

/** Saves one language only. Empty content stores "" (not set → the bot uses its built-in welcome). */
export async function updateTelegramWelcome(
  locale: unknown,
  input: unknown,
): Promise<TelegramWelcomeSaveResult> {
  await requireAdmin();
  if (!isLocale(locale)) return { ok: false, error: "invalidLocale" };

  const parsed = parseTelegramWelcomeInput(input, ownMediaUrlCheck(locale));
  if (!parsed.ok) return parsed;

  const key = TELEGRAM_WELCOME_KEYS[locale];
  const value = isTelegramWelcomeEmpty(parsed.value)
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

/** Confirm the file on disk matches the limits, then return its public URL. */
export async function finalizeTelegramMediaUpload(input: {
  locale: unknown;
  path: unknown;
}): Promise<FinalizeTelegramMediaResult> {
  await requireVerifiedAdmin();
  if (!isLocale(input.locale)) return { ok: false, error: "invalidLocale" };
  const folderPrefix = `${TELEGRAM_WELCOME_MEDIA_FOLDER}/`;
  const path = typeof input.path === "string" ? input.path : "";
  const name = path.startsWith(folderPrefix)
    ? path.slice(folderPrefix.length)
    : "";
  if (!mediaFileNamePattern(input.locale).test(name)) {
    return { ok: false, error: "uploadFailed" };
  }

  let size = 0;
  try {
    size = await mediaFileSize(TELEGRAM_MEDIA_BUCKET, path);
  } catch (error) {
    console.error("[finalizeTelegramMediaUpload]", error);
    return { ok: false, error: "uploadFailed" };
  }

  const ext = name.slice(name.lastIndexOf(".") + 1);
  const spec =
    Object.values(TELEGRAM_WELCOME_MEDIA_MIME).find(
      (item) => item.ext === ext,
    ) ?? null;
  const problem: TelegramMediaUploadError | null = !spec
    ? "invalidType"
    : size < 1 || size > spec.maxBytes
      ? "tooLarge"
      : null;
  if (problem || !spec) {
    await removeMediaFiles(TELEGRAM_MEDIA_BUCKET, [path]);
    return { ok: false, error: problem ?? "invalidType" };
  }

  return {
    ok: true,
    url: `${mediaPublicUrlPrefix()}${name}`,
    mediaType: spec.type,
  };
}
