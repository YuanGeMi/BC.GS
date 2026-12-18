import "./local-db";

import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import {
  CASINO_LOGOS_BUCKET,
  SITE_BRANDING_BUCKET,
  TELEGRAM_MEDIA_BUCKET,
  assessCasinoLogo,
  assessSiteAsset,
  assessTelegramUpload,
  mediaPublicPrefix,
  writeMediaFile,
  listMediaNames,
  removeMediaFiles,
} from "@/lib/media";

const BASE = "https://www.bc.gs/media";

test("upload validation rejects the wrong type, an oversized file, and a bad folder", () => {
  assert.deepEqual(
    assessCasinoLogo({ mime: "image/gif", size: 10, folder: "casino-1" }),
    { ok: false, error: "invalidType" },
  );
  assert.deepEqual(
    assessCasinoLogo({
      mime: "image/png",
      size: 3 * 1024 * 1024,
      folder: "casino-1",
    }),
    { ok: false, error: "tooLarge" },
  );
  assert.deepEqual(
    assessCasinoLogo({ mime: "image/png", size: 10, folder: "../etc" }),
    { ok: false, error: "invalidFolder" },
  );
  assert.deepEqual(
    assessSiteAsset({ mime: "image/svg+xml", size: 10, kind: "favicon" }),
    { ok: false, error: "invalidType" },
  );
  assert.deepEqual(
    assessTelegramUpload({
      purpose: "welcome",
      mime: "video/mp4",
      size: 21 * 1024 * 1024,
    }),
    { ok: false, error: "tooLarge" },
  );
  assert.deepEqual(
    assessTelegramUpload({ purpose: "avatar", mime: "image/png", size: 100 }),
    { ok: false, error: "invalidType" },
  );
  const logo = assessCasinoLogo({
    mime: "image/png",
    size: 12,
    folder: "casino-1",
  });
  assert.equal(logo.ok && logo.path, "casino-1/logo.png");
});

test("branding upload replaces the previous extension", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bcgs-media-"));
  process.env.MEDIA_DIR = dir;
  process.env.MEDIA_PUBLIC_BASE = BASE;
  await writeMediaFile(SITE_BRANDING_BUCKET, "logo.svg", new Uint8Array([1]));
  await removeMediaFiles(
    SITE_BRANDING_BUCKET,
    (await listMediaNames(SITE_BRANDING_BUCKET)).filter((name) =>
      name.startsWith("logo."),
    ),
  );
  await writeMediaFile(
    SITE_BRANDING_BUCKET,
    "logo.png",
    new Uint8Array([2, 3]),
  );
  const names = await listMediaNames(SITE_BRANDING_BUCKET);
  assert.deepEqual(names, ["logo.png"]);
});

test("stored media prefixes use MEDIA_PUBLIC_BASE", () => {
  process.env.MEDIA_PUBLIC_BASE = BASE;
  assert.equal(
    mediaPublicPrefix(TELEGRAM_MEDIA_BUCKET, "welcome"),
    `${BASE}/telegram-media/welcome/`,
  );
  assert.equal(
    mediaPublicPrefix(TELEGRAM_MEDIA_BUCKET, "rankings/en"),
    `${BASE}/telegram-media/rankings/en/`,
  );
  assert.equal(
    mediaPublicPrefix(TELEGRAM_MEDIA_BUCKET, "avatar"),
    `${BASE}/telegram-media/avatar/`,
  );
  const old =
    "https://example.supabase.co/storage/v1/object/public/telegram-media/welcome/en-abc.jpg";
  assert.equal(
    old.startsWith(mediaPublicPrefix(TELEGRAM_MEDIA_BUCKET, "welcome")),
    false,
  );
});

test("the media route does not store a file without an admin session", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bcgs-media-route-"));
  process.env.MEDIA_DIR = dir;
  process.env.MEDIA_PUBLIC_BASE = BASE;
  const { POST } = await import("@/app/api/admin/media/route");
  const body = new FormData();
  body.set("purpose", "welcome");
  body.set("locale", "en");
  body.set(
    "file",
    new File([new Uint8Array([1, 2, 3])], "a.jpg", { type: "image/jpeg" }),
  );
  let stored = false;
  try {
    const response = await POST(
      new Request("http://127.0.0.1:3000/api/admin/media", {
        method: "POST",
        body,
      }),
    );
    stored = response.status === 200;
  } catch {
    stored = false;
  }
  assert.equal(stored, false);
  const names = await readdir(dir).catch(() => []);
  assert.deepEqual(names, []);
});

