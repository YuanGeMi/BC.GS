import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { cache } from "react";

import { adminPerfStart } from "@/lib/admin/perf-log";
import { localeFromPath } from "@/lib/auth/paths";
import {
  getAuthUser,
  getVerifiedAuthUser,
  type AuthIdentity,
} from "@/lib/auth/session";
import { UserRole } from "@/lib/db-enums";
import { prisma } from "@/lib/prisma";

export type AdminSession = {
  id: string;
  email: string;
  displayName: string | null;
};

function adminReturnPath(pathname: string | null) {
  if (
    pathname &&
    pathname.startsWith("/") &&
    !pathname.startsWith("//") &&
    !pathname.includes("://") &&
    (pathname === "/admin" ||
      pathname.startsWith("/admin/") ||
      /\/admin(?:\/|$)/.test(pathname))
  ) {
    return pathname;
  }

  return "/en/admin";
}

async function adminGateContext() {
  const pathname = (await headers()).get("x-pathname");
  const returnPath = adminReturnPath(pathname);
  const locale = localeFromPath(returnPath);
  return { returnPath, locale };
}

/** Desk access from the User row. Null when the account is missing or not an admin. */
export async function adminForUserId(
  userId: string,
): Promise<AdminSession | null> {
  const profile = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, displayName: true, role: true },
  });
  if (!profile || profile.role !== UserRole.admin) return null;
  return {
    id: profile.id,
    email: profile.email,
    displayName: profile.displayName,
  };
}

async function resolveAdmin(
  authUser: AuthIdentity | null,
): Promise<AdminSession> {
  const { returnPath, locale } = await adminGateContext();

  if (!authUser) {
    redirect(`/${locale}/login?next=${encodeURIComponent(returnPath)}`);
  }

  const admin = await adminForUserId(authUser.id);
  if (!admin) notFound();
  return admin;
}

/** Per-request memo. Role is the User row, re-read from Postgres. */
export const requireAdmin = cache(async (): Promise<AdminSession> => {
  const perf = adminPerfStart("requireAdmin");
  const user = await getAuthUser();
  perf.mark("getAuthUser");
  const session = await resolveAdmin(user);
  perf.end();
  return session;
});

/** Fresh session and User.role read for destructive Server Actions. */
export async function requireVerifiedAdmin(): Promise<AdminSession> {
  const perf = adminPerfStart("requireVerifiedAdmin");
  const user = await getVerifiedAuthUser();
  perf.mark("getVerifiedAuthUser");
  const session = await resolveAdmin(user);
  perf.end();
  return session;
}
