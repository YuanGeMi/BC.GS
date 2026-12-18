import { headers } from "next/headers";
import { cache } from "react";

import { auth } from "@/lib/auth/auth";
import { UserRole } from "@/lib/db-enums";
import { prisma } from "@/lib/prisma";

export type AuthIdentity = {
  id: string;
  email: string | null;
  displayName: string | null;
  role: UserRole | null;
};

function roleOf(value: string | null | undefined): UserRole | null {
  if (value === UserRole.admin || value === UserRole.user) return value;
  return null;
}

async function readAuthUser(): Promise<AuthIdentity | null> {
  const session = await auth.api.getSession({
    headers: await headers(),
  });
  if (!session) return null;

  const profile = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { id: true, email: true, displayName: true, role: true },
  });
  if (!profile) return null;

  return {
    id: profile.id,
    email: profile.email,
    displayName: profile.displayName,
    role: roleOf(profile.role),
  };
}

/** Per-request identity. Role comes from the User row, not a cookie claim. */
export const getAuthUser = cache(readAuthUser);

/** Uncached read for privilege changes in the same request. */
export function getVerifiedAuthUser() {
  return readAuthUser();
}
