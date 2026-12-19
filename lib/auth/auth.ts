import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { nextCookies } from "better-auth/next-js";

import { getRequestOrigin } from "@/lib/auth/origin";
import { localeFromRequest, sendAuthMail } from "@/lib/auth/mail";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import { prisma } from "@/lib/prisma";

function siteOrigin() {
  return getRequestOrigin();
}

function trustedOrigins() {
  return [
    ...new Set([
      siteOrigin(),
      "https://bc.gs",
      "https://www.bc.gs",
      "http://localhost:3000",
      "http://127.0.0.1:3000",
    ]),
  ];
}

function secureCookies() {
  return process.env.NODE_ENV === "production";
}

export const auth = betterAuth({
  appName: "BC.GS",
  baseURL: siteOrigin(),
  secret: process.env.BETTER_AUTH_SECRET,
  database: prismaAdapter(prisma, { provider: "postgresql" }),
  trustedOrigins: trustedOrigins(),
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    minPasswordLength: 8,
    revokeSessionsOnPasswordReset: true,
    password: {
      hash: hashPassword,
      verify: verifyPassword,
    },
    sendResetPassword: async ({ user, token }, request) => {
      const locale = localeFromRequest(request);
      const url = `${siteOrigin()}/${locale}/reset-password?token=${encodeURIComponent(token)}`;
      await sendAuthMail({
        kind: "reset",
        locale,
        to: user.email,
        url,
      });
    },
  },
  emailVerification: {
    sendOnSignUp: true,
    autoSignInAfterVerification: false,
    sendVerificationEmail: async ({ user, url }, request) => {
      const locale = localeFromRequest(request);
      await sendAuthMail({
        kind: "confirm",
        locale,
        to: user.email,
        url,
      });
    },
  },
  user: {
    fields: {
      name: "displayName",
    },
    additionalFields: {
      role: {
        type: ["user", "admin"] as ("user" | "admin")[],
        required: false,
        defaultValue: "user",
        input: false,
      },
    },
  },
  session: {
    expiresIn: 60 * 60 * 24 * 7,
    updateAge: 60 * 60 * 24,
  },
  advanced: {
    database: {
      generateId: () => crypto.randomUUID(),
    },
    useSecureCookies: secureCookies(),
    defaultCookieAttributes: {
      httpOnly: true,
      secure: secureCookies(),
      sameSite: "lax",
      path: "/",
    },
  },
  plugins: [nextCookies()],
});
