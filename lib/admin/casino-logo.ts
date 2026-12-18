"use server";

import { requireVerifiedAdmin } from "@/lib/auth/require-admin";
import {
  CASINO_LOGOS_BUCKET,
  assessCasinoLogo,
  mediaPublicUrl,
  writeMediaFile,
} from "@/lib/media";

export type UploadCasinoLogoResult =
  | { ok: true; url: string }
  | {
      ok: false;
      error:
        | "missingFile"
        | "invalidFolder"
        | "invalidType"
        | "tooLarge"
        | "uploadFailed";
    };

/**
 * Upload a casino logo onto the media volume.
 * Returns a public HTTPS URL to store on Casino.logoUrl.
 */
export async function uploadCasinoLogo(
  formData: FormData,
): Promise<UploadCasinoLogoResult> {
  await requireVerifiedAdmin();

  const file = formData.get("file");
  if (!(file instanceof File)) {
    return { ok: false, error: "missingFile" };
  }

  const folderRaw = formData.get("folder");
  const checked = assessCasinoLogo({
    mime: file.type,
    size: file.size,
    folder: typeof folderRaw === "string" ? folderRaw : "",
  });
  if (!checked.ok) return checked;

  try {
    await writeMediaFile(
      CASINO_LOGOS_BUCKET,
      checked.path,
      new Uint8Array(await file.arrayBuffer()),
    );
  } catch (error) {
    console.error("[uploadCasinoLogo]", error);
    return { ok: false, error: "uploadFailed" };
  }

  return {
    ok: true,
    url: `${mediaPublicUrl(CASINO_LOGOS_BUCKET, checked.path)}?v=${Date.now()}`,
  };
}
