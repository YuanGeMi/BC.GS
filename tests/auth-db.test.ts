import "./local-db";

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { verifyPassword } from "@/lib/auth/password";

const ORIGIN = "http://127.0.0.1:3000";
const GO_PASSWORD = "bcgs-go-check";
const GO_HASH =
  "$2a$10$lWobrzhXmef1NR8G6K4bPeliPgFqm8K1UDbUpG4RdCAzHjF4mWDyS";

type AuthModule = typeof import("@/lib/auth/auth");
type PrismaModule = typeof import("@/lib/prisma");
type ImportModule = typeof import("../scripts/import-auth-users");
type AdminModule = typeof import("@/lib/auth/require-admin");

let auth: AuthModule["auth"];
let prisma: PrismaModule["prisma"];
let importAuthUsers: ImportModule["importAuthUsers"];
let DuplicateAuthEmailError: ImportModule["DuplicateAuthEmailError"];
let adminForUserId: AdminModule["adminForUserId"];

before(async () => {
  ({ prisma } = await import("@/lib/prisma"));
  ({ auth } = await import("@/lib/auth/auth"));
  ({ importAuthUsers, DuplicateAuthEmailError } = await import(
    "../scripts/import-auth-users"
  ));
  ({ adminForUserId } = await import("@/lib/auth/require-admin"));
  await resetDb();
});

after(async () => {
  await prisma.$disconnect();
});

async function resetDb() {
  await prisma.$executeRawUnsafe(
    `TRUNCATE TABLE "User" RESTART IDENTITY CASCADE`,
  );
  await prisma.$executeRawUnsafe(
    `TRUNCATE TABLE "Verification" RESTART IDENTITY CASCADE`,
  );
}

function headers(locale: string, cookie?: string) {
  const value = new Headers({
    origin: ORIGIN,
    "content-type": "application/json",
    "x-bcgs-locale": locale,
  });
  if (cookie) value.set("cookie", cookie);
  return value;
}

function cookieHeader(response: Response) {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .filter(Boolean)
    .join("; ");
}

async function post(
  path: string,
  body: unknown,
  locale: string,
  cookie?: string,
) {
  return auth.handler(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: "POST",
      headers: headers(locale, cookie),
      body: JSON.stringify(body),
    }),
  );
}

async function clearMail() {
  const response = await fetch("http://127.0.0.1:8025/api/v1/messages", {
    method: "DELETE",
  });
  assert.equal(response.ok, true);
}

type Mail = { subject: string; html: string; from: string };

async function waitForMail(address: string): Promise<Mail> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const list = (await fetch("http://127.0.0.1:8025/api/v1/messages").then(
      (response) => response.json(),
    )) as {
      messages?: { ID: string; To?: { Address?: string }[] }[];
    };
    const hit = list.messages?.find((message) =>
      message.To?.some((item) => item.Address === address),
    );
    if (hit) {
      const full = (await fetch(
        `http://127.0.0.1:8025/api/v1/message/${hit.ID}`,
      ).then((response) => response.json())) as {
        Subject: string;
        HTML: string;
        From?: { Address?: string };
      };
      return {
        subject: full.Subject,
        html: full.HTML,
        from: full.From?.Address ?? "",
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`No mail for ${address}`);
}

function mailLink(html: string, marker: string) {
  const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((match) =>
    match[1].replaceAll("&amp;", "&"),
  );
  const link = hrefs.find((href) => href.includes(marker));
  assert.ok(link, `missing ${marker} link`);
  return link;
}

