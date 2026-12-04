# Deploying PlayerHaat API on an Ubuntu VPS (Nginx + PM2)

Tested path: Ubuntu 22.04/24.04, 2 vCPU / 2 GB RAM is plenty for launch. Everything below is a plain
command you can read before running. The API is served at `https://playerhaat-api.tashanto.com`; replace the passwords.

> **What was verified, and what wasn't.** The PM2 config (cluster of 4 workers, `wait_ready`, graceful
> shutdown, zero-downtime `pm2 reload` under load), the production boot validation, the backup script and the
> migrations were all run for real. The **Nginx config and the Ubuntu steps were not** — Nginx isn't
> installed on the development machine, so run `sudo nginx -t` before reloading and read the first
> deploy over once.

## 1. Server basics

```bash
sudo apt update && sudo apt -y upgrade
sudo adduser --disabled-password --gecos "" playerhaat
sudo ufw allow OpenSSH && sudo ufw allow 'Nginx Full' && sudo ufw enable
```

Node 22 LTS, PostgreSQL, Nginx, certbot:

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt -y install nodejs postgresql nginx certbot python3-certbot-nginx
sudo npm i -g pm2 pnpm@12.3.4
```

## 2. PostgreSQL

```bash
sudo -u postgres psql <<'SQL'
CREATE USER playerhaat WITH PASSWORD 'CHANGE-ME-LONG-RANDOM';
CREATE DATABASE playerhaat OWNER playerhaat;
-- a runaway query must never be able to pin a connection forever
ALTER ROLE playerhaat SET statement_timeout = '15s';
ALTER ROLE playerhaat SET idle_in_transaction_session_timeout = '30s';
SQL
```

Postgres listens on localhost only by default — leave it that way. **Size the connection pool deliberately:** each
PM2 worker opens its own pool (`connection_limit` in `DATABASE_URL`; Prisma's default is 21). Keep the *total*
(`WEB_CONCURRENCY × connection_limit`) around 2–3× the database's CPU cores and far below `max_connections`
— in the load test, 4 workers × 21 connections was *slower* at the tail than a single process, while 4 × 6 nearly doubled
throughput (see `docs/PERFORMANCE.md`). The example `.env` uses 5 per worker (2 workers = 10 connections).

## 3. The app

```bash
sudo -iu playerhaat
git clone <your repo> /srv/playerhaat && cd /srv/playerhaat/server   # or rsync a build
cp .env.example .env && chmod 600 .env && nano .env
pnpm install --frozen-lockfile
pnpm prisma:generate
pnpm build
pnpm prisma:deploy
pnpm db:seed              # locations (full national dataset), sports, default config — idempotent
```

`.env` for production — the server **refuses to start** if any of these is wrong (that's deliberate):

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `DATABASE_URL` | `postgresql://playerhaat:…@localhost:5432/playerhaat?schema=public&connection_limit=5` |
| `JWT_ACCESS_SECRET` | `openssl rand -base64 48` (never the example value) |
| `CORS_ORIGINS` | your web origin(s), comma-separated |
| `SMTP_HOST` (+`SMTP_*`, `MAIL_FROM`) | your mail provider — required for verification and reset emails |
| `AUTH_PHONE_OTP_ENABLED` | `false` (default). Phone/SMS sign-in is off; the phone routes answer 404 `AUTH_METHOD_DISABLED`. Sign-in is email + password and Google. Not required: any SMS setting |
| `SMS_HTTP_URL_TEMPLATE` | only if you turn phone sign-in on later |
| `GOOGLE_CLIENT_IDS`, `APPLE_CLIENT_IDS` | OAuth client ids, or social sign-in answers 503 |
| `MEDIA_BASE_URL`, `MEDIA_API_KEY` | image storage on our media service (`mk_xxxx`; secret, server only, never in a client, log or git) |
| `STORAGE_PROVIDER` | optional: `tashanto` (default when the key is set) or `cloudinary` |
| `CLOUDINARY_*` | fallback image store only |
| `FIREBASE_SERVICE_ACCOUNT` | path to the service-account JSON (chmod 600), for push to the **app** (FCM) |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | website push (standard Web Push). Generate once with `npm run vapid:generate`; keep the private key secret and never change it later (it would orphan every subscription) |
| `PUBLIC_API_URL` | `https://playerhaat-api.tashanto.com` |

