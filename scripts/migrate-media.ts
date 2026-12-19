import { pathToFileURL } from "node:url";

import { mediaDiskPath, mediaPublicBase, writeMediaFile } from "@/lib/media";
import { prisma } from "@/lib/prisma";
import { stat } from "node:fs/promises";

const PUBLIC_URL =
  /https:\/\/(?:[a-z0-9-]+\.)?supabase\.co\/storage\/v1\/object\/public\/(casino-logos|site-branding|telegram-media)\/([^?\s"'\\]+)(\?[^?\s"'\\]*)?/gi;

export type MigrateMediaResult = {
  databaseHost: string;
  dryRun: boolean;
  found: number;
  downloaded: number;
  alreadyPresent: number;
  notFound: number;
  rewritten: number;
};

type MediaHit = {
  source: string;
  bucket: string;
  objectPath: string;
  query: string;
  publicPath: string;
};

export async function migrateMedia(
  options: {
    dryRun?: boolean;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<MigrateMediaResult> {
  const dryRun = options.dryRun === true;
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = mediaPublicBase();
  const result: MigrateMediaResult = {
    databaseHost: new URL(process.env.DATABASE_URL ?? "").hostname,
    dryRun,
    found: 0,
    downloaded: 0,
    alreadyPresent: 0,
    notFound: 0,
    rewritten: 0,
  };

  const casinos = await prisma.casino.findMany({
    where: { logoUrl: { not: null } },
    select: { id: true, logoUrl: true },
  });
  const settings = await prisma.siteSetting.findMany({
    select: { key: true, value: true },
  });

  const hits = new Map<string, MediaHit>();
  const add = (value: string | null) => {
    if (!value) return;
    for (const match of value.matchAll(new RegExp(PUBLIC_URL))) {
      const objectPath = decodeURIComponent(match[2] ?? "");
      if (!objectPath || objectPath.split("/").includes("..")) continue;
      hits.set(match[0], {
        source: match[0],
        bucket: match[1] ?? "",
        objectPath,
        query: match[3] ?? "",
        publicPath: objectPath.split("/").map(encodeURIComponent).join("/"),
      });
    }
  };
  for (const casino of casinos) add(casino.logoUrl);
  for (const setting of settings) add(setting.value);
  result.found = hits.size;

  const ready = new Map<string, string>();
  for (const hit of hits.values()) {
    let present = false;
    try {
      const info = await stat(mediaDiskPath(hit.bucket, hit.objectPath));
      present = info.isFile() && info.size > 0;
    } catch {
      present = false;
    }
    if (present) {
      result.alreadyPresent += 1;
      ready.set(
        hit.source,
        `${base}/${hit.bucket}/${hit.publicPath}${hit.query}`,
      );
      continue;
    }

    const response = await fetchImpl(hit.source);
    if (response.status === 404 || !response.ok) {
      result.notFound += 1;
      console.error(
        `media missing ${response.status} ${hit.bucket}/${hit.objectPath}`,
      );
      continue;
    }
    if (!dryRun) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      await writeMediaFile(hit.bucket, hit.objectPath, bytes);
    }
    result.downloaded += 1;
    ready.set(
      hit.source,
      `${base}/${hit.bucket}/${hit.publicPath}${hit.query}`,
    );
  }

  const replace = (value: string) =>
    value.replace(
      new RegExp(PUBLIC_URL),
      (source) => ready.get(source) ?? source,
    );

  if (!dryRun) {
    for (const casino of casinos) {
      if (!casino.logoUrl) continue;
      const next = replace(casino.logoUrl);
      if (next === casino.logoUrl) continue;
      await prisma.casino.update({
        where: { id: casino.id },
        data: { logoUrl: next },
      });
      result.rewritten += 1;
    }
    for (const setting of settings) {
      const next = replace(setting.value);
      if (next === setting.value) continue;
      await prisma.siteSetting.update({
        where: { key: setting.key },
        data: { value: next },
      });
      result.rewritten += 1;
    }
  } else {
    for (const casino of casinos) {
      if (casino.logoUrl && replace(casino.logoUrl) !== casino.logoUrl) {
        result.rewritten += 1;
      }
    }
    for (const setting of settings) {
      if (replace(setting.value) !== setting.value) result.rewritten += 1;
    }
  }

  return result;
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const result = await migrateMedia({ dryRun });
  console.log(JSON.stringify(result, null, 2));
  await prisma.$disconnect();
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  void main();
}