async function installAuthSchema(schema: string) {
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE "${schema}".users (
      id uuid PRIMARY KEY,
      email text,
      encrypted_password text,
      email_confirmed_at timestamptz,
      raw_user_meta_data jsonb,
      raw_app_meta_data jsonb,
      created_at timestamptz,
      deleted_at timestamptz,
      is_anonymous boolean,
      is_sso_user boolean,
      banned_until timestamptz
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE "${schema}".identities (
      id uuid PRIMARY KEY,
      user_id uuid,
      provider text
    )
  `);
}

test("import script dry-run, real import, and original password login", async () => {
  await resetDb();
  const schema = "auth_import";
  await installAuthSchema(schema);

  const ids = {
    imported: "11111111-1111-4111-8111-111111111111",
    deleted: "22222222-2222-4222-8222-222222222222",
    anonymous: "33333333-3333-4333-8333-333333333333",
    sso: "44444444-4444-4444-8444-444444444444",
    google: "55555555-5555-4555-8555-555555555555",
    argon: "66666666-6666-4666-8666-666666666666",
    noIdentity: "77777777-7777-4777-8777-777777777777",
    kept: "88888888-8888-4888-8888-888888888888",
    filled: "99999999-9999-4999-8999-999999999999",
    clash: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    clashOwner: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    banned: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  };

  await prisma.user.create({
    data: {
      id: ids.kept,
      email: "kept@bc.gs",
      displayName: "Kept",
      emailVerified: false,
      role: "user",
    },
  });
  await prisma.user.create({
    data: {
      id: ids.filled,
      email: "filled@bc.gs",
      displayName: null,
      emailVerified: false,
      role: "user",
    },
  });
  await prisma.user.create({
    data: {
      id: ids.clashOwner,
      email: "clash@bc.gs",
      displayName: "Owner",
      emailVerified: true,
      role: "user",
    },
  });

  const rows: Array<{
    id: string;
    email: string;
    password?: string;
    confirmed?: boolean;
    displayName?: string;
    role?: string;
    deleted?: boolean;
    anonymous?: boolean;
    sso?: boolean;
    banned?: boolean;
    providers: string[];
  }> = [
    {
      id: ids.imported,
      email: "Import@BC.GS",
      password: GO_HASH,
      confirmed: true,
      displayName: "Imported",
      role: "admin",
      providers: ["email"],
    },
    {
      id: ids.deleted,
      email: "deleted@bc.gs",
      password: GO_HASH,
      deleted: true,
      providers: ["email"],
    },
    {
      id: ids.anonymous,
      email: "anon@bc.gs",
      password: GO_HASH,
      anonymous: true,
      providers: ["email"],
    },
    {
      id: ids.sso,
      email: "sso@bc.gs",
      password: GO_HASH,
      sso: true,
      providers: ["email"],
    },
    {
      id: ids.google,
      email: "google@bc.gs",
      password: GO_HASH,
      providers: ["email", "google"],
    },
    {
      id: ids.argon,
      email: "argon@bc.gs",
      password: "$argon2id$v=19$not-bcrypt",
      providers: ["email"],
    },
    { id: ids.noIdentity, email: "none@bc.gs", password: GO_HASH, providers: [] },
    {
      id: ids.kept,
      email: "kept@bc.gs",
      password: GO_HASH,
      confirmed: true,
      displayName: "From Auth",
      role: "admin",
      providers: ["email"],
    },
    {
      id: ids.filled,
      email: "filled@bc.gs",
      password: GO_HASH,
      confirmed: true,
      displayName: "Filled In",
      providers: ["email"],
    },
    {
      id: ids.clash,
      email: "clash@bc.gs",
      password: GO_HASH,
      confirmed: true,
      providers: ["email"],
    },
    {
      id: ids.banned,
      email: "banned@bc.gs",
      password: GO_HASH,
      confirmed: true,
      banned: true,
      providers: ["email"],
    },
  ];

  for (const row of rows) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "${schema}".users
        (id, email, encrypted_password, email_confirmed_at, raw_user_meta_data,
         raw_app_meta_data, created_at, deleted_at, is_anonymous, is_sso_user, banned_until)
       VALUES ($1::uuid, $2, $3, $4, $5::jsonb, $6::jsonb, now(), $7, $8, $9, $10)`,
      row.id,
      row.email,
      row.password ?? null,
      row.confirmed ? new Date() : null,
      JSON.stringify(
        row.displayName ? { display_name: row.displayName } : {},
      ),
      JSON.stringify(row.role ? { role: row.role } : {}),
      row.deleted ? new Date() : null,
      row.anonymous ?? false,
      row.sso ?? false,
      row.banned ? new Date(Date.now() + 86_400_000) : null,
    );
    for (const provider of row.providers) {
      await prisma.$executeRawUnsafe(
        `INSERT INTO "${schema}".identities (id, user_id, provider)
         VALUES (gen_random_uuid(), $1::uuid, $2)`,
        row.id,
        provider,
      );
    }
  }

  const dry = await importAuthUsers({ schema, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.databaseHost, "127.0.0.1");
  assert.equal(dry.created, 2);
  assert.equal(dry.updated, 2);
  assert.equal(dry.skippedDeleted, 1);
  assert.equal(dry.skippedAnonymous, 1);
  assert.equal(dry.skippedSso, 2);
  assert.equal(dry.skippedNonBcrypt, 1);
  assert.equal(dry.skippedNonEmail, 1);
  assert.equal(dry.emailConflicts, 1);
  assert.equal(dry.banned, 1);
  assert.equal(await prisma.user.count(), 3);
  assert.equal(await prisma.account.count(), 0);

  const real = await importAuthUsers({ schema });
  assert.equal(real.created, 2);
  assert.equal(real.updated, 2);
  assert.equal(await prisma.user.count(), 5);
  assert.equal(await prisma.account.count(), 4);
  assert.equal(await prisma.session.count(), 0);

  const imported = await prisma.user.findUniqueOrThrow({
    where: { id: ids.imported },
  });
  assert.equal(imported.email, "import@bc.gs");
  assert.equal(imported.emailVerified, true);
  assert.equal(imported.displayName, "Imported");
  assert.equal(imported.role, "admin");
  const credential = await prisma.account.findUniqueOrThrow({
    where: {
      providerId_accountId: { providerId: "credential", accountId: ids.imported },
    },
  });
  assert.equal(credential.password, GO_HASH);
  assert.equal(
    await verifyPassword({ password: GO_PASSWORD, hash: credential.password ?? "" }),
    true,
  );

  const kept = await prisma.user.findUniqueOrThrow({ where: { id: ids.kept } });
  assert.equal(kept.displayName, "Kept");
  assert.equal(kept.role, "user");
  const filled = await prisma.user.findUniqueOrThrow({
    where: { id: ids.filled },
  });
  assert.equal(filled.displayName, "Filled In");
  assert.equal(
    await prisma.user.findUnique({ where: { id: ids.clash } }),
    null,
  );

  const again = await importAuthUsers({ schema });
  assert.equal(again.created, 0);
  assert.equal(again.updated, 4);
  assert.equal(await prisma.account.count(), 4);

  const signIn = await post("/sign-in/email", {
    email: "import@bc.gs",
    password: GO_PASSWORD,
  }, "en");
  assert.equal(signIn.status, 200);
  const signedIn = (await signIn.json()) as { user?: { email?: string } };
  assert.equal(signedIn.user?.email, "import@bc.gs");

  assert.ok(await adminForUserId(ids.imported));
  assert.equal(await adminForUserId(ids.banned), null);
});

