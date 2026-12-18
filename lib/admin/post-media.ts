export async function postAdminMedia(input: {
  purpose: "welcome" | "rankings" | "avatar";
  locale?: string;
  file: Blob;
}) {
  const body = new FormData();
  body.set("purpose", input.purpose);
  if (input.locale) body.set("locale", input.locale);
  body.set("file", input.file);
  const response = await fetch("/api/admin/media", { method: "POST", body });
  return (await response.json()) as
    | { ok: true; url: string; mediaType?: "photo" | "animation" | "video" }
    | { ok: false; error: string; retryAfter?: number };
}
