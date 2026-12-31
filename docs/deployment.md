# Deployment

Use two domains, one for short links (e.g. `s.example`) and one for the dashboard (e.g. `dash.example`). Protect the dashboard with [Cloudflare Access](#cloudflare). The short domain never sets cookies.

## Configuration

All settings are environment variables. Copy [`.env.example`](../.env.example) to `.env` for local overrides. Bun loads it automatically. Empty values count as unset.

### Required in production

| Variable                | Description                                                              |
| ----------------------- | ------------------------------------------------------------------------ |
| `SHORT_ORIGIN`          | Public URL of the short-link domain, e.g. `https://s.example`            |
| `DASH_ORIGIN`           | Public URL of the dashboard, e.g. `https://dash.example`                 |
| `CF_ACCESS_TEAM_DOMAIN` | Your Cloudflare Access team domain, e.g. `yourteam.cloudflareaccess.com` |
| `CF_ACCESS_AUD`         | Application Audience (AUD) tag of the dashboard's Access application     |

### Optional

| Variable                | Default                     | Description                                                                                                                   |
| ----------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`              | `production`                | `development`, `production` or `test`. `bun run dev` sets `development`.                                                      |
| `SHORT_PORT`            | `3000`                      | Port for short links                                                                                                          |
| `DASH_PORT`             | `3001`                      | Port for the dashboard                                                                                                        |
| `DB_PATH`               | `./data/links.db`           | SQLite file (`/data/links.db` in the Docker image)                                                                            |
| `VISITOR_SALT`          | random per process          | Set a stable random string of at least 16 characters to keep unique visitor counts consistent across restarts.                |
| `ABUSEIPDB_API_KEY`     | none                        | Turns on IP reputation lookups ([free key](https://www.abuseipdb.com/account/api))                                            |
| `ABUSEIPDB_MIN_SCORE`   | `25`                        | Abuse confidence (1–100) at which a click is hidden                                                                           |
| `ABUSEIPDB_DAILY_LIMIT` | `1000`                      | Maximum lookups per day (the free plan allows 1,000)                                                                          |
| `EVENTS_KEY`            | none                        | Lets your sites' servers report purchases (16+ characters). See [Sessions and events](./site-tracking.md#sessions-and-events) |
| `STATS_WORKERS`         | one per spare core, up to 4 | Most dashboard stats queries to run at once. In a container with a CPU limit, set it to one less than the limit (at least 1)  |
| `BACKUP_DIR`            | `backups` beside `DB_PATH`  | Where `bun run backup` writes (`/data/backups` in the Docker image)                                                           |
| `BACKUP_KEEP`           | `14`                        | Number of backups to keep                                                                                                     |

With AbuseIPDB on, each IP is checked at most once a week. Clicks from the last 30 days are checked at startup and every 6 hours, busiest IPs first.

## Docker

The included [`Dockerfile`](../Dockerfile) builds a slim image that runs as a non-root user and has a built-in `HEALTHCHECK`.

Set the [production variables](#required-in-production) in `.env`.

```sh
docker build -t linklytica .
docker run -d \
  -p 3000:3000 -p 3001:3001 \
  -v link-data:/data \
  --env-file .env \
  linklytica
```

1. Route your short domain to container port **3000** and your dashboard domain to port **3001**.
2. Keep the persistent volume mounted at **`/data`** across deployments. The Docker health check calls `/api/health` on the dashboard port.
3. Schedule `bun run backup` daily inside the container using cron or your platform's scheduled jobs.

## Restore a backup

With dependencies installed, run `bun --no-env-file --no-install test ./test/recovery.test.ts` from the checkout to rehearse with synthetic data. It starts no servers and sends no webhooks.

1. Stop the app and scheduled backups. Preserve the original database together with any `-wal` and `-shm` files. Keep the app offline during validation, since startup runs migrations and resumes webhook delivery.
2. Pick a completed `links-<timestamp>.db` from `BACKUP_DIR`. Copy **only that file** to a new, private directory on persistent storage outside `BACKUP_DIR`, for example `/data/recovered/links.db`. Never overwrite an existing file or reuse old sidecars.
3. Open the copy read-only on a host with SQLite (for example, `sqlite3 -readonly /data/recovered/links.db`). Require a single `ok` from the integrity check and no foreign key violations. Compare the migration, counts and a known order or slug with what you expect at the snapshot time.

    ```sql
    PRAGMA integrity_check;
    PRAGMA foreign_key_check;
    SELECT max(name) FROM _migrations;
    SELECT count(*) FROM links;
    SELECT count(*) FROM clicks;
    SELECT count(*) FROM events WHERE name = 'checkout_completed';
    SELECT count(*) FROM webhook_events WHERE status = 'pending';
    SELECT endpoint_id, event_id FROM webhook_events WHERE status = 'pending';
    ```

4. **Before startup**, account for writes since the snapshot. Pending webhooks may already have reached their recipients. Confirm that receivers [deduplicate by `webhook-id`](./webhooks.md#delivery) or reconcile pending IDs against delivery records. For endpoints without deduplication, including Discord, mark only confirmed deliveries as `skipped` with `finished_at` in Unix milliseconds on the offline copy. Keep the app stopped if delivery is uncertain and replay would be unsafe.
5. Set `DB_PATH` to the verified copy, ensure the app can write to the file and directory, then start the release that made the backup or a compatible newer one. A backup made before migrations 0002–0017 were merged into `0001_init.sql` must list `0017_event_webhooks.sql` in `_migrations`; if it does not, start it once with commit `d9b7f5c` first, since newer code would silently skip the missing steps. Check `/api/health` and a known link before reopening traffic. If validation or migration fails, keep traffic off and retry from an intact backup in another fresh directory.
6. Point the backup job at the same `DB_PATH` and confirm `BACKUP_DIR`. It defaults to a `backups` directory beside the new database. Resume the schedule and verify the next snapshot.

## Cloudflare

The app is designed to sit behind Cloudflare:

- **Authentication:** create a self-hosted Cloudflare Access application for the dashboard domain and allow only yourself. Every API request must carry a valid Access JWT.
- **Location data:** analytics read `CF-Connecting-IP`, `CF-IPCountry` and the visitor location headers (city, region, postal code, continent, US metro, timezone, coordinates). Turn these on under _Rules → Settings → Managed Transforms → Add visitor location headers_. The edge datacenter comes from `CF-RAY`, which is always sent.
- **Security headers:** turn on _Add security headers_ in the same Managed Transforms list. The app sets none of its own, and it adds `nosniff` and `X-Frame-Options: SAMEORIGIN` (which stops the dashboard being framed). Leave _Remove visitor IP headers_ **off**: it strips `CF-Connecting-IP`, and every click would record Cloudflare's address instead of the visitor's.
- **Origin protection:** allow only Cloudflare's IP ranges to reach the origin, or use a Cloudflare Tunnel, so those headers can't be spoofed.

### Network names (optional Worker)

Cloudflare knows each visitor's network (AS number and organization, e.g. `AS812 · Rogers`) but doesn't send it as a header. The small Worker in [`cloudflare/asn-headers`](../cloudflare/asn-headers) adds it as `x-asn` and `x-as-org` on the short domain, overwriting anything the visitor sends. The click details then show the network, and the IP column flags a **network mismatch** when it disagrees with AbuseIPDB's ISP.

1. The deploy routes the Worker to your short domain only, taken from `SHORT_ORIGIN` in the app's `.env`. To use another, set `ROUTE`, e.g. `ROUTE="s.example.com/*" bun run deploy`. If a tracked site loads its script from its own subdomain, list both, comma-separated: `ROUTE="s.example.com/*,t.yoursite.com/*"`. Each deploy replaces the routes, so always include the short domain. Never route it to the dashboard domain.
2. Deploy it:

    ```sh
    cd cloudflare/asn-headers
    bun install
    bun run login    # once; Wrangler keeps its own sign-in
    bun run deploy
    ```

It runs on the Workers free plan (100,000 requests a day) and redirects pass through unchanged. Without it, the app still reads `x-asn` and `x-as-org` from the request, so a visitor can send their own (`curl -H "x-as-org: Comcast" ...`) and it's stored and shown. If you don't deploy the Worker, add a Transform Rule under _Rules → Transform Rules → Modify Request Header_ on the short domain that removes `x-asn` and `x-as-org`. If you only need the AS number, a Transform Rule that sets `x-asn` to `to_string(ip.src.asnum)` (and removes `x-as-org`) works too, but the name needs the Worker.

## Creating links from elsewhere

- **Bookmarklet:** drag it from the dashboard's Settings page to your bookmarks bar.
- **Scripts and iOS Shortcuts:** create a Cloudflare Access service token, allow it in the Access policy, and `POST /api/links` with its headers. Settings has a ready-to-copy `curl` command.

[Back to the README](../README.md)
