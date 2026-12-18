import type { PrismaClient } from "@prisma/client";
import { pathToFileURL } from "node:url";

import { prisma } from "@/lib/prisma";

const SCHEMA_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BCRYPT_HASH = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

export type ImportAuthUsersOptions = {
  schema?: string;
  dryRun?: boolean;
  client?: PrismaClient;
};

export type ImportAuthUsersResult = {
  databaseHost: string;
  schema: string;
  dryRun: boolean;
  created: number;
  updated: number;
  skippedDeleted: number;
  skippedAnonymous: number;
  skippedSso: number;
  skippedNonBcrypt: number;
  skippedNonEmail: number;
  emailConflicts: number;
  banned: number;
};

type AuthUserRow = {
  id: string;
  email: string | null;
  encrypted_password: string | null;
  email_confirmed_at: Date | null;
  raw_user_meta_data: unknown;
  raw_app_meta_data: unknown;
  created_at: Date | null;
  deleted_at: Date | null;
  is_anonymous: boolean | null;
  is_sso_user: boolean | null;
  banned_until: Date | null;
};

type IdentityRow = {
  user_id: string;
  provider: string | null;
};

export class DuplicateAuthEmailError extends Error {
  constructor(email: string) {
    super(`Duplicate email in auth import: ${email}`);
    this.name = "DuplicateAuthEmailError";
  }
}

function databaseHost() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  return new URL(url).hostname;
}

function schemaName(value: string | undefined) {
  const schema = value?.trim() || "auth_import";
  if (!SCHEMA_NAME.test(schema)) {
    throw new Error("Schema name must be a single SQL identifier");
  }
  return schema;
}

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function displayNameFromMeta(meta: unknown) {
  if (!meta || typeof meta !== "object") return null;
  const raw = text((meta as { display_name?: unknown }).display_name).replace(
    /\s+/g,
    " ",
  );
  if (raw.length < 2) return null;
  return raw.slice(0, 80);
}

function roleFromMeta(meta: unknown): "user" | "admin" {
  if (!meta || typeof meta !== "object") return "user";
  return (meta as { role?: unknown }).role === "admin" ? "admin" : "user";
}

function isBanned(until: Date | null) {
  return until instanceof Date && until.getTime() > Date.now();
}

type PlannedUser = {
  id: string;
  email: string;
  password: string;
  emailVerified: boolean;
  displayName: string | null;
  role: "user" | "admin";
  createdAt: Date | null;
};

export async function importAuthUsers(
  options: ImportAuthUsersOptions = {},
): Promise<ImportAuthUsersResult> {
  const client = options.client ?? prisma;
  const schema = schemaName(options.schema);
  const dryRun = options.dryRun === true;
  const result: ImportAuthUsersResult = {
    databaseHost: databaseHost(),
    schema,
    dryRun,
    created: 0,
    updated: 0,
    skippedDeleted: 0,
    skippedAnonymous: 0,
    skippedSso: 0,
    skippedNonBcrypt: 0,
    skippedNonEmail: 0,
    emailConflicts: 0,
    banned: 0,
  };

  const users = await client.$queryRawUnsafe<AuthUserRow[]>(
    `SELECT id::text AS id, email, encrypted_password, email_confirmed_at,
            raw_user_meta_data, raw_app_meta_data, created_at, deleted_at,
            is_anonymous, is_sso_user, banned_until
     FROM "${schema}".users`,
  );
  const identities = await client.$queryRawUnsafe<IdentityRow[]>(
    `SELECT user_id::text AS user_id, provider FROM "${schema}".identities`,
  );
  const providers = new Map<string, Set<string>>();
  for (const identity of identities) {
    const set = providers.get(identity.user_id) ?? new Set<string>();
    if (identity.provider) set.add(identity.provider);
    providers.set(identity.user_id, set);
  }

  const planned: PlannedUser[] = [];
  const seenEmails = new Set<string>();

  for (const row of users) {
    if (row.deleted_at) {
      result.skippedDeleted += 1;
      continue;
    }
    if (row.is_anonymous) {
      result.skippedAnonymous += 1;
      continue;
    }
    if (isBanned(row.banned_until)) result.banned += 1;

    const rowProviders = providers.get(row.id) ?? new Set<string>();
    const hasOtherProvider = [...rowProviders].some((provider) => provider !== "email");
    if (row.is_sso_user || hasOtherProvider) {
      result.skippedSso += 1;
      continue;
    }
    if (!rowProviders.has("email")) {
      result.skippedNonEmail += 1;
      continue;
    }

    const email = text(row.email).toLowerCase();
    if (!email) {
      result.skippedNonEmail += 1;
      continue;
    }
    if (!BCRYPT_HASH.test(row.encrypted_password ?? "")) {
      result.skippedNonBcrypt += 1;
      continue;
    }
    if (seenEmails.has(email)) throw new DuplicateAuthEmailError(email);
    seenEmails.add(email);

    planned.push({
      id: row.id,
      email,
      password: row.encrypted_password ?? "",
      emailVerified: row.email_confirmed_at != null,
      displayName: displayNameFromMeta(row.raw_user_meta_data),
      role: roleFromMeta(row.raw_app_meta_data),
      createdAt: row.created_at,
    });
  }

  const existing = await client.user.findMany({
    select: { id: true, email: true, displayName: true },
  });
  const byId = new Map(existing.map((user) => [user.id, user]));
  const byEmail = new Map(
    existing.map((user) => [user.email.toLowerCase(), user]),
  );

  const writes: PlannedUser[] = [];
  for (const row of planned) {
    const emailOwner = byEmail.get(row.email);
    if (emailOwner && emailOwner.id !== row.id) {
      result.emailConflicts += 1;
      continue;
    }
    writes.push(row);
    if (byId.has(row.id)) result.updated += 1;
    else result.created += 1;
  }

  if (!dryRun) {
    await client.$transaction(async (tx) => {
      for (const row of writes) {
        const current = byId.get(row.id);
        if (!current) {
          await tx.user.create({
            data: {
              id: row.id,
              email: row.email,
              displayName: row.displayName,
              emailVerified: row.emailVerified,
              role: row.role,
              ...(row.createdAt ? { createdAt: row.createdAt } : {}),
            },
          });
        } else {
          await tx.user.update({
            where: { id: row.id },
            data: {
              email: row.email,
              emailVerified: row.emailVerified,
              ...(current.displayName?.trim()
                ? {}
                : { displayName: row.displayName }),
            },
          });
        }

        const account = await tx.account.findUnique({
          where: {
            providerId_accountId: {
              providerId: "credential",
              accountId: row.id,
            },
          },
          select: { id: true },
        });
        if (account) {
          await tx.account.update({
            where: { id: account.id },
            data: { password: row.password, userId: row.id },
          });
        } else {
          await tx.account.create({
            data: {
              id: crypto.randomUUID(),
              userId: row.id,
              accountId: row.id,
              providerId: "credential",
              password: row.password,
            },
          });
        }
      }
    });
  }

  return result;
}

function printResult(result: ImportAuthUsersResult) {
  console.log(JSON.stringify(result, null, 2));
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const schemaFlag = process.argv.find((arg) => arg.startsWith("--schema="));
  const schema = schemaFlag?.slice("--schema=".length);
  try {
    printResult(await importAuthUsers({ schema, dryRun }));
  } catch (error) {
    if (error instanceof DuplicateAuthEmailError) {
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
    throw error;
  } finally {
    await prisma.$disconnect();
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  void main();
}
