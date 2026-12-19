const LOCAL_URL = "postgresql://bcgs:bcgs@127.0.0.1:54329/bcgs";

function hostOf(value: string | undefined) {
  if (!value) return "";
  try {
    return new URL(value).hostname;
  } catch {
    return "invalid";
  }
}

for (const key of ["DATABASE_URL", "DIRECT_URL"] as const) {
  const host = hostOf(process.env[key]);
  if (host && host !== "127.0.0.1" && host !== "localhost") {
    throw new Error(`Refusing non-local ${key} host ${host}`);
  }
}

(process.env as unknown as Record<string, string>).NODE_ENV = "test";
process.env.DATABASE_URL = LOCAL_URL;
process.env.DIRECT_URL = LOCAL_URL;
process.env.BETTER_AUTH_SECRET =
  "bcgs-test-secret-0123456789abcdef-local-only";
process.env.NEXT_PUBLIC_SITE_URL = "http://127.0.0.1:3000";
process.env.SMTP_HOST = "127.0.0.1";
process.env.SMTP_PORT = "1025";
process.env.SMTP_SECURE = "false";
process.env.SMTP_REGISTER_USER = "register@bc.gs";
process.env.SMTP_REGISTER_PASSWORD = "mailpit";
process.env.SMTP_RECOVERY_USER = "recovery@bc.gs";
process.env.SMTP_RECOVERY_PASSWORD = "mailpit";