Create the first admin (there's no API for it, on purpose), after that person has registered in the app:

```bash
npm run admin:grant -- you@example.com
```

## 4. Run it under PM2

```bash
pm2 start ecosystem.config.cjs --env production
pm2 save
pm2 startup systemd          # run the command it prints (as root), once
pm2 install pm2-logrotate && pm2 set pm2-logrotate:max_size 20M && pm2 set pm2-logrotate:retain 14
curl -s localhost:4000/health/ready
```

* **Workers:** `WEB_CONCURRENCY=2` by default. Set it to your vCPU count in the shell that runs `pm2 start`.
* **Deploys with no downtime:** `git pull && pnpm install --frozen-lockfile && pnpm prisma:generate && pnpm build && pnpm prisma:deploy && pm2 reload playerhaat-api`.
  `reload` restarts workers one at a time and waits for each to report ready. Write migrations so the *old*
  code keeps working against the new schema (add columns/tables first, remove them in a later deploy).
* **Background jobs** (rating reminders, expiring stale requests, purging expired data, sweeping orphan uploads)
  run on worker 0 only; the reminder job also takes a Postgres advisory lock.
* **Logs:** one JSON line per request (with an `X-Request-Id`) in `logs/api.out.log`; pipe to your log service if you have one.

## 5. Nginx + TLS

```bash
sudo cp deploy/nginx/playerhaat-api.conf /etc/nginx/sites-available/playerhaat-api
# the file already names playerhaat-api.tashanto.com; only run this if you use a different domain:
# sudo sed -i 's/playerhaat-api.tashanto.com/YOUR.DOMAIN/g' /etc/nginx/sites-available/playerhaat-api
sudo certbot certonly --nginx -d YOUR.DOMAIN           # obtains the certificate (and sets up auto-renew)
sudo ln -s /etc/nginx/sites-available/playerhaat-api /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
curl -s https://YOUR.DOMAIN/health
```

The config gives you TLS 1.2/1.3 + HSTS, a shared-memory per-IP rate limit (exact across workers; the in-app
limits are per worker), a stricter limit on `/api/v1/auth/`, 6 MB uploads with long body timeouts, and the real
client IP forwarded (`TRUST_PROXY=1` is set by the PM2 production env).

### Deep links (`https://…/p/{id}`, `/r/{id}`)

Android App Links and iOS Universal Links need two files at `https://YOUR.DOMAIN/.well-known/`. Templates are in
`deploy/well-known/`: put your Play **app-signing SHA-256** in `assetlinks.json` and your **Apple Team ID** in
`apple-app-site-association`, then `sudo mkdir -p /var/www/playerhaat/.well-known && sudo cp deploy/well-known/* /var/www/playerhaat/.well-known/`.
(If the marketing website will own that domain, serve these from the website instead.)

## 6. Backups and monitoring

```bash
sudo mkdir -p /var/backups/playerhaat && sudo chown playerhaat: /var/backups/playerhaat
crontab -e   # as playerhaat:
15 2 * * *  cd /srv/playerhaat/server && set -a && . ./.env && set +a && ./deploy/backup-db.sh >> /var/log/playerhaat-backup.log 2>&1
```

The script writes a verified `pg_dump` (custom format), keeps 14 days, and prints how to restore. **Copy the
dumps off the server** (rclone/rsync to another provider) — a backup on the same disk isn't one. Do a
test restore once into a scratch database.

Point an uptime monitor at `https://YOUR.DOMAIN/health` (liveness, no DB). `/health/ready` checks the database
and is reachable from the box only.

## 7. Checklist before you announce

- [ ] `pm2 status` shows all workers online; `curl localhost:4000/health/ready` is `ok`
- [ ] HTTPS works, HTTP redirects, `sudo certbot renew --dry-run` passes
- [ ] Register by email, sign in with Google/Apple/phone from a real phone; push arrives; photo uploads
- [ ] `npm run admin:grant` done; the admin routes answer 200 for you and 403 for a normal user
- [ ] A backup ran and a restore into a scratch DB worked
- [ ] `DOCS_ENABLED` is unset/false (Swagger off) — or restricted in Nginx
- [ ] Flutter release build points at `https://YOUR.DOMAIN/api/v1`


## Domains and environments

| | Local | Release |
|---|---|---|
| API | `http://localhost:4000` (Android emulator: `http://10.0.2.2:4000`, handled by the app) | `https://playerhaat-api.tashanto.com` |
| Mobile app | `env/dev.json` → `API_BASE_URL=http://localhost:4000/api/v1` | `env/prod.json` → `API_BASE_URL=https://playerhaat-api.tashanto.com/api/v1` |
| Admin dashboard | served from any static host or `python3 -m http.server 3001`; `config.js` picks `localhost:4000` automatically | same files on a static host; `config.js` picks `playerhaat-api.tashanto.com` automatically |

* Add the dashboard's origin to `CORS_ORIGINS` on the server (mobile apps send no Origin and need nothing).
* Docs (`/docs`) are off in production unless `DOCS_ENABLED=true`.

## Taking payments (credits)

Credits are bought by mobile banking, checked by an admin — no gateway account is needed to start:

1. Put the numbers customers should send money to in `.env`: `PAYMENT_BKASH_NUMBER`, `PAYMENT_NAGAD_NUMBER`, `PAYMENT_ROCKET_NUMBER` (leave a method empty to hide it).
2. A customer picks a pack in the app, sends the amount, and submits the transaction id.
3. In the dashboard, an admin compares the transaction id and amount with the account statement and approves (credits are added, once) or rejects.
4. Nothing costs credits until an admin turns on `contact_credits_enabled` (pay-per-contact) and/or `boost_enabled` (paid boost) in app config, and sets the prices.

Manual mobile-banking transfers remain available when the receiving numbers are configured. For hosted checkout, follow the Superchat setup below.

### Superchat hosted credit purchases

- Create a PlayerHaat application and API key in the Superchat developer dashboard. Use a separate key and webhook signing secret for each environment. Keep both in the API host's secret store.
- Set `SUPERCHAT_API_KEY`, `SUPERCHAT_WEBHOOK_SECRET`, and `SUPERCHAT_RETURN_ORIGIN`. Register the return origin in Superchat. The wallet route is localized under `/bn/wallet` and `/en/wallet`.
- Register `POST https://api.playerhaat.com/api/v1/webhooks/superchat` for `payment.completed` and `payment.refunded`. The API confirms completed orders and records credit grants atomically. The scheduled reconciliation job checks pending purchases when webhook delivery fails.
- Web checkout is independent of the Flutter build. For native sandbox or other eligible distributions, set `HOSTED_CHECKOUT_ENABLED=true` in the Flutter build. Keep it off for store builds until applicable billing permissions and requirements are verified.
- Exercise checkout on a separate database with a test key. Production requires a live key and explicit `SUPERCHAT_ALLOW_LIVE=true`. Refunds appear under **Superchat refunds** in Admin Payments. Review any credits already used and handle customer settlement for BDT refunds.
- Set `APPLE_APP_ID_PREFIX` and `ANDROID_APP_SIGNING_SHA256` on the web host from the signed release identities. Verify both association URLs return JSON on the canonical host and exercise localized links on signed devices.
- Store media and SMTP credentials separately for development and production. Smoke-test new credentials before revoking shared credentials.

### Backup restore drill

Use the direct PostgreSQL connection or set `BACKUP_DATABASE_URL` explicitly. Schedule encrypted off-site copies under the backup service account. Periodically restore the latest off-site dump into a disposable empty database, verify representative rows and migrations, then record the age of the backup and time needed to restore. Keep the drill isolated from live applications and payments.
