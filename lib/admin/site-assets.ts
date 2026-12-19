"use server";

import { requireVerifiedAdmin } from "@/lib/auth/require-admin";
import {
  SITE_BRANDING_BUCKET,
  assessSiteAsset,
  listMediaNames,
  mediaPublicUrl,
  removeMediaFiles,
  writeMediaFile,
  type SiteAssetKind,
} from "@/lib/media";

export type UploadSiteAssetResult =
  | { ok: true; url: string; kind: SiteAssetKind }
  | {
      ok: false;
      error:
        | "missingFile"
        | "invalidKind"
        | "invalidType"
        | "tooLarge"
        | "uploadFailed";
    };

/**
 * Upload site brand assets (logo / OG / favicon) onto the media volume.
 * Store the returned URL in SiteSetting.
 */
export async function uploadSiteAsset(
  formData: FormData,
): Promise<UploadSiteAssetResult> {
  await requireVerifiedAdmin();

  const file = formData.get("file");
  if (!(file instanceof File)) {
    return { ok: false, error: "missingFile" };
  }

  const kindRaw = formData.get("kind");
  const checked = assessSiteAsset({
    mime: file.type,
    size: file.size,
    kind: typeof kindRaw === "string" ? kindRaw : "",
  });
  if (!checked.ok) return checked;

  try {
    const existing = await listMediaNames(SITE_BRANDING_BUCKET);
    const stale = existing.filter(
      (name) => name === checked.kind || name.startsWith(`${checked.kind}.`),
    );
    if (stale.length) await removeMediaFiles(SITE_BRANDING_BUCKET, stale);
    await writeMediaFile(
      SITE_BRANDING_BUCKET,
      checked.path,
      new Uint8Array(await file.arrayBuffer()),
    );
  } catch (error) {
    console.error("[uploadSiteAsset]", error);
    return { ok: false, error: "uploadFailed" };
  }

  return {
    ok: true,
    url: `${mediaPublicUrl(SITE_BRANDING_BUCKET, checked.path)}?v=${Date.now()}`,
    kind: checked.kind,
  };
}
