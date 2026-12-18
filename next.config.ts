import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const LOCAL_ENV_KEYS = [
  "DATABASE_URL",
  "DIRECT_URL",
  "MEDIA_DIR",
  "MEDIA_PUBLIC_BASE",
  "NEXT_PUBLIC_SITE_URL",
  "BETTER_AUTH_SECRET",
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_SECURE",
  "SMTP_REGISTER_USER",
  "SMTP_REGISTER_PASSWORD",
  "SMTP_RECOVERY_USER",
  "SMTP_RECOVERY_PASSWORD",
] as const;

function unquoteEnvValue(value: string): string {
  const trimmed = value.trim();
  const quote = trimmed[0];
  if (
    (quote === '"' || quote === "'") &&
    trimmed[trimmed.length - 1] === quote
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function preferLocalEnvInDevelopment() {
  if (process.env.NODE_ENV !== "development") return;

  const envPath = resolve(process.cwd(), ".env");
  if (!existsSync(envPath)) return;

  const allowed = new Set<string>(LOCAL_ENV_KEYS);

  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(
      line.trim(),
    );
    if (!match || !allowed.has(match[1])) continue;
    process.env[match[1]] = unquoteEnvValue(match[2]);
  }
}

preferLocalEnvInDevelopment();

function mediaImagePattern(): {
  protocol: "http" | "https";
  hostname: string;
  pathname: string;
} | null {
  const raw = process.env.MEDIA_PUBLIC_BASE || process.env.NEXT_PUBLIC_SITE_URL;
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const pathname = process.env.MEDIA_PUBLIC_BASE
      ? `${url.pathname.replace(/\/$/, "")}/**`
      : "/media/**";
    return {
      protocol: url.protocol.slice(0, -1) as "http" | "https",
      hostname: url.hostname,
      pathname,
    };
  } catch {
    return null;
  }
}

const mediaImage = mediaImagePattern();

const nextConfig: NextConfig = {
  output: "standalone",
  experimental: {
    serverActions: {
      allowedOrigins: ["bc.gs", "www.bc.gs"],
      bodySizeLimit: "3mb",
    },
    // Proxy buffers request bodies. Welcome and rankings uploads are up to 20 MiB.
    proxyClientMaxBodySize: "21mb",
  },
  images: {
    remotePatterns: mediaImage ? [mediaImage] : [],
  },
};

const withNextIntl = createNextIntlPlugin("./i18n/request.ts");

export default withNextIntl(nextConfig);
