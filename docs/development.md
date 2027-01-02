# Development

Follow the [quick start](../README.md#quick-start) to run locally. Short links use `http://localhost:3000/<slug>`, and the dashboard serves the [health check](http://localhost:3001/api/health).

Without Cloudflare Access, the dashboard accepts only local and private network connections. It rejects requests with `X-Forwarded-For`, `Forwarded`, `X-Real-IP` or `CF-Connecting-IP`. A tunnel that adds none of these headers still looks local. [Configure Access](./deployment.md#cloudflare) before using a tunnel or proxy.

## Commands

| Command                        | Description                                                       |
| ------------------------------ | ----------------------------------------------------------------- |
| `bun run dev`                  | Dev server that restarts on changes; the dashboard has HMR        |
| `bun run start`                | Run without watching                                              |
| `bun run verify`               | Format check, lint, type check and tests (CI also runs test:e2e)  |
| `bun test`                     | Run the test suite                                                |
| `bun run test:e2e`             | Browser smoke tests. First: `bunx playwright install chromium`    |
| `bun run typecheck`            | `bun check` (built-in type checker)                               |
| `bun run format`               | Format everything with `bun fmt`                                  |
| `bun run lint` / `lint:fix`    | Lint with the rules in [`bunfig.toml`](../bunfig.toml)            |
| `bun run seed [--clicks 5000]` | Seed a new file at `DB_PATH` (default `./data/demo.db`)           |
| `bun run backup`               | Consistent copy of the database, keeping the newest `BACKUP_KEEP` |
| `bun run bench`                | Measure redirect latency and throughput                           |
| `bun run bench:queries`        | Compare database query times with `master`                        |
| `bun run bench:scale`          | Measure query and redirect performance at a larger scale          |

To view the default sample data, set `DB_PATH=./data/demo.db` when running `bun run dev`. Otherwise the server defaults to `./data/links.db`.

## Benchmarks

`bun run bench` times cached handlers and then sends HTTP requests to a separate process with a temporary database and external lookups disabled. The default measures throughput with 64 requests in flight. Use `bun run bench --rate 25000 --seconds 6` to measure latency at a fixed arrival rate. This includes time waiting to send during a stall. The benchmark checks the redirect destination and verifies that the saved click count matches the successful requests after shutdown. Client and server share the same machine.

`bench:queries` takes about a minute. It builds a temporary database (the same one every time), then runs this working tree's queries, uncommitted changes included, in turns with those of the commit where the branch left `origin/master`. Pick another starting point with `--base <ref>`, a bigger database with `--clicks`, or more samples with `--rounds`. Compare the two columns of one run, not times from separate runs, and keep the machine otherwise idle.

`bench:scale` builds one temporary synthetic database and reports query latency, CPU, peak process memory and file size. The data has recurring visitors, site sessions and a campaign burst. It also times the redirect handler while a dashboard stats worker is idle and busy. Start with `bun run bench:scale --clicks 100000`, then `--clicks 1000000`; 2 million takes about two minutes and 1.2 GB of disk. With far fewer than 100,000 clicks, the stats queries are too short to keep the worker busy. Use `--plans` to print SQLite's query plans and `--rounds 10` for more samples. The limits are 3 million clicks and a 3.5 GB database, and it stops after any phase that took the process past 1 GiB of memory. The database is deleted at the end, including after Ctrl+C; if the process is force-killed, delete the leftover `bench-scale-*.db*` files yourself. Timings are for diagnosis, not CI gates.

## Database migrations

Add `src/db/migrations/NNNN_description.sql`, numbered after the last one. It runs once, in its own transaction, on the next boot.

> [!WARNING]
> Never edit a migration after it has been deployed. Add a new one instead.

## Architecture

The short domain runs on its own Bun Worker, so a slow click write or dashboard query doesn't stall redirects. A cached redirect takes an in-memory lookup and a copy of the response headers. Clicks are queued in memory and written to SQLite in batches.

```text
             ┌─────────────────────── one Bun process ───────────────────────┐
 visitor ──> │ :3000 redirect Worker ─> LRU / SQLite ─> 302 / tracking page  │
             │        │                                                      │
             │        └─> in-memory click queue ─> enrich ─> batch write     │
             │                                                               │
 you ──────> │ :3001 dashboard ─> Cloudflare Access JWT ─> JSON API + SPA    │
             └───────────────────────────────────────────────────────────────┘
```

| Module                              | Responsibility                                                                                                                                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`src/redirect`](../src/redirect)   | Slug lookup (LRU cache, then one prepared statement), the device-tracking page, site script tags and pixels, and click capture. `HEAD` requests redirect without counting; expired links return `410`. |
| [`src/analytics`](../src/analytics) | Enriches queued clicks and writes them in one transaction per batch. Also stats, search and reputation.                                                                                                |
| [`src/dashboard`](../src/dashboard) | JSON API on `Bun.serve` routes, Cloudflare Access auth and a React SPA. Editing a link clears its cache entry immediately.                                                                             |
| [`src/webhooks`](../src/webhooks)   | Webhook endpoints, the outbox written with each click batch, and the deliverer: signed JSON, Discord embeds, retries and rate limits.                                                                  |
| [`src/db`](../src/db)               | SQLite client and numbered SQL migrations                                                                                                                                                              |

A few more behaviors worth knowing:

- **The redirect Worker** has its own read-only SQLite connection for cache misses. The dashboard waits for it to invalidate edited slugs before confirming a change. An in-memory database stays on one thread because it can't be shared across connections.
- **Click writes** run on the dashboard thread every second or when a batch reaches 32,768 clicks and reports. At 90,000 records in transit the Worker gives the writer up to 25 ms to catch up before sending a successful GET response. The Worker reserves space for each click, device report or event batch until SQLite commits. Each queue holds up to 100,000 records. When full, redirects still work, the site script gets no new view id and reports that can't be queued get `503`. [Purchases](./site-tracking.md#purchases) wait for commit or confirmation that the order already exists on that site.
- **Exports and deletion** drain the redirect Worker and write pending clicks, device reports and events first. Both CSV and database downloads return `503` if that fails. Reverse DNS runs separately and can finish after the snapshot.
- **Shutdown** stops incoming requests and drains the writer. After a failed write it schedules retries with increasing delays for up to two seconds. A SQLite operation already running can take longer. If records remain, the process logs counts, closes the database and exits with status 1. The queues are in memory, so an outage that lasts through shutdown can still lose data. The authenticated `/api/about` response includes the writer's pending counts and milliseconds since the last failed write in `writer.lastFailureAgeMs` (`null` before the first failure). The public health check only tests reads.
- **Charts and top lists** load side by side in up to 4 Workers (one per spare core, or `STATS_WORKERS`), each with its own read-only connection. Workers start when the dashboard asks for stats and stop after a minute with nothing to do. The first page of the links list still counts on the main thread.
- **Slugs are case-insensitive.** `/GitHub`, `/github` and `/GITHUB` are the same link, so two links can't differ only by case. A slug keeps the casing you gave it for display, and random slugs use lowercase letters and digits.
- **Query parameters pass through.** `/abc?utm_source=newsletter` arrives at the destination with the tag, and the dashboard reports it. A repeated parameter (`?tag=red&tag=blue`) arrives with every value, and the dashboard reports each different one, up to 20 values per click. A repeated UTM tag is reported by its first value.
- **QR codes** encode `https://<short-domain>/<slug>?qr`. The `?qr` is removed before redirecting and recorded, so scans show up as their own source. Handwritten ones encode `HTTPS://<SHORT-DOMAIN>/<SLUG>+` when they can: capitals take a third less space, slugs ignore case, and the `+` means the same as `?qr`, which capitals mode has no character for.
- **Handwritten QR codes** are drawn in the browser by [`doodle`](../src/dashboard/client/doodle). Scanners ignore the padding after the link, so its bits are chosen to make squares dark under the ink and light around it. Each square is an XOR of padding bits, which `matrix.ts` solves as linear equations. There isn't enough padding to choose every square, so most of it goes to the words and to a few large emoji and symbols. `fill.ts` sizes lines to fill the page with a free row below each, where a wave can pass through dark squares and around light ones whatever they turn out to be. The link's own squares are at the right edge and bend letters there, so it also tries lines that stop a few columns short, and picks the drawing by its most bent letters. A 21 × 21 code has next to nothing to choose, so there `fit.ts` works the other way round: with a thinner pen, it slides, stretches and slants each letter to suit the squares as they are. Small filled symbols then go where they match the squares that are left, and `squiggles.ts` joins the rest into short strokes. What an emoji gets wrong, and the timing squares, are left to error correction instead of being patched with dots. Symbols are pen strokes in `glyphs.ts`. Emoji are traced from the Noto Emoji font, which the page loads (1 MB) only when some are typed.

## Contributing

1. Fork the repository and create a branch.
2. Make your change, with tests.
3. Run `bun run verify` until it passes.
4. Open a pull request.

[Back to the README](../README.md)
