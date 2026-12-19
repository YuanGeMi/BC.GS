# BCGS-NOSUPA-1 — Remove Supabase Auth, Storage, and Postgres

**Recommendation.** Replace Auth with [better-auth](https://www.better-auth.com/docs/authentication/email-password) on the existing Prisma `User` row, verifying the imported bcrypt hashes with `bcryptjs`. Serve the three public buckets from a disk volume on the VPS through Nginx. Restore `public` with Prisma, then copy `auth.users` / `auth.identities` in a one-off import. Keep every `User.id`. Users sign in again with the same password. Existing reset and confirmation links die at cutover.

**Scope.** Read-only inspection of this checkout. No Supabase or Vercel API was called, and no production dump was opened. Dashboard Auth settings (confirm-email toggle, password rules, the live mail templates) are not visible from the repo. The bot is a separate repository; this report only covers what BC.GS stores for it.

## 1. Supabase Auth

Auth is email and password only. There is no OAuth, magic link, phone, or MFA call in the app. The profile row lives in Prisma. The password, the confirmation flag, and the session live in Supabase Auth.

`public."User".id` is the Auth user id stored as text. Nothing in `prisma/migrations/` adds a foreign key to `auth.users`. The link is the comment on `User.id` in `prisma/schema.prisma` and the upsert in `lib/auth/profile.ts`, which writes `id: user.id`. `passwordHash` was required in `prisma/migrations/20260903160000_add_users/migration.sql` and made optional in `prisma/migrations/20260904220000_make_password_hash_optional/migration.sql` so Auth could own the password. No runtime file reads or writes `passwordHash`.

There is no database trigger that creates a `User` row. The app creates it:

| When | What runs |
| --- | --- |
| Signup returns a session (confirm-email off) | `ensureUserProfile` in `lib/auth/actions.ts` before the redirect |
| Signup returns no session (confirm-email on) | Profile is created later, in `after()` on `app/auth/callback/route.ts` |
| Login | `ensureUserProfile`, then `syncAuthRoleClaim`, then `refreshSession` |
| Email callback, not a recovery | `after()` calls `ensureUserProfile` and `syncAuthRoleClaim` |
| Review submit, and admin gate if the row is missing | `ensureUserProfile` from `lib/reviews/actions.ts` and `lib/auth/require-admin.ts` |

`ensureUserProfile` upserts `id`, lowercased `email`, and `displayName`. It never writes `role`, so login cannot demote an admin. `displayName` comes from the signup form or from `user_metadata.display_name` via `displayNameFromAuthMetadata` in `lib/reviews/display-name.ts`. Signup sends that name in `options.data` (`lib/auth/actions.ts`).

### Signup, confirm, resend

`signup` in `lib/auth/actions.ts` calls `supabase.auth.signUp` with the email, password, `display_name`, and `emailRedirectTo` from `emailCallbackUrl` in `lib/auth/origin.ts`:

`{NEXT_PUBLIC_SITE_URL}/auth/callback?next={path}`

Minimum password length is 8 (`lib/auth/validation.ts`). The UI is `app/[locale]/(site)/signup/page.tsx`.

If Auth returns a session, the profile is written and the user is redirected. If it does not, the form returns `checkEmail: true`. That is the confirm-email path. `resendConfirmation` (same file, used by `components/auth/login-form.tsx`) calls `auth.resend({ type: "signup" })` with a redirect to `/{locale}` only, so a resent link drops the original `next` path.

The confirmation message checked in at `emails/supabase-templates/confirm-signup.html` is English and uses GoTrue's `{{ .ConfirmationURL }}`. Supabase sends the mail. The app does not.

`app/auth/callback/route.ts` calls `completeEmailCallback` in `lib/auth/complete-email-callback.ts`. A `code` query param is exchanged with `exchangeCodeForSession` (PKCE). A `token_hash` is verified with `verifyOtp`. The route then redirects to `next`, or to `/{locale}/reset-password` when the link is a recovery. Session cookies are set on that redirect. For a normal confirmation, `after()` writes the profile and the role claim. `proxy.ts` does not run on `/auth/*` (the matcher excludes `auth`), so this route is what establishes the session.

### Login and logout

`login` in `lib/auth/actions.ts` calls `signInWithPassword`. `lib/auth/errors.ts` maps `invalid_credentials`, `email_not_confirmed`, `user_already_exists`, `weak_password`, `over_email_send_rate_limit`, and `same_password`. The page is `app/[locale]/(site)/login/page.tsx`.

After a successful login the code loads `User.role` and writes it into Auth `app_metadata.role` through the service-role client (`lib/auth/role-claim.ts`: `getUserById`, then `updateUserById` when the claim differs). It then calls `refreshSession` so the new JWT is stored in the cookie.

Logout is two steps. `logout` in `lib/auth/actions.ts` calls `auth.signOut()` and redirects to `/{locale}`. `logoutEverywhere` in `lib/auth/logout-everywhere.ts` first calls `signOut()` on the browser client, then the server action. It is used from `components/auth-status.tsx`, `components/account-menu.tsx`, and `components/admin/admin-shell.tsx`.

### Password reset and password change

`requestPasswordReset` (`app/[locale]/(site)/forgot-password/page.tsx`) sets the `reset-locale` cookie and calls `resetPasswordForEmail(email)` with no `redirectTo`. GoTrue therefore uses the project Site URL. The checked-in template `emails/supabase-templates/reset-password.html` does not use `{{ .ConfirmationURL }}`. It hardcodes:

`https://www.bc.gs/auth/reset?token_hash={{ .TokenHash }}&type=recovery`

`app/auth/reset/route.ts` (`runtime = "nodejs"`) reads `reset-locale`, requires `type=recovery`, calls `verifyOtp({ type: "recovery", token_hash })`, sets the session cookies, redirects to `/{locale}/reset-password`, and clears the cookie. `lib/auth/reset-locale-cookie.ts` defines that cookie: name `reset-locale`, httpOnly, SameSite=Lax, Secure in production, path `/`, max age 15 minutes.

`updatePassword` in `lib/auth/actions.ts` requires `getUser()`, then `updateUser({ password })`, then `signOut()`. The form is `components/auth/reset-password-form.tsx`. On success it signs the browser client out again and sends the user to `/login?reset=ok`.

`components/auth/password-recovery-listener.tsx` is mounted from `app/[locale]/layout.tsx`. It watches the URL hash and `type=recovery`, stores `bcgs-password-recovery` in `sessionStorage` (`lib/auth/recovery-flag.ts`), and sends the browser to `/reset-password` if a recovery session exists. That covers the default Supabase hash redirect. The checked-in template uses `/auth/reset` instead.

`changeOwnPassword` in `lib/auth/change-password.ts` (forms in `components/auth/change-password-form.tsx` and `components/admin/change-password-form.tsx`) does not use the session to check the old password. It signs in on a throwaway client (`persistSession: false`) with `signInWithPassword`, updates the password there, signs that client out locally, then `signOut({ scope: "others" })` on the real session. The account pages are `app/[locale]/(site)/account/page.tsx` and `app/[locale]/admin/account/page.tsx`.

### Session refresh in `proxy.ts`

`proxy.ts` runs next-intl, sets `x-pathname`, then `applySupabaseSession` in `lib/supabase/proxy.ts`. That builds a server client and calls `auth.getClaims()`. The comment in that file says this refreshes the session and prefers local JWT verification over `getUser` when the project uses asymmetric keys. Cookie writes go through `setAll` onto the response. If `NEXT_PUBLIC_SUPABASE_URL` or `NEXT_PUBLIC_SUPABASE_ANON_KEY` is missing, the proxy skips Auth and still returns the intl response.

The matcher excludes `api`, `trpc`, `_next`, `_vercel`, `auth`, and any path with a dot. `/auth/callback` and `/auth/reset` set cookies themselves.

### Who is logged in, and who is an admin

| Check | File | Auth call | Role source |
| --- | --- | --- | --- |
| Per-request identity | `lib/auth/session.ts` `getAuthUser` | `getClaims()` | `app_metadata.role` via `parseAuthRole` |
| Sensitive mutations | `getVerifiedAuthUser` | `getUser()` (Auth server) | same claim, then the caller loads Prisma |
| Desk pages | `lib/auth/require-admin.ts` `requireAdmin` | `getAuthUser` | If the claim is `admin`, allow with no database read. Otherwise load `User` and 404 unless `role` is `admin`. |
| Destructive actions | `requireVerifiedAdmin` | `getVerifiedAuthUser` | Always `User.role` |
| Claim backfill | `lib/auth/align-role.ts` | `refreshSession` after `syncAuthRoleClaim` | Prisma, only when the JWT has no role |
| Role edit | `lib/admin/users.ts` `setUserRole` | service-role `updateUserById` | Prisma is updated first. A failed claim sync is logged and does not roll back. |

`requireAdmin` is the gate for admin pages (`app/[locale]/admin/layout.tsx` and the pages under it) and for read actions. `requireVerifiedAdmin` is used by the mutating admin modules under `lib/admin/` (casinos, bonuses, categories, catalogs, reviews, complaints, users, telegram welcome, rankings, bot avatar).

`components/admin/admin-shell.tsx` calls `alignSessionRoleClaim` once on mount because a Server Component cannot persist refreshed cookies. Until that refresh, an admin whose JWT has no `role` claim falls through to the Prisma lookup. A demoted admin whose JWT still says `admin` still passes `requireAdmin` until the token refreshes. `requireVerifiedAdmin` does not have that window.

The browser session mirror is `components/auth/auth-session-provider.tsx` (`getUser` and `onAuthStateChange`), consumed by `components/auth-status.tsx`. `components/reviews/write-review.tsx` uses `onAuthStateChange` only to reload the review gate. Review authorization itself is `getAuthUser` in `lib/reviews/actions.ts`.

### Cookies and clients

Clients:

| Client | File | Key |
| --- | --- | --- |
| Browser | `lib/supabase/client.ts` | anon |
| Server Components and actions | `lib/supabase/server.ts` | anon, Next cookies. `setAll` is swallowed when cookies cannot be written; the proxy is expected to refresh them. |
| Callback and reset | `lib/auth/complete-email-callback.ts`, `app/auth/reset/route.ts` | anon, cookies set on the redirect |
| Service role | `lib/supabase/admin.ts` | `SUPABASE_SERVICE_ROLE_KEY`, `persistSession: false`. Used for `app_metadata` and every Storage write. |
| Password check | `lib/auth/change-password.ts` | anon, no cookie persistence |

This repo does not pass custom cookie options. At the locked `@supabase/ssr` 0.7.0 and `@supabase/supabase-js` 2.99.0, the session cookie name is `sb-<project-ref>-auth-token`, where `<project-ref>` is the first label of `NEXT_PUBLIC_SUPABASE_URL`. Large sessions are split into `sb-<project-ref>-auth-token.0`, `.1`, and so on. PKCE also sets `sb-<project-ref>-auth-token-code-verifier`. Those cookies are Path=`/`, SameSite=`Lax`, and not HttpOnly, because the browser client reads them. The project ref is not in the repo.

The only Auth cookie this app names itself is `reset-locale`. `bcgs-password-recovery` is `sessionStorage`, not a cookie.

Env names: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` (`.env.example`).

## 2. `auth.users` fields to migrate

Supabase Auth stores the password hash in `auth.users.encrypted_password`. The column name is historical. [Supabase's password-security guide](https://supabase.com/docs/guides/auth/password-security) says the value is a bcrypt hash, not reversible encryption. Current GoTrue generates that hash with `golang.org/x/crypto/bcrypt` at `bcrypt.DefaultCost` (10), which produces a 60-character `$2a$10$...` string. The generator is `GenerateFromPassword` in [`internal/crypto/password.go`](https://github.com/supabase/auth/blob/master/internal/crypto/password.go). The same function only emits bcrypt. `CompareHashAndPassword` in that file also accepts `$argon2` and `$fbscrypt` (Firebase scrypt) for passwords that were imported into GoTrue.

`bcryptjs` and the native Node `bcrypt` package both verify `$2a$` hashes. Go and those libraries both ignore password bytes past 72, so that limit matches. Use `bcryptjs` in the Docker image so the container does not need a native build. On the dump, before cutover, count `encrypted_password` by prefix. Rows that are `$2a$`, `$2b$`, or `$2y$` can be checked with `bcryptjs.compare`. Rows that start with `$argon2` or `$fbscrypt` cannot. An empty hash means the user has no password. This checkout never calls OAuth, so a non-bcrypt row would be an import that is not visible here. Prove one known account on a staging copy: create it on the current site, copy that one hash, and `compare` it. This investigation did not see a production hash.

Copy these columns. Keep `id` unchanged, because reviews, complaints, and the `createdBy` / `updatedBy` foreign keys point at `User.id`.

| Source | Use |
| --- | --- |
| `auth.users.id` | `User.id` (uuid as text). Do not generate a new id. |
| `email` | `User.email`, lowercased. The column is unique. Stop if two Auth rows fold to the same address. |
| `encrypted_password` | The bcrypt string, into the credential password field (see section 3). Skip empty hashes. |
| `email_confirmed_at` | Confirmed or not. Null means the person cannot log in until they use a new confirmation link. |
| `raw_user_meta_data` | `display_name` fills `User.displayName` only when the profile name is empty. Signup writes this key. |
| `raw_app_meta_data.role` | Only when the `User` row is missing. If the row exists, `User.role` wins. The app treats Prisma as the source of truth (`lib/auth/profile.ts`, `lib/admin/users.ts`). Accept only `user` or `admin`. |
| `created_at` | `User.createdAt` when inserting a missing profile. Leave an existing timestamp alone. |
| `banned_until` | If it is in the future, do not let the account sign in. The app has no ban flag today. |
| `deleted_at`, `is_anonymous`, `is_sso_user` | Skip the row for password import. |
| `auth.identities.provider`, `provider_id`, `identity_data`, `user_id` | Expect provider `email`. `identity_data` carries `sub`, `email`, and `email_verified`. Use `email_confirmed_at` if that flag disagrees. Any other provider is a user without a usable bcrypt password. |

Do not copy `confirmation_token`, `recovery_token`, email-change tokens, `aud`, or the Auth `role` string (`authenticated`). Those tokens are GoTrue hashes and the links point at Supabase. Do not copy `auth.sessions` or refresh tokens. They were not part of the requested dump, and the cookie names will not exist on the new host. Everyone signs in again. In-flight confirmation and reset links stop working.

Also insert a `User` for an Auth user who never got a profile (they confirmed after a crash, or `after()` was killed). A `User` with no Auth row can stay for foreign keys, but they have no password until a reset.

Phone columns are unused by this app.

## 3. Replacement Auth

| Option | Fit for this app |
| --- | --- |
| Auth.js credentials | Verifies a bcrypt hash in `authorize`. Email confirmation, reset tokens, and the mailer are custom. JWT sessions would recreate the stale `app_metadata.role` window. Database sessions are the useful mode, and then Auth.js is a thin layer around tables we would own anyway. Next.js 16 uses `proxy.ts`; Auth.js still documents `middleware.ts`. |
| better-auth | Email and password, confirmation, reset, and `changePassword({ revokeOtherSessions: true })` are built in. `emailAndPassword.password.hash` / `verify` replace the default scrypt. Sessions are rows plus an httpOnly cookie. The Next 16 proxy still needs an adapter: read the session in `proxy.ts` and forward `Set-Cookie`. |
| Lucia-style sessions | A `Session` table and a one-time token table, `bcryptjs`, and nodemailer, with no Auth framework. The Lucia package itself is retired, so this means writing that code. It is the most code and the easiest place to get token expiry wrong. The current UI can stay. |

**Use better-auth.** Point it at the existing `User` model. Map its `name` field to `displayName`. Add `emailVerified` (boolean is enough; set it from `email_confirmed_at is not null`). Keep `role` on `User`. Store the password on better-auth's credential `account` row (`providerId: "credential"`), copied from `encrypted_password`. Set both `hash` and `verify` to `bcryptjs` at cost 10 so new passwords stay in the same format as the imported ones. The library's default scrypt would reject every imported hash.

Configure `minPasswordLength: 8` and `requireEmailVerification: true`, matching `MIN_PASSWORD_LENGTH` and the `email_not_confirmed` branch. `sendVerificationEmail` and `sendResetPassword` send mail. They receive the user and the URL at send time, and the server actions already know the locale (`en`, `zh`, `th`).

| Piece | How |
| --- | --- |
| Password | Import the bcrypt string. `bcryptjs.compare` on login. New hashes are `bcryptjs` cost 10. |
| Confirmation | Users with `email_confirmed_at` are already verified. Everyone else stays locked out until they open a new link. Old Supabase links are not valid. |
| Reset | better-auth's verification row. Link to `/{locale}/reset-password` with the token. `revokeSessionsOnPasswordReset: true`. After a reset, the person signs in, which is what `updatePassword` does today by calling `signOut()`. |
| Password change | `changePassword` with the current password and `revokeOtherSessions: true`, matching `signOut({ scope: "others" })`. |
| Sessions | Database session. httpOnly, Secure, SameSite=Lax, Path=`/`. `proxy.ts` refreshes it instead of `getClaims()`. Drop `sb-*` cookies. A deploy signs everyone out once. |
| Role | Read `User.role` in `requireAdmin` and `requireVerifiedAdmin`. Delete `lib/auth/role-claim.ts`, `align-role.ts`, and the service-role client. Demotion applies on the next request because the role is not cached in the cookie. The admin shell no longer needs a claim refresh. |
| Profile | Keep `ensureUserProfile` as a write of `displayName` at signup. The id is the same `User.id`. |
| Mail | nodemailer. Host and port come from env. The only checked-in target is `mail.bc.gs` port 465, implicit TLS, in `smtp-test.mjs`. That file is not imported, and nodemailer is not a dependency yet. Confirm the host with the client. Read the password from env. Do not copy the password that is hard-coded in `smtp-test.mjs`. |
| From addresses | `register@bc.gs` for confirmation and resend. `recovery@bc.gs` for reset. `notify@bc.gs` has no call site. Complaint notices go out through `CaseNotificationOutbox` and the bot, not email. Leave `notify@` unused until a message exists. |
| Templates | Start from `emails/supabase-templates/confirm-signup.html` and `reset-password.html`. Replace the GoTrue variables with the new URL. Add `zh` and `th`. The UI is already translated; the mail is English only. The `reset-locale` cookie exists because Supabase's link had no locale. The new sender knows the locale, so that cookie can go away. |

Remove `@supabase/ssr` and `@supabase/supabase-js` once Storage is gone too. Remove `NEXT_PUBLIC_SUPABASE_*` and `SUPABASE_SERVICE_ROLE_KEY`.

## 4. Supabase Storage

All three buckets are public. Uploads use the service role or a signed URL. The browser never uses a user JWT for Storage. SQL for the buckets is manual, under `supabase/`, and is not a Prisma migration.

| Bucket | SQL | App limit | Bucket limit | MIME | Object path |
| --- | --- | --- | --- | --- | --- |
| `casino-logos` | `supabase/casino-logos-bucket.sql` | 2 MiB (`CASINO_LOGO_MAX_BYTES`) | 2097152 | png, jpeg, webp, svg | `{folder}/logo.{ext}`. `folder` is 1–64 of `[A-Za-z0-9_-]` (`sanitizeLogoFolder`) |
| `site-branding` | `supabase/site-branding-bucket.sql` | 2 MiB | 2097152 | png, jpeg, webp, svg. Favicon rejects svg in the app (`isFaviconMime`) | `logo.{ext}`, `og.{ext}`, `favicon.{ext}` |
| `telegram-media` | `supabase/telegram-media-bucket.sql` | 5 MiB for jpeg/png/webp, 20 MiB for gif/mp4 (`lib/telegram-welcome.ts`). Avatar 10 MiB jpeg (`lib/telegram-bot-avatar.ts`) | 20971520. Allowed MIME includes jpeg, png, webp, gif, mp4 | same | `welcome/{locale}-{id}.{ext}`, `rankings/{locale}/{id}.{ext}`, `avatar/{id}.jpg` |

Public read policies are `SELECT` for `public` on `storage.objects` where `bucket_id` matches. There is no insert policy. The service role bypasses RLS. The SQL says so.

### Who uploads

| Flow | Path | How |
| --- | --- | --- |
| Casino logo | `lib/admin/casino-logo.ts`, form `components/admin/casino-editor.tsx` | Server Action. `requireVerifiedAdmin`. Service-role `upload` with `upsert: true` and `cacheControl: 3600`. |
| Logo, OG, favicon | `lib/admin/site-assets.ts`, form `components/admin/site-settings-form.tsx` | Server Action. Lists the bucket root, deletes other extensions for that kind, then uploads. |
| Welcome media | `lib/admin/telegram-welcome.ts`, `components/admin/telegram-welcome-form.tsx` | `prepareTelegramMediaUpload` returns a signed token. The browser calls `uploadToSignedUrl` with the anon client. `finalizeTelegramMediaUpload` lists the object and checks MIME, extension, and size. |
| Rankings media | `lib/admin/telegram-rankings.ts`, `components/admin/telegram-rankings-form.tsx` | Same signed upload. Finalize also `fetch`es the public URL with `Range: bytes=0-31` and sniffs the bytes (`readFileHead`, 5s). |
| Bot avatar | `lib/admin/bot-avatar.ts`, `components/admin/bot-avatar-form.tsx` | Signed upload of a jpeg. The server `download`s the object, checks the bytes and dimensions, calls Telegram `setMyProfilePhoto` (`lib/admin/telegram-bot-avatar.ts`), then stores the URL. |

`next.config.ts` sets `serverActions.bodySizeLimit` to `3mb`. Logo and branding files are at most 2 MiB, so they fit in the action. Welcome, rankings, and avatar files are larger, which is why they go browser-to-Storage with a signed URL.

Cache buster: logo and branding URLs are `{publicUrl}?v={timestamp}`. Telegram URLs have no query string.

### What is stored in the database

The database stores the full HTTPS URL, not a bare path.

| Column or key | Shape |
| --- | --- |
| `Casino.logoUrl` | Public URL plus `?v=`. Also accepts a hand-typed value (`lib/admin/casino-input.ts`). |
| `SiteSetting` `logo_url`, `og_image_url`, `favicon_url` | Same. Keys are in `lib/site.ts`. `parseLogoUrl` in `lib/admin/static-page-input.ts` allows any `https:` URL or a root-relative path. Defaults are `/brand/logo-mark-bc.png`, `/brand/og.png`, and `/icon.png`. |
| `SiteSetting` `telegram_welcome_en`, `telegram_welcome_zh`, `telegram_welcome_th` | JSON. `mediaUrl` must start with `{SUPABASE_URL}/storage/v1/object/public/telegram-media/welcome/` (`mediaPublicUrlPrefix` in `lib/admin/telegram-welcome.ts`). A URL that fails that check is treated as unset. |
| `telegram_rankings_en`, `telegram_rankings_zh`, `telegram_rankings_th` | JSON. Prefix is `.../telegram-media/rankings/{locale}/`. |
| `telegram_bot_avatar` | The avatar public URL. `storedAvatarUrl` rejects anything outside `.../telegram-media/avatar/`. |

`getPublicUrl` and the hand-built prefixes both produce:

`{NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/public/{bucket}/{path}`

`next.config.ts` allows the image optimizer to fetch that host only, path `/storage/v1/object/public/**`. The host comes from `NEXT_PUBLIC_SUPABASE_URL`. Consumers include `components/logo.tsx` (remote when the URL is `https:`), casino and bonus cards, the casino page, the compare tool, and the best-of list. Admin chrome uses a plain `<img>` for the logo.

Complaint evidence is not Storage. `Complaint.evidenceUrls` entries used by the admin route are `tg-file:<telegram file id>` (`lib/admin/complaint-evidence.ts`). The route downloads them from Telegram with `TELEGRAM_BOT_TOKEN`.

### Disk on the VPS, or R2

**Serve the files from a disk volume through Nginx.**

The objects are admin uploads: casino logos, three branding files, a few welcome and rankings files, and one avatar. Telegram's servers and the browser need a plain HTTPS GET. Nginx on the VPS already terminates TLS for the site. A public URL such as `https://www.bc.gs/media/telegram-media/welcome/...` is enough for the bot, and it supports the `Range` request the rankings finalize uses. Cloudflare R2 is the right move if a second app server has to upload to the same bucket. This cutover is one container and one disk, which matches the single-container plan. R2 would add an account and a second URL style without solving the dump problem: the files still have to be copied from the public URLs.

Migration, without the dashboard:

1. From the restored database, collect every `https://*.supabase.co/storage/v1/object/public/(casino-logos|site-branding|telegram-media)/...` value in `Casino.logoUrl` and in `SiteSetting`. Strip `?v=` to get the object key. Unreferenced objects are not in the dump and are not on the public pages. Skip them.
2. `curl` each URL onto the volume, preserving the path after the bucket name. Log any 404. A private object would fail this, and the checked-in SQL makes the buckets public.
3. Rewrite the stored strings to `https://www.bc.gs/media/{bucket}/{path}`. Keep or refresh `?v=` on logos and branding. Rewrite `mediaUrl` inside the welcome and rankings JSON. Do this in the same window as the file copy, before the bot sends another message.
4. Change the prefix checks in `lib/admin/telegram-welcome.ts`, `lib/admin/telegram-rankings.ts`, and `lib/admin/bot-avatar.ts` to the new origin. If they still expect `supabase.co`, the admin screen will treat a migrated URL as empty and a save can drop the media.
5. Point `images.remotePatterns` at the site host and `/media/**`, then remove the Supabase host. Absolute `https://www.bc.gs/media/...` is a remote URL to `next/image` even on this site. A root-relative `/media/...` would be read from `public/` inside the container, not from Nginx.
6. Mount the volume into the app container for writes and into Nginx for reads (`location /media/` with `alias`, cache headers, and Range enabled). Include the volume in the VPS backup.
7. Replace signed browser uploads with one authenticated route that streams to disk. Keep the 20 MiB welcome/rankings files out of the 3mb Server Action. Set the Nginx body limit for that route to at least 21 MB. Logo and branding can stay as Server Actions writing to the volume. Delete replaced branding extensions and unused welcome/rankings/avatar files the way the current code deletes them.

Do not run `supabase/*.sql` on the VPS. It inserts into `storage.buckets`.

## 5. Database on plain Postgres 17

The 25 Prisma migrations are ordinary Postgres: enums, `timestamp(3)`, text arrays, indexes, foreign keys inside `public`, and the check constraint `complaint_status_by_type` in `prisma/migrations/20261012140000_complaint_status_rules/migration.sql`. They do not create extensions, functions, triggers, RLS policies, or references to `auth` or `storage`. `prisma/migrations/migration_lock.toml` says `postgresql`. Postgres 17 can run this schema as written.

A Supabase `pg_dump --schema=public` can still fail on a clean server because the dump often contains `OWNER TO`, `GRANT` to `anon`, `authenticated`, and `service_role`, and sometimes `ENABLE ROW LEVEL SECURITY` or policies that call `auth.uid()`. Those roles and the `auth` schema will not exist. Extensions Supabase installs (`pgcrypto`, `uuid-ossp`, `pg_graphql`, `supabase_vault`, and others) live outside `public` in a typical project. This schema does not need them. If a restored statement mentions `auth.` or `storage.`, stop. That object is not in the repo.

`_prisma_migrations` is in `public` and will be in the dump.

Restore:

1. Create an empty Postgres 17 database and an owner role for the app. Do not create Supabase roles.
2. Run `prisma migrate deploy` from this repo so the schema and the migration history match the code. `DATABASE_URL` and `DIRECT_URL` can both be the direct host URL. The pooler split in `.env.example` is for Supabase. Use a direct URL for `migrate deploy` if a pooler is put in front later.
3. Load a data-only dump of `public` with `--no-owner` and triggers disabled. Exclude `_prisma_migrations` so the history from step 2 stays. If a row fails because the dump has a column the Prisma schema does not, that column was added outside this repo. Stop and diff.
4. Load `auth.users` and `auth.identities` into a temporary schema of plain tables. Run the import in section 2. Drop the temporary schema when the bcrypt check passes.
5. Leave `supabase/*.sql` unapplied.

Do not replay the Prisma migrations on top of a full schema dump that already has `_prisma_migrations`. Do not point the app at a database that still expects `auth.uid()`.

## 6. Telegram bot

The bot is not in this repo. Comments and writes here show what it shares.

It must keep using `public` on the same database, with the same `User.id` values. It does not need the `auth` schema. `User.passwordHash` is unused by this app. Adding `emailVerified` and session tables is safe for a Prisma client that does not select them. Renaming `User` or changing ids is not: `Complaint.userId`, `UserReview.userId`, and the created/updated-by foreign keys use those ids.

Tables the bot is coupled to:

| Data | Why it matters |
| --- | --- |
| `SiteSetting` `telegram_welcome_*` | JSON the bot reads (`lib/site.ts`: "read by the Telegram bot"). `mediaUrl` is a Supabase public URL. Telegram's servers fetch that URL (`lib/telegram-welcome.ts`). After cutover the URL has to answer on the new host before the next welcome is sent. |
| `SiteSetting` `telegram_rankings_*` | Same, for the rankings banner. |
| `SiteSetting` `telegram_bot_avatar` | Admin preview URL. The photo was already sent to Telegram with `setMyProfilePhoto`. The bot does not need this URL to keep its current photo. |
| `Complaint`, `CaseNotificationOutbox` | The site writes the outbox in the same transaction as a staff update (`prisma/schema.prisma`). The bot sends it. `evidenceUrls` are `tg-file:` ids, not Storage URLs. |
| `TelegramUserSetting` | Language per Telegram user. No Supabase URL. |

Point the bot's `DATABASE_URL` at the VPS in the same cutover as the site. Pause the bot during the final dump so it does not update outbox rows or language settings on the old database after the copy.

Welcome and rankings prefix checks are in this app, not in the bot. The bot will request whatever string is in the JSON. Rewrite the string and serve the file. No bot release is required for the URL change if the bot only GETs `mediaUrl`. Confirm that against the bot repo before the freeze. A bot that parses the host `supabase.co` would need a release.

## 7. Tickets and cutover

Do 2 before 3 and 4. 3 and 4 can proceed in parallel after 2. 5 needs a staging restore plus the new media host. 6 needs all of the others.

| Ticket | Size | Done when |
| --- | --- | --- |
| BCGS-NOSUPA-2 — Inventory a staging dump | S | `public` restores far enough to list users. Every `encrypted_password` is grouped by prefix. Identities are grouped by `provider`. Unconfirmed, banned, deleted, anonymous, and SSO rows are counted. A URL list for the three buckets is written. A known bcrypt hash passes `bcryptjs.compare`. Non-bcrypt rows are listed for a forced reset. |
| BCGS-NOSUPA-3 — Postgres 17 restore | M | `prisma migrate deploy` plus a data-only `public` load on the VPS. No Supabase roles, no `storage` SQL. Auth rows are imported without changing `User.id`. App and bot use the direct host URL. |
| BCGS-NOSUPA-4 — better-auth | L | Signup, confirm, resend, login, logout, reset, and change-password work in `en`, `zh`, and `th`. Mail goes out through nodemailer from `register@bc.gs` and `recovery@bc.gs`. Sessions are httpOnly and refreshed in `proxy.ts`. Admin checks read `User.role`. Imported users log in with their current password. `@supabase/ssr`, `@supabase/supabase-js`, and the Auth env vars are gone. |
| BCGS-NOSUPA-5 — Media volume | M | Nginx serves `/media/` from the volume, including Range. Logos and branding upload from the admin. Welcome, rankings, and avatar upload through a route that allows 20 MiB. Stored URLs and the prefix checks use the new host. `next/image` allows that host. A file from each bucket returns 200 on the public URL. |
| BCGS-NOSUPA-6 — Bot on the new database | S | The bot repo is confirmed to read `mediaUrl` as an opaque URL and to use only `public`. Its staging process runs against the restored database, sends or renders one welcome or rankings file from the new host, and still drains `CaseNotificationOutbox`. |
| BCGS-NOSUPA-7 — Cut over | M | Freeze, final copy, switch, and smoke pass. Supabase is unused. A dump and the media files are kept so the previous app image can be pointed back if smoke fails. |

Cutover:

1. Rehearse 2 through 6 on staging. Do not switch production until one real password works and one media URL loads from outside the VPS.
2. Freeze. Maintenance page. Stop admin uploads. Stop the bot worker. Stop the site from writing, or accept that anything written after the dump is lost.
3. Final `pg_dump` of `public` (data) and of `auth.users` / `auth.identities`. Final `curl` of the URLs in that dump onto the volume.
4. Load the dump, run the user import, rewrite URLs.
5. Deploy the app image that has no Supabase env. Set `DATABASE_URL`, `DIRECT_URL`, and the SMTP env. Mount the volume. Reload Nginx. Point the bot at the same database and start it.
6. Smoke: existing user logs in with the old password; an unconfirmed user does not; an admin opens the desk and a demoted user does not; one casino logo and one branding image render; one welcome or rankings URL returns 200 from outside; the bot process stays up and can see the outbox. Sessions from before the switch are gone. Ask anyone mid-reset to request a new link.
7. Keep the dump and the volume copy. Leave the old Supabase project unused until that backup is stored. Rollback is the previous image and the old database URL. Do not copy VPS writes back into Supabase.

## Plain summary

Supabase is the login system, the file host, and the Postgres host. The app database itself is ordinary Prisma SQL and can move to Postgres 17. Passwords are bcrypt hashes in `auth.users`, and Node can check them, so people keep their passwords and sign in again. Files are public URLs in the database. Copy those URLs onto a disk on the VPS and rewrite them to `https://www.bc.gs/media/...`. The bot keeps using the same tables and the same user ids, and it will fetch the new media URLs. Confirmation and reset emails move to the client's SMTP, from `register@bc.gs` and `recovery@bc.gs`.
