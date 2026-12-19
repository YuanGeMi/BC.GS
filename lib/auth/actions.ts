"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { auth } from "@/lib/auth/auth";
import { mapAuthError, type AuthErrorCode } from "@/lib/auth/errors";
import { getRequestOrigin } from "@/lib/auth/origin";
import { safeRedirectPath } from "@/lib/auth/paths";
import {
  getPassword,
  isValidEmail,
  MIN_PASSWORD_LENGTH,
  normalizeEmail,
} from "@/lib/auth/validation";
import { prisma } from "@/lib/prisma";
import {
  isValidDisplayName,
  normalizeDisplayName,
} from "@/lib/reviews/display-name";

export type AuthFormState = {
  error?: AuthErrorCode;
  checkEmail?: boolean;
  resetSent?: boolean;
  passwordUpdated?: boolean;
};

async function authHeaders(locale?: string) {
  const next = new Headers(await headers());
  if (locale) next.set("x-bcgs-locale", locale);
  if (!next.get("origin")) next.set("origin", getRequestOrigin());
  return next;
}

export async function signup(
  locale: string,
  next: string | undefined,
  _state: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const email = normalizeEmail(formData.get("email"));
  const displayName = normalizeDisplayName(formData.get("displayName"));
  const password = getPassword(formData.get("password"));
  const confirmPassword = getPassword(formData.get("confirmPassword"));

  if (!isValidDisplayName(displayName)) {
    return { error: "invalidName" };
  }

  if (!isValidEmail(email)) {
    return { error: "invalidEmail" };
  }

  if (password.length < MIN_PASSWORD_LENGTH) {
    return { error: "passwordTooShort" };
  }

  if (password !== confirmPassword) {
    return { error: "passwordMismatch" };
  }

  const taken = await prisma.user.findUnique({
    where: { email },
    select: { id: true },
  });
  if (taken) return { error: "signupFailed" };

  let signedIn = false;
  try {
    const result = await auth.api.signUpEmail({
      body: {
        email,
        password,
        name: displayName,
        callbackURL: `${getRequestOrigin()}/${locale}/login`,
      },
      headers: await authHeaders(locale),
    });
    signedIn = Boolean(result.token);
  } catch (error) {
    console.error("[signup]", error);
    return { error: mapAuthError(error) };
  }

  if (signedIn) {
    redirect(safeRedirectPath(locale, next));
  }

  return { checkEmail: true };
}

export async function login(
  locale: string,
  next: string | undefined,
  _state: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const email = normalizeEmail(formData.get("email"));
  const password = getPassword(formData.get("password"));

  if (!isValidEmail(email) || !password) {
    return { error: "invalidCredentials" };
  }

  try {
    await auth.api.signInEmail({
      body: { email, password },
      headers: await authHeaders(locale),
    });
  } catch (error) {
    return { error: mapAuthError(error) };
  }

  redirect(safeRedirectPath(locale, next));
}

export async function resendConfirmation(
  locale: string,
  _state: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const email = normalizeEmail(formData.get("email"));

  if (!isValidEmail(email)) {
    return { error: "invalidEmail" };
  }

  try {
    await auth.api.sendVerificationEmail({
      body: {
        email,
        callbackURL: `${getRequestOrigin()}/${locale}/login`,
      },
      headers: await authHeaders(locale),
    });
  } catch (error) {
    return { error: mapAuthError(error) };
  }

  return { checkEmail: true };
}

export async function requestPasswordReset(
  locale: string,
  _state: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const email = normalizeEmail(formData.get("email"));

  if (!isValidEmail(email)) {
    return { error: "invalidEmail" };
  }

  try {
    await auth.api.requestPasswordReset({
      body: {
        email,
        redirectTo: `${getRequestOrigin()}/${locale}/reset-password`,
      },
      headers: await authHeaders(locale),
    });
  } catch (error) {
    const mapped = mapAuthError(error);
    if (mapped === "rateLimited") return { error: mapped };
    console.error("[requestPasswordReset]", error);
    return { error: "generic" };
  }

  return { resetSent: true };
}

export async function updatePassword(
  locale: string,
  token: string,
  _state: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const password = getPassword(formData.get("password"));
  const confirmPassword = getPassword(formData.get("confirmPassword"));

  if (!token) {
    return { error: "resetExpired" };
  }

  if (password.length < MIN_PASSWORD_LENGTH) {
    return { error: "passwordTooShort" };
  }

  if (password !== confirmPassword) {
    return { error: "passwordMismatch" };
  }

  try {
    await auth.api.resetPassword({
      body: { newPassword: password, token },
      headers: await authHeaders(locale),
    });
  } catch (error) {
    return { error: mapAuthError(error) };
  }

  redirect(`/${locale}/login?reset=ok`);
}

export async function logout(locale: string) {
  try {
    await auth.api.signOut({ headers: await authHeaders() });
  } catch (error) {
    console.error("[logout]", error);
  }
  redirect(`/${locale}`);
}

/** Clears the httpOnly session cookie. One server sign-out covers this browser. */
export async function logoutEverywhere(locale: string) {
  await logout(locale);
}
