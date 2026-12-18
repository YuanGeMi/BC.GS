"use server";

import { revalidatePath } from "next/cache";

import { routing } from "@/i18n/routing";
import {
  setTelegramProfilePhoto,
  type SetProfilePhotoFailure,
} from "@/lib/admin/telegram-bot-avatar";
import { requireAdmin, requireVerifiedAdmin } from "@/lib/auth/require-admin";
import {
  TELEGRAM_BOT_AVATAR_FOLDER,
  TELEGRAM_MEDIA_BUCKET,
  listMediaNames,
  mediaPublicPrefix,
  readMediaFile,
  removeMediaFiles,
} from "@/lib/media";
import { prisma } from "@/lib/prisma";
import { SITE_SETTING_KEYS } from "@/lib/site";
import {
  BOT_AVATAR_MAX_BYTES,
  botAvatarDimensionsOk,
  jpegDimensions,
  sniffImageType,
} from "@/lib/telegram-bot-avatar";

export type BotAvatarError =
  | "notConfigured"
  | "invalidType"
  | "tooLarge"
  | "invalidDimensions"
  | "uploadFailed"
  | SetProfilePhotoFailure;

export type BotAvatarSettings = {
  /** Public URL of the last picture applied from this page, or null. */
  url: string | null;
  tokenConfigured: boolean;
};

export type ApplyBotAvatarResult =
  | { ok: true; url: string }
  | { ok: false; error: BotAvatarError; retryAfter?: number };

const AVATAR_KEY = SITE_SETTING_KEYS.telegramBotAvatar;
const FILE_NAME_PATTERN = /^[a-z0-9]{8,40}\.jpg$/;

function botToken(): string | null {
  return process.env.TELEGRAM_BOT_TOKEN?.trim() || null;
}

function avatarPublicUrlPrefix() {
  return mediaPublicPrefix(TELEGRAM_MEDIA_BUCKET, TELEGRAM_BOT_AVATAR_FOLDER);
}

function fileNameFromPath(path: unknown): string | null {
  if (typeof path !== "string") return null;
  const prefix = `${TELEGRAM_BOT_AVATAR_FOLDER}/`;
  if (!path.startsWith(prefix)) return null;
  const name = path.slice(prefix.length);
  return FILE_NAME_PATTERN.test(name) ? name : null;
}

function storedAvatarUrl(value: string | undefined): string | null {
  const url = value?.trim() ?? "";
  const prefix = avatarPublicUrlPrefix();
  return url.startsWith(prefix) &&
    FILE_NAME_PATTERN.test(url.slice(prefix.length))
    ? url
    : null;
}

export async function getBotAvatarSettings(): Promise<BotAvatarSettings> {
  await requireAdmin();
  const row = await prisma.siteSetting.findUnique({
    where: { key: AVATAR_KEY },
  });
  return {
    url: storedAvatarUrl(row?.value),
    tokenConfigured: Boolean(botToken()),
  };
}

/**
 * Check the file on disk, send it to Telegram, and only on success save its
 * URL and delete older pictures. Any failure deletes the new file and leaves
 * the saved URL as it was.
 */
export async function applyBotAvatar(input: {
  path: unknown;
}): Promise<ApplyBotAvatarResult> {
  await requireVerifiedAdmin();
  const name = fileNameFromPath(input.path);
  if (!name) return { ok: false, error: "uploadFailed" };
  const path = `${TELEGRAM_BOT_AVATAR_FOLDER}/${name}`;
  const discard = async () => {
    try {
      await removeMediaFiles(TELEGRAM_MEDIA_BUCKET, [path]);
    } catch (error) {
      console.error("[applyBotAvatar] cleanup", error);
    }
  };

  const token = botToken();
  if (!token) {
    await discard();
    return { ok: false, error: "notConfigured" };
  }

  let bytes: Buffer;
  try {
    bytes = await readMediaFile(TELEGRAM_MEDIA_BUCKET, path);
  } catch (error) {
    console.error("[applyBotAvatar] read", error);
    return { ok: false, error: "uploadFailed" };
  }
  if (bytes.length < 1 || bytes.length > BOT_AVATAR_MAX_BYTES) {
    await discard();
    return { ok: false, error: "tooLarge" };
  }
  if (sniffImageType(bytes) !== "jpeg") {
    await discard();
    return { ok: false, error: "invalidType" };
  }
  const size = jpegDimensions(bytes);
  if (!size || !botAvatarDimensionsOk(size.width, size.height)) {
    await discard();
    return { ok: false, error: size ? "invalidDimensions" : "invalidType" };
  }

  const result = await setTelegramProfilePhoto({ token, jpeg: bytes });
  if (!result.ok) {
    console.warn(
      `[applyBotAvatar] Telegram refused the picture: ${result.reason}`,
    );
    await discard();
    return {
      ok: false,
      error: result.reason,
      ...(result.retryAfter ? { retryAfter: result.retryAfter } : {}),
    };
  }

  const url = `${avatarPublicUrlPrefix()}${name}`;
  await prisma.siteSetting.upsert({
    where: { key: AVATAR_KEY },
    create: { key: AVATAR_KEY, value: url },
    update: { value: url },
  });

  try {
    const files = await listMediaNames(
      TELEGRAM_MEDIA_BUCKET,
      TELEGRAM_BOT_AVATAR_FOLDER,
    );
    const stale = files
      .filter((file) => file !== name && FILE_NAME_PATTERN.test(file))
      .map((file) => `${TELEGRAM_BOT_AVATAR_FOLDER}/${file}`);
    if (stale.length) await removeMediaFiles(TELEGRAM_MEDIA_BUCKET, stale);
  } catch (error) {
    console.error("[applyBotAvatar] cleanup", error);
  }

  for (const locale of routing.locales) {
    revalidatePath(`/${locale}/admin/telegram`);
  }
  return { ok: true, url };
}