test("duplicate emails in the dump abort before writes", async () => {
  await resetDb();
  const schema = "auth_import_dup";
  await installAuthSchema(schema);
  for (const id of [
    "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  ]) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "${schema}".users
        (id, email, encrypted_password, email_confirmed_at, is_anonymous, is_sso_user)
       VALUES ($1::uuid, 'same@bc.gs', $2, now(), false, false)`,
      id,
      GO_HASH,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "${schema}".identities (id, user_id, provider)
       VALUES (gen_random_uuid(), $1::uuid, 'email')`,
      id,
    );
  }

  await assert.rejects(
    () => importAuthUsers({ schema }),
    (error: unknown) => error instanceof DuplicateAuthEmailError,
  );
  assert.equal(await prisma.user.count(), 0);
});

test("confirm and reset mail works in en, zh, and th", async () => {
  await resetDb();
  const locales = [
    { locale: "en", confirm: "Confirm your email", reset: "Reset your password" },
    { locale: "zh", confirm: "确认你的邮箱", reset: "重置你的密码" },
    { locale: "th", confirm: "ยืนยันอีเมลของคุณ", reset: "รีเซ็ตรหัสผ่าน" },
  ] as const;

  for (const item of locales) {
    await clearMail();
    const email = `${item.locale}-user@bc.gs`;
    const password = `secret-${item.locale}-1`;
    const signup = await post(
      "/sign-up/email",
      {
        name: `User ${item.locale}`,
        email,
        password,
        callbackURL: `${ORIGIN}/${item.locale}/login`,
      },
      item.locale,
    );
    assert.equal(signup.status, 200);
    const created = (await signup.json()) as { token?: string | null };
    assert.equal(created.token ?? null, null);

    const confirm = await waitForMail(email);
    assert.equal(confirm.subject, item.confirm);
    assert.equal(confirm.from, "register@bc.gs");
    const confirmLink = mailLink(confirm.html, "/api/auth/verify-email");
    const verified = await auth.handler(new Request(confirmLink));
    assert.ok(verified.status < 400);
    const row = await prisma.user.findUniqueOrThrow({ where: { email } });
    assert.equal(row.emailVerified, true);

    const blocked = await post("/sign-in/email", {
      email: `nobody-${item.locale}@bc.gs`,
      password,
    }, item.locale);
    assert.equal(blocked.status, 401);

    const login = await post("/sign-in/email", { email, password }, item.locale);
    assert.equal(login.status, 200);

    await clearMail();
    const forgot = await post(
      "/request-password-reset",
      { email, redirectTo: `${ORIGIN}/${item.locale}/reset-password` },
      item.locale,
    );
    assert.equal(forgot.status, 200);
    const reset = await waitForMail(email);
    assert.equal(reset.subject, item.reset);
    assert.equal(reset.from, "recovery@bc.gs");
    const resetLink = mailLink(reset.html, `/${item.locale}/reset-password?token=`);
    const token = new URL(resetLink).searchParams.get("token");
    assert.ok(token);

    const changed = await post(
      "/reset-password",
      { newPassword: `${password}-new`, token },
      item.locale,
    );
    assert.equal(changed.status, 200);
    const oldLogin = await post("/sign-in/email", { email, password }, item.locale);
    assert.equal(oldLogin.status, 401);
    const newLogin = await post(
      "/sign-in/email",
      { email, password: `${password}-new` },
      item.locale,
    );
    assert.equal(newLogin.status, 200);

    if (item.locale === "en") {
      const cookie = cookieHeader(newLogin);
      const other = await post(
        "/sign-in/email",
        { email, password: `${password}-new` },
        item.locale,
      );
      assert.equal(other.status, 200);
      assert.equal(await prisma.session.count({ where: { userId: row.id } }), 2);
      const rotated = await post(
        "/change-password",
        {
          currentPassword: `${password}-new`,
          newPassword: `${password}-desk`,
          revokeOtherSessions: true,
        },
        item.locale,
        cookie,
      );
      assert.equal(rotated.status, 200);
      assert.equal(await prisma.session.count({ where: { userId: row.id } }), 1);
      const signedOut = await post("/sign-out", {}, item.locale, cookieHeader(rotated));
      assert.equal(signedOut.status, 200);
      assert.equal(await prisma.session.count({ where: { userId: row.id } }), 0);

      const pending = await post(
        "/sign-up/email",
        {
          name: "Pending User",
          email: "pending@bc.gs",
          password: "pending-secret",
          callbackURL: `${ORIGIN}/en/login`,
        },
        "en",
      );
      assert.equal(pending.status, 200);
      await waitForMail("pending@bc.gs");
      await clearMail();
      const sent = await post(
        "/send-verification-email",
        { email: "pending@bc.gs", callbackURL: `${ORIGIN}/en/login` },
        "en",
      );
      assert.equal(sent.status, 200);
      const second = await waitForMail("pending@bc.gs");
      assert.equal(second.subject, item.confirm);
      assert.equal(second.from, "register@bc.gs");
    }
  }
});
