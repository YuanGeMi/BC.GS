# Self-host BC.GS with Docker

The `web` service runs Next.js on Ubuntu and publishes container port 3000 at `127.0.0.1:3200` for aaPanel Nginx. Auth is better-auth with database sessions. Uploaded files live on the media volume and Nginx serves them at `/media/`. Postgres stays on the hosted database until its cutover.

## Build and run

1. In the checkout, run `cp .env.example .env` and `chmod 600 .env`. Set the site URL, `MEDIA_PUBLIC_BASE` (for example `https://www.bc.gs/media`), and the database URL. Set `BETTER_AUTH_SECRET` (32+ characters). Set `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, and the register and recovery mailbox user/password pairs. Set the Telegram token if the admin Telegram features need it. Set `APP_VERSION` to the Git commit or release version you want the health response to show.
2. Create the media directory before the first start: `sudo mkdir -p /var/lib/bcgs/media && sudo chown 1000:1000 /var/lib/bcgs/media`. Compose binds the named volume `media` to that path and mounts it at `/app/media` (`MEDIA_DIR`). The container starts as root only long enough to make that directory writable by `node`, then the server runs as `node`.
3. Run `docker compose build web` with Docker Compose v2 and BuildKit. Compose passes `DATABASE_URL` and `BETTER_AUTH_SECRET` as BuildKit secrets, and `MEDIA_PUBLIC_BASE` as a build arg so `next/image` allows `https://www.bc.gs/media/**`. The build needs access to npm, Google Fonts and a database with the current schema. Auth templates are copied from `emails/auth`.
4. Run `docker compose up -d --wait web`. Compose supplies runtime settings from `.env` and mounts named volumes at `/app/.next/cache` and `/app/media`.
5. Run `curl -fsS http://127.0.0.1:3200/api/health`. Expect HTTP 200 with `ok: true` and the configured version, or `"unknown"` if no version was set. This checks the web process and is independent of database availability.

Changes to `NEXT_PUBLIC_*`, `MEDIA_PUBLIC_BASE`, or `BETTER_AUTH_SECRET` need a rebuild and container recreation. Runtime-only changes, including the SMTP settings, need container recreation. The web build and startup do not apply migrations. `DIRECT_URL` is for separately managed migration tooling.

If you switch the database used for prerendering, run `docker compose build --no-cache web` to force fresh reads. BuildKit does not invalidate cached steps when a secret value changes. [Docker build cache invalidation](https://docs.docker.com/build/cache/invalidation/#build-secrets)

## Auth users

Apply the better-auth migration to the target database before importing. Do that from the operator machine with `DATABASE_URL` and `DIRECT_URL` pointed at that database. Do not point those variables at Supabase while this branch is only under test.

Load `auth.users` and `auth.identities` from the Supabase dump into a schema named `auth_import` on the target database (the table and column names stay the same). Then, from this repo:

```sh
npx tsx scripts/import-auth-users.ts --schema=auth_import --dry-run
npx tsx scripts/import-auth-users.ts --schema=auth_import
```

The script keeps `User.id`, lowercases email, sets `emailVerified` from `email_confirmed_at`, fills an empty `displayName` from `raw_user_meta_data.display_name`, and stores the existing bcrypt hash on the credential account. It skips deleted, anonymous, SSO, and non-bcrypt rows. Running it again updates the same rows. Users sign in with their current password after the app cutover. Old confirmation and reset links stop working.

## Media files

`MEDIA_DIR` is `/app/media` inside the container. `MEDIA_PUBLIC_BASE` is the public prefix, `https://www.bc.gs/media`. Files keep the old layout: `{MEDIA_DIR}/{casino-logos|site-branding|telegram-media}/{path}`, served as `{MEDIA_PUBLIC_BASE}/{bucket}/{path}`.

Copy the public files onto the volume and rewrite stored URLs before switching traffic. Point `DATABASE_URL` at the database you are cutting over, and `MEDIA_DIR` at the host directory (`/var/lib/bcgs/media`) when you run the script on the host. A dry run downloads nothing to disk and writes nothing to the database. It does GET each public URL so it can count missing files. A missing file is logged and its stored URL is left unchanged, so a later run can retry it. A file that is already on disk is not downloaded again. `?v=` is kept.

```sh
MEDIA_DIR=/var/lib/bcgs/media MEDIA_PUBLIC_BASE=https://www.bc.gs/media \
  npx tsx scripts/migrate-media.ts --dry-run
MEDIA_DIR=/var/lib/bcgs/media MEDIA_PUBLIC_BASE=https://www.bc.gs/media \
  npx tsx scripts/migrate-media.ts
```

The script prints counts: `found`, `downloaded`, `alreadyPresent`, `notFound`, `rewritten`. Run it again after the real pass; `downloaded` and `rewritten` should be 0 for URLs that already moved. Do not apply the old bucket SQL on the VPS.

## aaPanel Nginx and Cloudflare

Add the proxy to the existing HTTPS server block for `bc.gs` and `www.bc.gs`. Use Cloudflare Full (strict) with a valid origin certificate so `$scheme` is HTTPS at Nginx.

```nginx
client_max_body_size 4m;

location /api/admin/media {
    client_max_body_size 21m;
    proxy_pass http://127.0.0.1:3200;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_request_buffering off;
}

location /media/ {
    alias /var/lib/bcgs/media/;
    add_header Cache-Control "public, max-age=3600";
}

location / {
    proxy_pass http://127.0.0.1:3200;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;
}
```

`/media/` is a file alias, so Nginx answers Range requests for video and GIF. Do not set `max_ranges 0`. The 21m limit covers the admin upload route (files up to 20 MiB). The rest of the site stays at 4m.

Keep the public hostname in both host headers for auth redirects and Server Actions. Respect the app's cache headers in Cloudflare, including `no-store` for the health endpoint. Check the proxy configuration with `nginx -t` before reloading. [Nginx proxy headers](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_set_header) · [Next.js self-hosting](https://nextjs.org/docs/app/guides/self-hosting)
