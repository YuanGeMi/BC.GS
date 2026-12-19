"use server";

import { headers } from "next/headers";

import { auth } from "@/lib/auth/auth";
import { mapAuthError } from "@/lib/auth/errors";
import { getRequestOrigin } from "@/lib/auth/origin";
import { getVerifiedAuthUser } from "@/lib/auth/session";
import { getPassword, MIN_PASSWORD_LENGTH } from "@/lib/auth/validation";

export type ChangePasswordError =
  | "signedOut"
  | "currentRequired"
  | "wrongCurrentPassword"
  | "passwordTooShort"
  | "passwordMismatch"
  | "samePassword"
  | "rateLimited"
  | "generic";

export type ChangePasswordState =
  | { status: "idle" }
  | { status: "error"; error: ChangePasswordError }
  | { status: "success"; at: number };

function changeError(error: unknown): ChangePasswordError {
  if (!error || typeof error !== "object") return "generic";
  const status =
    "status" in error && typeof error.status === "number" ? error.status : 0;
  if (status === 401) return "signedOut";
  const mapped = mapAuthError(error);
  if (mapped === "rateLimited") return "rateLimited";
  if (mapped === "passwordTooShort") return "passwordTooShort";
  const code =
    "body" in error &&
    error.body &&
    typeof error.body === "object" &&
    "code" in error.body &&
    typeof error.body.code === "string"
      ? error.body.code
      : "";
  if (code === "INVALID_PASSWORD") return "wrongCurrentPassword";
  if (code === "UNAUTHORIZED") return "signedOut";
  return "generic";
}

/** Changes the signed-in user's own password and drops their other sessions. */
export async function changeOwnPassword(
  _state: ChangePasswordState,
  formData: FormData,
): Promise<ChangePasswordState> {
  const fail = (error: ChangePasswordError): ChangePasswordState => ({
    status: "error",
    error,
  });

  const user = await getVerifiedAuthUser();
  if (!user?.email) return fail("signedOut");

  const current = getPassword(formData.get("currentPassword"));
  const next = getPassword(formData.get("newPassword"));
  const confirm = getPassword(formData.get("confirmPassword"));

  if (!current) return fail("currentRequired");
  if (next.length < MIN_PASSWORD_LENGTH) return fail("passwordTooShort");
  if (next !== confirm) return fail("passwordMismatch");
  if (next === current) return fail("samePassword");

  try {
    const requestHeaders = new Headers(await headers());
    if (!requestHeaders.get("origin")) {
      requestHeaders.set("origin", getRequestOrigin());
    }
    await auth.api.changePassword({
      body: {
        currentPassword: current,
        newPassword: next,
        revokeOtherSessions: true,
      },
      headers: requestHeaders,
    });
  } catch (error) {
    const mapped = changeError(error);
    if (mapped === "generic") {
      console.error("[changeOwnPassword]", error);
    }
    return fail(mapped);
  }

  return { status: "success", at: Date.now() };
}
