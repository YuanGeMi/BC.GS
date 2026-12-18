import { randomBytes } from "node:crypto";

import { NextResponse } from "next/server";

import { applyBotAvatar } from "@/lib/admin/bot-avatar";
import { finalizeTelegramRankingsMediaUpload } from "@/lib/admin/telegram-rankings";
import { finalizeTelegramMediaUpload } from "@/lib/admin/telegram-welcome";
import { requireVerifiedAdmin } from "@/lib/auth/require-admin";
import { routing, type Locale } from "@/i18n/routing";
import {
  TELEGRAM_BOT_AVATAR_FOLDER,
  TELEGRAM_MEDIA_BUCKET,
  TELEGRAM_RANKINGS_MEDIA_FOLDER,
  TELEGRAM_WELCOME_MEDIA_FOLDER,
  assessTelegramUpload,
  writeMediaStream,
} from "@/lib/media";

function isLocale(value: unknown): value is Locale {
  return (
    typeof value === "string" &&
    (routing.locales as readonly string[]).includes(value)
  );
}

function json(body: unknown, status: number) {
  return NextResponse.json(body, { status });
}

/** Writes one admin media file, then runs the same checks as the old finalize step. */
export async function handleAdminMediaUpload(request: Request) {
  const form = await request.formData();
  const purpose = form.get("purpose");
  const file = form.get("file");
  if (!(file instanceof File)) {
    return json({ ok: false, error: "missingFile" }, 400);
  }
  if (purpose !== "welcome" && purpose !== "rankings" && purpose !== "avatar") {
    return json({ ok: false, error: "uploadFailed" }, 400);
  }

  const locale = form.get("locale");
  if ((purpose === "welcome" || purpose === "rankings") && !isLocale(locale)) {
    return json({ ok: false, error: "invalidLocale" }, 400);
  }

  const checked = assessTelegramUpload({
    purpose,
    mime: file.type,
    size: file.size,
  });
  if (!checked.ok) return json(checked, 400);

  const stamp = `${Date.now().toString(36)}${randomBytes(6).toString("hex")}`;
  const objectPath =
    purpose === "welcome"
      ? `${TELEGRAM_WELCOME_MEDIA_FOLDER}/${locale}-${stamp}.${checked.ext}`
      : purpose === "rankings"
        ? `${TELEGRAM_RANKINGS_MEDIA_FOLDER}/${locale}/${stamp}.${checked.ext}`
        : `${TELEGRAM_BOT_AVATAR_FOLDER}/${stamp}.jpg`;

  const written = await writeMediaStream(
    TELEGRAM_MEDIA_BUCKET,
    objectPath,
    file.stream(),
    checked.maxBytes,
  );
  if (!written.ok) return json(written, 400);

  const result =
    purpose === "welcome"
      ? await finalizeTelegramMediaUpload({ locale, path: objectPath })
      : purpose === "rankings"
        ? await finalizeTelegramRankingsMediaUpload({
            locale,
            path: objectPath,
          })
        : await applyBotAvatar({ path: objectPath });
  return json(result, result.ok ? 200 : 400);
}

export async function POST(request: Request) {
  await requireVerifiedAdmin();
  return handleAdminMediaUpload(request);
}
