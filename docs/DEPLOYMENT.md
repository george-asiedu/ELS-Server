# Deploying the API

| Branch    | Environment | Hosting                     |
|-----------|-------------|-----------------------------|
| `develop` | Development | Render                      |
| `main`    | Production  | Contabo VPS (EU), systemd   |

Every push runs **CI** (`.github/workflows/ci.yml`: lint, build). The deploy
workflow for that branch runs only if CI passes.

Production is two services on one server, behind Nginx, with Postgres and Redis
beside them: **`zuri-api`** answers requests, and **`zuri-worker`** does the
background work (the email, push and WhatsApp queues and the scheduled jobs).
The worker runs at a lower priority and answers no requests, so a busy job can
never make the website or the app slow.

## 1. Development: Render

1. In the Render service: **Settings → Branch:** `develop`, and turn
   **Auto-Deploy off** (the workflow deploys after CI).
2. **Settings → Deploy Hook:** copy the URL.
3. GitHub environment **development**: secret `RENDER_DEPLOY_HOOK_URL`.
4. Point the dev service at a **separate dev database** (not production's).

## 2. Production: Contabo VPS

The API runs on the same Contabo VPS as Nichelle (Ubuntu 24.04, 8 GB,
Germany), following the same design: no Docker, a systemd service behind
Nginx, releases built in GitHub Actions. Nichelle's setup already hardened the
server (SSH keys only, no root login, UFW 22/80/443, fail2ban, automatic
updates, swap) and installed Node 22, Redis, Nginx and Certbot. Zuri adds only:

| | |
|---|---|
| App user | `zuri` (runs the app; no login; can't change its code) |
| Services | `zuri-api` on `127.0.0.1:5060` (web only), `zuri-worker` (queues and scheduler, low priority, no port) |
| Nginx site | `api.zuristudios.com` → `127.0.0.1:5060`, HTTPS by Certbot |
| Database | The server's PostgreSQL (18 today) on loopback, database and role `zuri` |
| Redis | Nichelle's Redis, database `1`, so queues and keys never mix |
| Releases | `/srv/zuri-api/releases/*`, `current` symlink, 5 kept |
| Settings | `/etc/zuri/api.env` (root:zuri, 640), never inside a release |
| Backups | nightly at 02:30 UTC to `/var/backups/zuri` (14 days), encrypted to the owner's age key, then copied to the Neon database as an off-server restore copy, and to S3 if `BACKUP_BUCKET` is set |

Port 5060 and Postgres are never opened in UFW; Nginx is the only way in.

### One-time setup

1. **DNS:** `api.zuristudios.com` → an **A** record to the VPS IPv4.
2. **Copy the setup files and run them** (Local, from `ELS-Server`):
   ```bash
   scp -r deploy/server deploy@SERVER_IP:/tmp/zuri-setup
   ssh -t deploy@SERVER_IP 'sudo bash /tmp/zuri-setup/setup.sh'
   ```
   It creates the database with a random password and fills `DATABASE_URL`
   and `REDIS_URL` into `/etc/zuri/api.env`.
3. **HTTPS** (Server):
   `sudo certbot --nginx -d api.zuristudios.com --redirect -m YOU@EMAIL --agree-tos -n`
4. **Settings** (Server): `sudoedit /etc/zuri/api.env`. Fill every required
   empty value (JWT secret from `openssl rand -hex 48`, AWS media bucket, Plunk,
   `TOTP_ENCRYPTION_KEY`, `FIELD_ENCRYPTION_KEY` and
   `FIELD_BLIND_INDEX_KEY` (see **Encrypted fields** below), VAPID push keys,
   Turnstile). Check:
   `sudo grep -nE '^[A-Z_]+=$' /etc/zuri/api.env`; `BACKUP_BUCKET`, the
   `WHATSAPP_*` token and number id, and both `PAYSTACK_*` keys may stay empty.
   WhatsApp is optional; leaving either Paystack key empty disables all Paystack
   payment operations until both live keys are configured.
   Generate the VAPID keys once with `npx web-push generate-vapid-keys` and never
   regenerate them.
5. **Backups off the server:** create a **private** S3 bucket (not the media
   one, which CloudFront serves publicly), set `BACKUP_BUCKET`, and give the
   AWS keys in `api.env` `s3:PutObject` on it. Add a lifecycle rule to delete
   copies after 30 days. Test: `sudo systemctl start zuri-backup` then
   `journalctl -u zuri-backup`.

### Background work: queues and the worker

| Queue | Used for | Worker limits |
|---|---|---|
| `email` | every transactional email (retried with backoff) | 5 at a time |
| `push` | push notifications to devices | 4 at a time |
| `whatsapp` | WhatsApp booking messages | 2 at a time, at most 10 a second |
| scheduler | payment checks, reminders, sales, reports, storage clean-up | light jobs one each; **heavy jobs (reports, storage, review requests) one at a time**, in their own lane |

The two services get their role from `APP_ROLE` (`api` or `worker`; set in the
unit files, not in `api.env`). The worker unit runs with `Nice=10`, a low CPU
weight and idle disk priority, and is limited to 1 GB. Without Redis the API
sends emails and pushes itself, as before. Check it:
`systemctl status zuri-api zuri-worker`, `journalctl -u zuri-worker -f`; the
super admin's Jobs page shows each scheduled job.

### Move the database from Neon to this server

This is how Westend City Church did it, and the same scripts are here. Zuri's
production data lives on Neon until you do this.

1. **Keep the Neon URL.** Create `/etc/zuri/neon.env` (root only, `chmod 600`):
   `NEON_DATABASE_URL='postgresql://…neon.tech/…?sslmode=require'` (the direct URL, not `-pooler`).
2. **Deploy once** so the tables exist on the server's own Postgres (the deploy
   runs the migrations). Both databases must be on the same migrations.
3. **Copy the data** (it stops the app, takes a backup, copies the rows, compares
   the row counts, starts the app again; Neon is only read):
   `sudo zuri-import-from-neon`
4. **Point the app at the server's database**: `DATABASE_URL` in `/etc/zuri/api.env`
   is already the local one (setup.sh wrote it).

From then on Neon is the **off-server restore copy**: after every nightly backup,
`zuri-neon-copy` loads the newest dump into the Neon database in `neon.env`,
replacing it in one transaction (on any error Neon keeps yesterday's copy). It
refuses to run while the app still uses that Neon database, refuses to copy an
emptier database over a fuller one, and never fails the backup. Run it by hand:
`sudo zuri-neon-copy`; see the result: `journalctl -u zuri-backup -n 30`. Neon
must run the server's PostgreSQL version or newer (Neon console, Settings). To turn it off, delete
`/etc/zuri/neon.env`.

If the server is lost: point `DATABASE_URL` and the migration URL at the Neon
database on a new server, or `pg_dump` Neon onto it.

### Guest access and the security check

Guest bookings, guest orders and bill payments need two things, both set up
outside the code:

- **Cloudflare Turnstile** (free): create a widget at dash.cloudflare.com, then put
  `TURNSTILE_SECRET_KEY` in `/etc/zuri/api.env` and `VITE_TURNSTILE_SITE_KEY` in the
  website's build settings. In production the API refuses guest actions without a
  secret. (Cloudflare's test keys always pass: secret `1x0000000000000000000000000000000AA`,
  site key `1x00000000000000000000AA`.) It is also asked for on Mobile Money prompts.
- **The guest key** is made by the API and rotated from the super admin's Settings.
  Nothing to configure.
- `API_PUBLIC_URL` (default `https://api.zuristudios.com`) is where emails fetch the logo from.

### GitHub

A CI-only key, so it can be revoked alone (Local):

```bash
ssh-keygen -t ed25519 -f ~/.ssh/zuri-ci -N "" -C "github-actions@zuri-api"
ssh-copy-id -i ~/.ssh/zuri-ci.pub deploy@SERVER_IP
ssh-keyscan -t ed25519 SERVER_IP     # the host key line, for pinning
```

`ELS-Server` → Settings → Environments → `production` (deployment branch:
`main`):

| Kind | Name | Value |
|---|---|---|
| Variable | `API_URL` | `https://api.zuristudios.com` |
| Variable | `SSH_HOST` | the VPS IP |
| Variable | `SSH_USER` | `deploy` |
| Variable | `SSH_KNOWN_HOSTS` | the line `ssh-keyscan` printed |
| Secret | `SSH_PRIVATE_KEY` | the unencrypted private key in `~/.ssh/zuri-ci` (not `.pub`); preserve its actual line breaks |

Then delete `~/.ssh/zuri-ci` locally. The old Docker secrets (`VPS_*`,
`GHCR_PULL_TOKEN`) are no longer used.

### What a release does

`deploy-prod.yml` runs after CI passes on `main`: builds and packages the
release, uploads it, then `deploy/server/deploy.sh` installs dependencies,
backs up the database (`~deploy/zuri-predeploy`, 14 kept), runs
`prisma migrate deploy`, switches `current`, restarts and waits for
`/health`. If a later release doesn't come up, it switches back to the previous
release. The first release has no previous version to restore.

### Running it (Server, as deploy)

| To… | Run |
|---|---|
| see if it's running | `systemctl status zuri-api` |
| follow logs | `journalctl -u zuri-api -f` |
| restart after editing `api.env` | `sudo systemctl restart zuri-api` |
| list / roll back releases | `bash /srv/zuri-api/current/deploy/server/rollback.sh --list` (no flag: one back) |
| Nginx errors | `sudo tail -f /var/log/nginx/zuri-api.error.log` |
| database shell | `sudo -u postgres psql zuri` |

**Shared server:** Zuri and Nichelle share 8 GB. `zuri-api` is capped at
1.5 GB and Postgres is sized for the rest; watch `free -h`. If Nichelle's Redis
password is ever changed, update `REDIS_URL` in `/etc/zuri/api.env` too.

## 3. Database migrations

Schema changes are tracked as Prisma migrations in `prisma/migrations`
(checked: they match `schema.prisma` exactly). `prisma db push` is no longer
used.

- **Changing the schema:** edit `schema.prisma`, then `yarn migrate --name <change>`
  (runs `prisma migrate dev`: writes the migration and applies it to your dev
  database). Commit the migration folder with the code.
- **Releases:** the production workflow runs `prisma migrate deploy`.
- **Check:** `yarn migrate:status`.

**One-time, for databases created with `db push`** (the current dev/test
database): they have the tables but no record of the migrations. Mark the
existing ones as applied (this changes no data), then apply the new ones:

```bash
for m in 00000000000000_baseline 20260926175508_add_payment_attempts_and_ledger \
  20260926202605_add_refunds_and_reschedule 20260926213011_add_pending_reschedule_and_notice \
  20261007120000_add_scheduled_jobs 20261007130000_studio_landing_content \
  20261008090000_subscription_setup_fee 20261008120000_plan_prices_site_settings_billing_charges; do
  npx prisma migrate resolve --applied "$m"
done
yarn migrate:deploy   # applies 20261028120000_storefront_plan and everything newer
```

A brand-new database (like production's) needs only `yarn migrate:deploy`.

### Safe schema changes

Prisma has no "down" migrations, and each release runs the new schema before the
new code starts. So every migration must still work with the code before it:

- **Add first:** new tables and nullable (or defaulted) columns are always safe.
- **Remove later:** stop using a column in one release; drop it in a later one.
- **Rename or change a type in steps:** add the new column, copy, switch the
  code, then drop the old one.

### Backups and restore

- **Nightly:** `zuri-backup.timer` → `/var/backups/zuri` (14 days) and
  `BACKUP_BUCKET`. Check with `journalctl -u zuri-backup`.
- **Before each release:** `~deploy/zuri-predeploy/pre-<sha>.dump.age`.
- **Neon copy:** after each nightly backup, a fresh dump of the database is
  loaded into Neon (`zuri-neon-copy`), then deleted.
- **Contabo auto backup** of the whole server is a further fallback.

**Backups are encrypted** with [age](https://age-encryption.org) to a public
key, so the files on the server and on S3 can't be read without the private
key, and the server never holds that key. A stolen server, disk snapshot or
backup file gives nothing away.

Set it up once, on **your own computer** (not the server):

```bash
age-keygen -o zuri-backup-key.txt     # prints "Public key: age1…"
```

0. On a server set up before this change, install age once:
   `sudo apt-get install -y age` (a fresh `setup.sh` does it).
1. Put the whole `zuri-backup-key.txt` in your password manager, then delete
   the file. **Without it no backup can be restored.**
2. On the server, `sudoedit /etc/zuri/api.env` and set
   `BACKUP_AGE_RECIPIENT=age1…` (the public key).
3. Check: `sudo systemctl start zuri-backup`, then
   `journalctl -u zuri-backup -n 20` shows `zuri-<time>.dump.age` and no warning.
4. Delete the old readable dumps:
   `sudo find /var/backups/zuri /home/deploy/zuri-predeploy -name '*.dump' -delete`
   (and the `.dump` objects under `postgres/` in the backup bucket).

Without `BACKUP_AGE_RECIPIENT`, backups are still made but not encrypted, and
the log says so.

To restore (this replaces the current data), bring the private key to the
server only for the restore, in memory, and remove it afterwards:

```bash
sudo install -m 600 /dev/null /dev/shm/zuri-key.txt
sudoedit /dev/shm/zuri-key.txt        # paste the private key
sudo systemctl stop zuri-api zuri-worker
sudo age -d -i /dev/shm/zuri-key.txt /path/to/file.dump.age \
  | sudo -u postgres pg_restore -d zuri --clean --if-exists --no-owner --role=zuri
sudo systemctl start zuri-api zuri-worker
sudo shred -u /dev/shm/zuri-key.txt
```

Try a restore once after going live, into a scratch database
(`sudo -u postgres createdb -O zuri zuri_check`, then `-d zuri_check` above) so
you know the key and the backups work.

## Sessions and cookies

Signed-in sessions are `HttpOnly` cookies on the API's host, one per studio.

- **Production:** site and API must be on the same site (`*.zuristudios.com`).
  Leave `COOKIE_SAMESITE=lax`.
- **Development on Vercel + Render:** these are different sites, so set
  `COOKIE_SAMESITE=none` on Render. Browsers that block third-party cookies may
  still refuse it; a shared parent domain avoids that.
- **Custom domains:** a studio's own domain must forward `/api/*` to the API (in
  CloudFront, a behavior with the API as its origin, no caching, all cookies and
  headers forwarded). The app calls `/api` on the same domain there, so the
  cookie belongs to that domain. Without this, sign-in fails on custom domains.

## Rollback

`bash /srv/zuri-api/current/deploy/server/rollback.sh` on the server puts the
previous release back (code only; the database stays, so keep migrations
additive).

## Encrypted fields

Phones, delivery addresses, notes, voucher messages and payout account numbers
are encrypted by the API before they reach Postgres (AES-256-GCM,
`src/security/fieldEncryptionExtension.ts`). The database, its backups and the
Neon copy hold only ciphertext for them; the API decrypts on read. Customer
search finds a phone through `profiles.phoneHash`, a keyed hash.

**Keys.** `FIELD_ENCRYPTION_KEY` and `FIELD_BLIND_INDEX_KEY` in the env file,
each from `openssl rand -base64 32`. The API refuses to start in production
without them. Store both in a password manager: a lost key means that data is
gone, and every environment that shares a database must use the same keys.

**Turning it on for existing data.** Once the release with the keys is live,
take a backup, then encrypt the rows written before it:

    cd /srv/zuri-api/current
    sudo -u zuri bash -c 'set -a; . /etc/zuri/api.env; set +a; node dist/scripts/encryptFields.js --check'
    sudo -u zuri bash -c 'set -a; . /etc/zuri/api.env; set +a; node dist/scripts/encryptFields.js'

It only touches rows that still need it, so it is safe to run again.

**Rotating the key.** Set the new key as `FIELD_ENCRYPTION_KEY` with a new
`FIELD_ENCRYPTION_KEY_ID` (e.g. `k2`), move the old one to
`FIELD_ENCRYPTION_OLD_KEYS=k1:<old key>`, deploy, then run `dist/scripts/encryptFields.js` as above.
Once it reports nothing left, the old key can be removed. Never change
`FIELD_BLIND_INDEX_KEY`.
