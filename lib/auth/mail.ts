import { readFileSync } from "node:fs";
import path from "node:path";

import nodemailer from "nodemailer";

import { routing, type Locale } from "@/i18n/routing";

export type AuthMailKind = "confirm" | "reset";

const SUBJECTS: Record<AuthMailKind, Record<Locale, string>> = {
  confirm: {
    en: "Confirm your email",
    zh: "确认你的邮箱",
    th: "ยืนยันอีเมลของคุณ",
  },
  reset: {
    en: "Reset your password",
    zh: "重置你的密码",
    th: "รีเซ็ตรหัสผ่าน",
  },
};

function localeOf(value: string | null | undefined): Locale {
  if (value && routing.locales.includes(value as Locale)) return value as Locale;
  return routing.defaultLocale;
}

export function localeFromRequest(request: Request | undefined): Locale {
  return localeOf(request?.headers.get("x-bcgs-locale"));
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function smtpSecure() {
  return process.env.SMTP_SECURE !== "false";
}

function sender(kind: AuthMailKind) {
  const prefix = kind === "confirm" ? "SMTP_REGISTER" : "SMTP_RECOVERY";
  const user = process.env[`${prefix}_USER`]?.trim();
  const pass = process.env[`${prefix}_PASSWORD`];
  if (!user || !pass) {
    throw new Error(`Missing ${prefix}_USER or ${prefix}_PASSWORD`);
  }
  return { user, pass };
}

export async function sendAuthMail(input: {
  kind: AuthMailKind;
  locale: Locale;
  to: string;
  url: string;
}) {
  const host = process.env.SMTP_HOST?.trim();
  const port = Number(process.env.SMTP_PORT ?? "465");
  if (!host || !Number.isInteger(port)) {
    throw new Error("Missing SMTP_HOST or SMTP_PORT");
  }

  const { user, pass } = sender(input.kind);
  const templatePath = path.join(
    process.cwd(),
    "emails",
    "auth",
    input.kind,
    `${input.locale}.html`,
  );
  const html = readFileSync(templatePath, "utf8").replaceAll(
    "{{url}}",
    escapeHtml(input.url),
  );
  const subject = SUBJECTS[input.kind][input.locale];

  const transport = nodemailer.createTransport({
    host,
    port,
    secure: smtpSecure(),
    auth: { user, pass },
  });

  await transport.sendMail({
    from: user,
    to: input.to,
    subject,
    html,
    text: `${subject}\n${input.url}`,
  });
}