test("media route admin gate allows only User.role admin", async () => {
  const { prisma } = await import("@/lib/prisma");
  const { adminForUserId } = await import("@/lib/auth/require-admin");
  const adminId = "12121212-1212-4212-8212-121212121212";
  const userId = "13131313-1313-4313-8313-131313131313";
  await prisma.user.deleteMany({ where: { id: { in: [adminId, userId] } } });
  await prisma.user.create({
    data: {
      id: adminId,
      email: "media-admin@bc.gs",
      emailVerified: true,
      role: "admin",
    },
  });
  await prisma.user.create({
    data: {
      id: userId,
      email: "media-user@bc.gs",
      emailVerified: true,
      role: "user",
    },
  });
  assert.equal((await adminForUserId(adminId))?.id, adminId);
  assert.equal(await adminForUserId(userId), null);
  await prisma.user.deleteMany({ where: { id: { in: [adminId, userId] } } });
});

test("migrate-media dry-run and rewrite on the local database", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bcgs-media-migrate-"));
  process.env.MEDIA_DIR = dir;
  process.env.MEDIA_PUBLIC_BASE = BASE;
  const { prisma } = await import("@/lib/prisma");
  const { migrateMedia } = await import("../scripts/migrate-media");
  const source =
    "https://proj.supabase.co/storage/v1/object/public/casino-logos/casino-1/logo.png?v=9";
  const missing =
    "https://proj.supabase.co/storage/v1/object/public/telegram-media/welcome/en-old.jpg";
  const slug = "media-migrate-casino";
  await prisma.casino.deleteMany({ where: { slug } });
  await prisma.siteSetting.deleteMany({
    where: { key: "media_migrate_welcome" },
  });
  const casino = await prisma.casino.create({
    data: { slug, logoUrl: source },
  });
  await prisma.siteSetting.create({
    data: {
      key: "media_migrate_welcome",
      value: JSON.stringify({ mediaUrl: missing, text: "hi" }),
    },
  });

  const bytes = new Uint8Array([9, 8, 7]);
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url === source) return new Response(bytes);
    return new Response("no", { status: 404 });
  };

  const dry = await migrateMedia({ dryRun: true, fetchImpl });
  assert.equal(dry.databaseHost, "127.0.0.1");
  assert.equal(dry.found, 2);
  assert.equal(dry.downloaded, 1);
  assert.equal(dry.notFound, 1);
  assert.equal(dry.rewritten, 1);
  assert.equal(
    (await prisma.casino.findUniqueOrThrow({ where: { id: casino.id } }))
      .logoUrl,
    source,
  );
  assert.deepEqual(await readdir(dir).catch(() => []), []);

  const real = await migrateMedia({ fetchImpl });
  assert.equal(real.downloaded, 1);
  assert.equal(real.notFound, 1);
  assert.equal(real.rewritten, 1);
  const saved = await readFile(
    path.join(dir, CASINO_LOGOS_BUCKET, "casino-1", "logo.png"),
  );
  assert.deepEqual(new Uint8Array(saved), bytes);
  assert.equal(
    (await prisma.casino.findUniqueOrThrow({ where: { id: casino.id } }))
      .logoUrl,
    `${BASE}/casino-logos/casino-1/logo.png?v=9`,
  );
  const setting = await prisma.siteSetting.findUniqueOrThrow({
    where: { key: "media_migrate_welcome" },
  });
  assert.equal(JSON.parse(setting.value).mediaUrl, missing);

  const again = await migrateMedia({ fetchImpl });
  assert.equal(again.found, 1);
  assert.equal(again.downloaded, 0);
  assert.equal(again.alreadyPresent, 0);
  assert.equal(again.rewritten, 0);

  await prisma.casino.delete({ where: { id: casino.id } });
  await prisma.siteSetting.delete({ where: { key: "media_migrate_welcome" } });
});

after(async () => {
  const { prisma } = await import("@/lib/prisma");
  await prisma.$disconnect();
});
