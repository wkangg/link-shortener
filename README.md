<div align="center">

# Link Shortener

**A fast, self-hosted link shortener with built-in analytics.**

One process, one SQLite file, no external services required.

[![CI](https://github.com/wkangg/link-shortener/actions/workflows/ci.yml/badge.svg)](https://github.com/wkangg/link-shortener/actions/workflows/ci.yml)
[![Bun](https://img.shields.io/badge/runtime-Bun-f9f1e1?logo=bun&logoColor=black)](https://bun.com)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![SQLite](https://img.shields.io/badge/database-SQLite-003b57?logo=sqlite&logoColor=white)](https://sqlite.org)
[![Docker](https://img.shields.io/badge/deploy-Docker-2496ed?logo=docker&logoColor=white)](./Dockerfile)

[Features](#features) · [Quick start](#quick-start) · [Configuration](#configuration) · [Deployment](#deployment) · [Site tracking](#site-tracking) · [Webhooks](#webhooks) · [Architecture](#architecture) · [Development](#development)

</div>

---

## Features

### ⚡ Fast redirects

The short domain runs on its own Bun Worker, so a slow click write or dashboard query doesn't stall redirects. A cached redirect takes an in-memory lookup and a copy of the response headers. Clicks are queued in memory and written to SQLite in batches.

### 📊 Analytics

- Clicks and unique visitors over time.
- Top links, sources, referrers, countries, regions, cities, browsers, operating systems, devices, UTM tags, query parameters and QR scans.
- Click any row to filter the whole dashboard. Export up to 256 MiB per CSV. For larger exports, split the date range.
- Per-click history showing device, browser, location, IP, ISP and abuse score, with relative timestamps.

### 🔎 Searchable click history

A small query language over every recorded property, with autocomplete for fields, flags and values:

```text
firefox                   any text field contains "firefox"
"san francisco"           quoted phrase
isp:comcast ip:203.0.     field contains a value
ip:=203.0.113.5           exact match (case-insensitive)
ram:>=8 battery:<20       numeric comparisons
is:vpn is:mobile          flags: bot, datacenter, vpn, scraper, abusive, private, adblock, qr, link, pixel, …
has:gpu                   field is set
-os:windows -is:bot       a leading - negates any term
```

Terms are AND-ed. The search filters the totals, chart, top lists, history and CSV export together.

### 🛡️ Traffic quality

| Category                 | Default | How it's detected                                                                          |
| ------------------------ | ------- | ------------------------------------------------------------------------------------------ |
| Bots and crawlers        | Hidden  | User agent                                                                                 |
| Datacenter / hosting IPs | Hidden  | Reverse DNS, plus AbuseIPDB usage type when it's configured                                |
| Scrapers                 | Hidden  | Automated behavior without a bot UA: `navigator.webdriver`, software GPU, missing headers… |
| Abusive IPs              | Hidden  | [AbuseIPDB](https://www.abuseipdb.com/) confidence score (optional)                        |
| VPN, Tor and relays      | Shown   | Public Tor and iCloud Private Relay lists, Cloudflare WARP ranges, VPN-like behavior       |

Each category has its own toggle, and a search like `is:bot` overrides the default.

### 📱 Detailed device tracking (opt-in, per link)

When a link has tracking turned on, visitors see a short page instead of a bare redirect. The page reads what only the browser knows. Browsers with JavaScript off get an immediate meta refresh. Each link picks a tracking priority:

- **Speed** (default): visitors are sent on right away and the page records while the destination loads, so tracking adds almost no delay. A fast destination can cut the slowest checks short; those clicks are marked `partial` (search `is:partial`).
- **Complete data**: the page sends the report before forwarding. It normally waits up to 0.5 s after the synchronous checks for other results. Bluetooth is included if ready but never delays forwarding on its own. Any unfinished check marks the click `partial`.

It records:

- OS version, screen size, orientation, GPU, RAM, CPU cores, touch points, network type and battery
- Private browsing and ad-blocker detection
- A **device fingerprint** that groups one device's clicks across days and IP changes, built from the browser version, languages, regional formats, timezone, display, GPU and WebGL details, keyboard layout, media codecs, installed fonts and browser settings
- Per click: canvas, audio and math hashes, speech voices, emoji version, display features (HDR, color gamut, pointer), cameras and microphones, permissions, multiple monitors, WebGPU adapter and window size

### 🧷 Site tracking

Track your own websites with a script tag, like Google Analytics. See sessions, time on page, links pressed, searches and a checkout funnel with abandoned checkouts. Each page view records everything a click on a tracked short link does (location, network, device, referrer, UTM tags, the full device report and fingerprint), plus the page's path. See [Site tracking](#site-tracking).

### 🔳 QR codes

Every link has a QR code, as PNG or SVG with custom colors and error correction. Scans are tracked as their own source.

### 🪝 Webhooks

Send clicks, and events on tracked sites such as a completed checkout, as they happen to a Discord channel (paste the webhook URL) or to any URL as signed JSON. A webhook can be for every link or only the links you choose, so each short link can have its own. Failed deliveries are retried for about a day. See [Webhooks](#webhooks).

### 🌐 Two domains

Short links are served on one domain (e.g. `s.example`) and the dashboard on another (`dash.example`). The short domain never sets cookies.

---

## Quick start

> **Requirements:** [Bun](https://bun.com) 1.5.0+

```sh
git clone https://github.com/wkangg/link-shortener.git
cd link-shortener
bun install
bun run dev
```

| URL                             | What                                                                                                                                                                                                                                                                                                                     |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `http://localhost:3001`         | Dashboard. Without Cloudflare Access, only this machine and your local network can use it. Requests with a forwarding header (`X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `CF-Connecting-IP`) are refused, but a tunnel that adds none still looks local: set up Access before exposing it through any tunnel or proxy. |
| `http://localhost:3000/<slug>`  | Short links. `/` returns 404 until you create a root link (slug `/`).                                                                                                                                                                                                                                                    |
| `http://localhost:3001/healthz` | Health check                                                                                                                                                                                                                                                                                                             |

---

## Configuration

All settings are environment variables. Copy [`.env.example`](./.env.example) to `.env` for local overrides; Bun loads it automatically. Empty values count as unset.

### Required in production

| Variable                | Description                                                                |
| ----------------------- | -------------------------------------------------------------------------- |
| `SHORT_ORIGIN`          | Public URL of the short-link domain, e.g. `https://s.example`              |
| `DASH_ORIGIN`           | Public URL of the dashboard, e.g. `https://dash.example`                   |
| `CF_ACCESS_TEAM_DOMAIN` | Your Cloudflare Access team domain, e.g. `yourteam.cloudflareaccess.com`   |
| `CF_ACCESS_AUD`         | Application Audience (AUD) tag of the dashboard's Access application       |
| `VISITOR_SALT`          | Random string of 16+ characters, so unique-visitor counts survive restarts |

### Optional

| Variable                | Default                     | Description                                                                                                                  |
| ----------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`              | `production`                | `development`, `production` or `test`. `bun run dev` sets `development`.                                                     |
| `SHORT_PORT`            | `3000`                      | Port for short links                                                                                                         |
| `DASH_PORT`             | `3001`                      | Port for the dashboard                                                                                                       |
| `DB_PATH`               | `./data/links.db`           | SQLite file (`/data/links.db` in the Docker image)                                                                           |
| `ABUSEIPDB_API_KEY`     | none                        | Turns on IP reputation lookups ([free key](https://www.abuseipdb.com/account/api))                                           |
| `ABUSEIPDB_MIN_SCORE`   | `25`                        | Abuse confidence (1–100) at which a click is hidden                                                                          |
| `ABUSEIPDB_DAILY_LIMIT` | `1000`                      | Maximum lookups per day (the free plan allows 1,000)                                                                         |
| `EVENTS_KEY`            | none                        | Lets your sites' servers report purchases (16+ characters). See [Sessions and events](#sessions-and-events)                  |
| `STATS_WORKERS`         | one per spare core, up to 4 | Most dashboard stats queries to run at once. In a container with a CPU limit, set it to one less than the limit (at least 1) |
| `BACKUP_DIR`            | `/data/backups`             | Where `bun run backup` writes                                                                                                |
| `BACKUP_KEEP`           | `14`                        | Number of backups to keep                                                                                                    |

With AbuseIPDB on, each IP is checked at most once a week. Clicks from the last 30 days are checked at startup and every 6 hours, busiest IPs first.

---

## Deployment

The included [`Dockerfile`](./Dockerfile) builds a slim image that runs as a non-root user and has a built-in `HEALTHCHECK`.

```sh
docker build -t link-shortener .
docker run -d \
  -p 3000:3000 -p 3001:3001 \
  -v link-data:/data \
  --env-file .env \
  link-shortener
```

1. Route your short domain to container port **3000** and your dashboard domain to port **3001**.
2. Mount a persistent volume at **`/data`**.
3. Set the [production variables](#required-in-production).
4. Back up daily with `bun run backup`, from cron or your platform's scheduled jobs.

### Cloudflare

The app is designed to sit behind Cloudflare:

- **Authentication:** create a self-hosted Cloudflare Access application for the dashboard domain and allow only yourself. Every API request must carry a valid Access JWT.
- **Location data:** analytics read `CF-Connecting-IP`, `CF-IPCountry` and the visitor location headers (city, region, postal code, continent, US metro, timezone, coordinates). Turn these on under _Rules → Settings → Managed Transforms → Add visitor location headers_. The edge datacenter comes from `CF-RAY`, which is always sent.
- **Security headers:** turn on _Add security headers_ in the same Managed Transforms list. The app sets none of its own, and it adds `nosniff` and `X-Frame-Options: SAMEORIGIN` (which stops the dashboard being framed). Leave _Remove visitor IP headers_ **off**: it strips `CF-Connecting-IP`, and every click would record Cloudflare's address instead of the visitor's.
- **Origin protection:** allow only Cloudflare's IP ranges to reach the origin, or use a Cloudflare Tunnel, so those headers can't be spoofed.

#### Network names (optional Worker)

Cloudflare knows each visitor's network (AS number and organization, e.g. `AS812 · Rogers`) but doesn't send it as a header. The small Worker in [`cloudflare/asn-headers`](./cloudflare/asn-headers) adds it as `x-asn` and `x-as-org` on the short domain, overwriting anything the visitor sends. The click details then show the network, and the IP column flags a **network mismatch** when it disagrees with AbuseIPDB's ISP.

1. The deploy routes the Worker to your short domain only, taken from `SHORT_ORIGIN` in the app's `.env`. To use another, set `ROUTE`, e.g. `ROUTE="s.example.com/*" bun run deploy`. If a tracked site loads its script from its own subdomain, list both, comma-separated: `ROUTE="s.example.com/*,t.yoursite.com/*"`. Each deploy replaces the routes, so always include the short domain. Never route it to the dashboard domain.
2. Deploy it:

    ```sh
    cd cloudflare/asn-headers
    bun install
    bun run login    # once; Wrangler keeps its own sign-in
    bun run deploy
    ```

It runs on the Workers free plan (100,000 requests a day) and redirects pass through unchanged. Without it, the app still reads `x-asn` and `x-as-org` from the request, so a visitor can send their own (`curl -H "x-as-org: Comcast" ...`) and it's stored and shown. If you don't deploy the Worker, add a Transform Rule under _Rules → Transform Rules → Modify Request Header_ on the short domain that removes `x-asn` and `x-as-org`. If you only need the AS number, a Transform Rule that sets `x-asn` to `to_string(ip.src.asnum)` (and removes `x-as-org`) works too, but the name needs the Worker.

### Creating links from elsewhere

- **Bookmarklet:** drag it from the dashboard's Settings page to your bookmarks bar.
- **Scripts and iOS Shortcuts:** create a Cloudflare Access service token, allow it in the Access policy, and `POST /api/links` with its headers. Settings has a ready-to-copy `curl` command.

---

## Site tracking

Add a pixel under **Pixels** with a label (and, optionally, your own id). Its page has the snippet to paste before `</head>` on every page:

```html
<script>
    (function (d) {
        function load() {
            var s = d.createElement('script');
            s.async = true;
            s.src =
                'https://s.example/_/t/<id>.js?u=' +
                encodeURIComponent(location.href.split('#')[0].slice(0, 1500)) +
                '&r=' +
                encodeURIComponent(d.referrer.slice(0, 1000));
            (d.head || d.documentElement).appendChild(s);
        }
        if (d.prerendering) d.addEventListener('prerenderingchange', load, { once: true });
        else load();
    })(document);
</script>
```

- **What's recorded.** Loading the script records the view, from the same headers as a redirect, with the page's URL and referrer. The script then runs the device checks that [detailed device tracking](#-detailed-device-tracking-opt-in-per-link) runs, and reports them as the page loads. Nothing on the page waits for it.
- **Pages.** A pixel's dashboard adds a **Pages** panel, and `page:/pricing` searches by path. Query parameters on the page (UTM tags and others) are reported as they are for links.
- **Referrers.** Moving between the site's own pages isn't counted as a referral.
- **Either URL form.** The id can be in the path (`/_/t/<id>.js`, `/_/p/<id>.gif`) or the query (`/_/t.js?id=<id>`, `/_/p.gif?id=<id>`). They behave the same.
- **Emails.** Emails can't run scripts, so a pixel can also be an image for them, turned on with **Record views with an image** under **Emails** on its page or in its editor (off by default, since anyone with its address can add views; `has:image` finds the pixels that have it on), `<img src="https://s.example/_/p/<id>.gif?v=e">`. Each open is recorded from the image request alone: no referrer, page or device report. Mail apps that load images through their own servers (Gmail) or ahead of time (Apple Mail Privacy Protection) report the provider's location and network, and Apple's can count unopened emails.
- **Without JavaScript.** The pixel's page can also show an optional `<noscript>` image to paste right after `<body>`, so visitors with JavaScript off are counted too. It's the same image as for emails, so it records only while that's on, and its views have no page, referrer or device report.
- **What recorded each view.** The **Script tag vs images** panel (in place of QR codes, which pixels don't have) splits views into the script tag, email opens and the `<noscript>` image (their snippets add `?v=e` and `?v=n`; an image without either, such as one in an email sent before, shows as unknown), and `via:email`, `via:script` or `via:noscript` searches by it. Views recorded before this was kept show as unknown, except script-tag views that got a device report token (every visitor but bots), which are backfilled.
- **Everything else is shared with links:** tags, archiving (an archived pixel stops recording), search, CSV export and webhooks. A pixel's views are sent as `link.clicked` with `link.kind` set to `pixel`, its label in `link.title`, `link.shortUrl` null, `link.url` empty, the path in `click.page` and `click.via` set to `script`, `email`, `noscript` or null when unknown.
- **Content-Security-Policy.** The script doesn't use `eval` and is served with `Cross-Origin-Resource-Policy: cross-origin`. A site with a CSP must allow the short domain in `script-src` and `connect-src` (and `img-src`, or `default-src` if it has none, for the `<noscript>` image), and also allow the inline loader in `script-src` with a nonce or a hash (or `'unsafe-inline'`). A site that enforces Trusted Types (`require-trusted-types-for 'script'`) needs a `default` policy whose `createScriptURL` allows the short domain's script URL (and `default` allowed by its `trusted-types` directive), since the loader assigns a plain string to `script.src`. A named policy works only if you edit the loader to pass the URL through it.
- **Privacy.** The page's `#fragment` is never sent, and query parameters whose names look like secrets (`token`, `code`, `password`, `session`, `key`, `email`, …, also as `resetToken` or `user[email]`) aren't stored, on the page or the referrer.
- **Page speed.** The script waits until the page has loaded and the browser is idle before running its device checks, and a prerendered page counts only once it's opened.
- One view per page load. Single-page apps that change pages with `history.pushState` count only the first page.

### Sessions and events

The script tag also reports what visitors do, shown on the pixel's page. No setup is needed for:

- **Sessions.** A visit ends after 30 minutes without activity; the next page opened after that starts a new one. A random session id is kept in the site's `localStorage` (`pixel:session`); if storage is blocked, each page view is its own session. A bounce is a session with one page view under 10 seconds where the visitor did nothing.
- **Time on page.** Only while the page is in view, and not after 5 minutes without scrolling, typing or moving the pointer.
- **Links pressed.** Every link, by its text and address (secrets removed as above; only `mailto:` or `tel:` is kept of an email or phone link's address, but the link's visible text is stored as it is). Add `data-track="Play video"` to count a button or anything else, or to rename a link.

Send your own events from the page. This works before the script loads, and does nothing if it's blocked:

```js
(window.pixelq = window.pixelq || []).push([
    'product_added_to_cart',
    { label: 'Kind of Blue', value: 2499, currency: 'USD', size: '12x16' }
]);
```

`label` is what the event was about, and `value` an amount in the currency's smallest unit (cents). Up to 20 other properties are kept (text up to 200 characters, numbers, true/false), except those whose names look like secrets. An event over 2,000 characters in all is dropped. Names are lowercase letters, digits and `_`. A page can store 500 events, for up to 24 hours after it was opened.

These names, the same as Shopify's, get their own panels:

| Event                                                                                     | Shown as                              |
| ----------------------------------------------------------------------------------------- | ------------------------------------- |
| `product_added_to_cart`                                                                   | Added to cart, and the checkout panel |
| `checkout_started`                                                                        | Checkout panel, abandoned checkouts   |
| `checkout_completed` (server only)                                                        | Checkout panel, sales                 |
| `search_submitted`                                                                        | Searches (`label` is the search)      |
| `page_viewed`-style names ending in `_viewed`, e.g. `product_viewed`, `collection_viewed` | Events, without preventing a bounce   |

**Purchases come from your server**, since anyone can forge what a browser sends. Set `EVENTS_KEY`, pass `window.pixelq?.view` to your server when checkout starts (it's missing if the script is blocked; skip the report then), and once it's paid:

```sh
curl https://s.example/_/events -H "Authorization: Bearer $EVENTS_KEY" \
  -d '{"v":"<view>","e":[{"i":"<order id>","n":"checkout_completed","p":{"value":4998,"currency":"USD"}}]}'
```

An order id (letters, digits, `-` and `_`) counts once per site, however often it's sent. Retry after a 5xx answer or a network error; a 400 means the event isn't valid (a purchase needs a whole-number `value` and a `currency`). An event for a view that isn't known, such as a deleted pixel's, is ignored. A checkout is **abandoned** when an hour passes without a purchase in that session. Buyers whose browser blocks the script aren't counted, so your payment provider's total can be higher.

Clicking an event searches for the visits that had it: `event:checkout_started -event:checkout_completed` lists checkouts without a purchase, including ones still in progress. `engaged:>=30` and `session:` search by seconds on the page and by visit. Events aren't in the CSV export. A [webhook](#webhooks) can be sent for each one you choose, but its filter can't use `event:` or `engaged:`.

## Webhooks

Add endpoints under **Settings → Webhooks**, or from a link's page with **Webhooks → Add a webhook for this link**.

- **What to send:** clicks and page views, [site events](#sessions-and-events) by name (including your own), or both. New endpoints start with clicks only.
- **Which links:** each endpoint is for **every link and site**, or **only the ones you choose**: specific ones, any with certain tags, or both. To pick which webhooks a link sends to, open the link's page and click **Webhooks**. That shows a switch for each endpoint that isn't for every link and site.
- **Which visitors:** **Only visitors matching** takes a click-history search and skips clicks that don't match. A site event is checked by the page view it happened on. It starts as `-is:bot -is:datacenter -is:scraper -is:abusive`, leaving out what the dashboard hides by default; add terms like `region:ontario` or `-is:vpn`, or clear it to send everything. Endpoints with a filter wait 10 seconds per click or event so late verdicts (VPN, hostname, abuse score) are in, and longer when the filter reads a verdict still to come: up to 10 minutes for the IP lookup, and up to about 11 minutes for a scraper or VPN verdict on a tracked click whose browser doesn't report back. Fields from the device report (`ram:`, `gpu:`, `is:private`, …) are checked as they stand then, so a late report isn't seen.

**Send test** checks the connection, and **Delivery log** shows what was sent and lets you send failed events again.

### Discord

1. In Discord, open the channel's settings and go to **Integrations → Webhooks → New Webhook**. Copy its URL.
2. Paste the URL into **Add webhook**. It's recognized as Discord automatically.

Each click becomes an embed with location, source, device, UTM tags and any traffic flags. Each site event becomes one titled like "Completed checkout · $49.98 · Shop · Toronto, CA · from Instagram". What arrives together is batched into one message (10 embeds at most, with a summary for the rest; purchases are summarized last), and Discord's rate limits are respected. If the webhook is deleted in Discord, the endpoint turns itself off.

### Any other URL

Every other endpoint gets a `POST` with a JSON body, signed with [Standard Webhooks](https://www.standardwebhooks.com/). Its signing secret (`whsec_…`) is shown once, when you add it. Each request carries `webhook-id`, `webhook-timestamp` and `webhook-signature` headers. Verify them against the **raw** body before parsing it:

```ts
import { Webhook } from 'standardwebhooks';

const wh = new Webhook(process.env.WEBHOOK_SECRET); // whsec_...
const event = wh.verify(rawBody, {
    'webhook-id': req.headers['webhook-id'],
    'webhook-timestamp': req.headers['webhook-timestamp'],
    'webhook-signature': req.headers['webhook-signature']
});
```

A `link.clicked` event looks like this:

```json
{
    "type": "link.clicked",
    "timestamp": "2026-10-17T12:00:10.000Z",
    "data": {
        "link": {
            "id": 12,
            "slug": "GitHub",
            "shortUrl": "https://s.example/GitHub",
            "url": "https://github.com/example",
            "title": null,
            "tags": ["dev"]
        },
        "click": {
            "id": 98123,
            "ts": "2026-10-17T12:00:00.000Z",
            "country": "CA",
            "region": "Ontario",
            "city": "Toronto",
            "source": "X",
            "referrerHost": "t.co",
            "qr": false,
            "device": "mobile",
            "browser": "Safari",
            "os": "iOS",
            "osVersion": "18.6",
            "language": "en-CA",
            "utm": {
                "source": null,
                "medium": null,
                "campaign": "oct",
                "term": null,
                "content": null
            },
            "visitor": "3f9c…",
            "flags": {
                "bot": null,
                "datacenter": false,
                "vpn": null,
                "scraper": null,
                "abuseScore": null
            }
        }
    }
}
```

A site event is a `site.event`, with the same `link` and `click` (the page view it happened on) and an `event`:

```json
{
    "type": "site.event",
    "timestamp": "2026-10-17T12:04:10.000Z",
    "data": {
        "link": { "id": 31, "kind": "pixel", "slug": "shop", "title": "Shop", "…": "…" },
        "event": {
            "id": "cs_1024",
            "ts": "2026-10-17T12:04:00.000Z",
            "name": "checkout_completed",
            "label": null,
            "value": 4998,
            "currency": "USD",
            "properties": { "items": 2 }
        },
        "click": { "id": 98123, "page": "/cart", "country": "CA", "…": "…" }
    }
}
```

`event.id` is the sender's own id (the order id of a purchase), and `value` is in the currency's smallest unit.

> [!IMPORTANT]
> Anyone can send events as if from your page, with any name, label or amount. Only `checkout_completed` needs your server's `EVENTS_KEY`, so don't ship an order, grant access or pay anyone because of another event.

`visitor` is the salted visitor hash: the same value means the same visitor. `abuseScore` is `null` until the IP has been checked. Both webhook types include `ip`, `isp` and `userAgent` only when **Include IP address, ISP and user agent** is turned on. If the ISP is unknown, signed JSON sends `isp: null` and Discord omits the field. **Send test** sends a `webhook.test` event.

### Delivery

- **At least once.** A webhook is stored in the same transaction as its click or site event, so it survives restarts. Use `webhook-id` to drop duplicates. A site event reported twice is stored, and sent, once.
- **Limits on pages.** A page view can send each endpoint 50 site events, and each site can have 1,000 waiting for their first try per endpoint (3,000 with retries); more are stored but not sent, so nobody can flood it with made-up events. Events sent with `EVENTS_KEY` don't have these limits.
- **A short delay.** Endpoints with a filter get each click or site event about 10 s late (longer while an IP lookup or device report it reads is still to come), because verdicts arrive after the click. Endpoints without a filter get it within about a second.
- **Edits apply to what's waiting.** Clicks and events queued for links, sites or events you've since removed from an endpoint are skipped.
- **Retries.** A non-2xx response or a timeout (10 s) is retried after 1 min, 5 min, 30 min, 2 h, 6 h and 12 h. After that the event is marked failed. An endpoint that has failed for 3 days straight is turned off.
- **Private networks are refused.** In production, URLs that resolve to loopback, private or link-local addresses are rejected when saved and again before every send.
- The delivery log keeps finished events for 7 days.

---

## Architecture

```text
             ┌─────────────────────── one Bun process ───────────────────────┐
 visitor ──> │ :3000 redirect Worker ─> LRU / SQLite ─> 302 / tracking page  │
             │        │                                                      │
             │        └─> in-memory click queue ─> enrich ─> batch write     │
             │                                                               │
 you ──────> │ :3001 dashboard ─> Cloudflare Access JWT ─> JSON API + SPA    │
             └───────────────────────────────────────────────────────────────┘
```

| Module                             | Responsibility                                                                                                                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`src/redirect`](./src/redirect)   | Slug lookup (LRU cache, then one prepared statement), the device-tracking page, site script tags and pixels, and click capture. `HEAD` requests redirect without counting; expired links return `410`. |
| [`src/analytics`](./src/analytics) | Enriches queued clicks and writes them in one transaction per batch. Also stats, search and reputation.                                                                                                |
| [`src/dashboard`](./src/dashboard) | JSON API on `Bun.serve` routes, Cloudflare Access auth and a React SPA. Editing a link clears its cache entry immediately.                                                                             |
| [`src/webhooks`](./src/webhooks)   | Webhook endpoints, the outbox written with each click batch, and the deliverer: signed JSON, Discord embeds, retries and rate limits.                                                                  |
| [`src/db`](./src/db)               | SQLite client and numbered SQL migrations                                                                                                                                                              |

A few more behaviors worth knowing:

- **The redirect Worker** has its own read-only SQLite connection for cache misses. The dashboard waits for it to invalidate edited slugs before confirming a change. An in-memory database stays on one thread because it can't be shared across connections.
- **Click writes** run on the dashboard thread every second or when a batch reaches 32,768 clicks and reports. Export, deletion and shutdown drain the redirect queue first. At 90,000 records in transit the Worker gives the writer up to 25 ms to catch up before sending a successful GET response. If the queues fill despite this, the server logs dropped analytics and keeps redirecting. A purchase sent with `EVENTS_KEY` waits for the write, so a success answer means it's on disk.
- **Charts and top lists** load side by side in up to 4 Workers (one per spare core, or `STATS_WORKERS`), each with its own read-only connection. Workers start when the dashboard asks for stats and stop after a minute with nothing to do. The links list still counts on the main thread.
- **Slugs are case-insensitive.** `/GitHub`, `/github` and `/GITHUB` are the same link, so two links can't differ only by case. A slug keeps the casing you gave it for display, and random slugs use lowercase letters and digits.
- **Query parameters pass through.** `/abc?utm_source=newsletter` arrives at the destination with the tag, and the dashboard reports it. A repeated parameter (`?tag=red&tag=blue`) arrives with every value, and the dashboard reports each different one, up to 20 values per click. A repeated UTM tag is reported by its first value.
- **QR codes** encode `https://<short-domain>/<slug>?qr`. The `?qr` is removed before redirecting and recorded, so scans show up as their own source.

---

## Privacy

This is an analytics tool, and it records a lot about each click. Know what's stored before you deploy:

- **IP addresses are stored** with each click, along with ISP, reverse DNS hostname and abuse score, for the click history and reputation checks.
- **Unique visitors** are counted with a hash of your `VISITOR_SALT`, the IP and the user agent. The same IP and browser count as one visitor across any date range.
- **Location** comes from Cloudflare's headers. There's no GeoIP database.
- **Device signals and fingerprints** are collected only on links with detailed tracking turned on, and on every page view of a tracked site. A fingerprint is a hash of browser properties for grouping clicks, not an identifier for a person.
- Every click lives in one SQLite file you control. No data goes to third parties, except IP lookups to AbuseIPDB when you configure a key, and the webhooks you add yourself.
- **Webhooks** send coarse location, device, source and the visitor hash by default. IP addresses and user agents go only to endpoints you turn that on for.

You're responsible for meeting the privacy laws that apply to you (GDPR and similar) when you collect this data.

---

## Development

| Command                        | Description                                                       |
| ------------------------------ | ----------------------------------------------------------------- |
| `bun run dev`                  | Dev server that restarts on changes; the dashboard has HMR        |
| `bun run start`                | Run without watching                                              |
| `bun run verify`               | Format check, lint, type check and tests (CI also runs test:e2e)  |
| `bun test`                     | Run the test suite                                                |
| `bun run test:e2e`             | Browser smoke tests. First: `bunx playwright install chromium`    |
| `bun run typecheck`            | `bun check` (built-in type checker)                               |
| `bun run format`               | Format everything with `bun fmt`                                  |
| `bun run lint` / `lint:fix`    | Lint with the rules in [`bunfig.toml`](./bunfig.toml)             |
| `bun run seed [--clicks 5000]` | Fill the database with sample data                                |
| `bun run backup`               | Consistent copy of the database, keeping the newest `BACKUP_KEEP` |
| `bun run bench`                | Measure redirect latency and throughput                           |
| `bun run bench:queries`        | Compare database query times with `master`                        |

`bun run bench` times cached handlers and then sends HTTP requests to a separate process with a temporary database and external lookups disabled. The default measures throughput with 64 requests in flight. Use `bun run bench --rate 25000 --seconds 6` to measure latency at a fixed arrival rate. This includes time waiting to send during a stall. The benchmark checks the redirect destination and verifies that the saved click count matches the successful requests after shutdown. Client and server share the same machine.

`bench:queries` takes about a minute. It builds a temporary database (the same one every time), then runs this working tree's queries, uncommitted changes included, in turns with those of the commit where the branch left `origin/master`. Pick another starting point with `--base <ref>`, a bigger database with `--clicks`, or more samples with `--rounds`. Compare the two columns of one run, not times from separate runs, and keep the machine otherwise idle.

### Database migrations

Add `src/db/migrations/NNNN_description.sql`, numbered after the last one. It runs once, in its own transaction, on the next boot.

> [!WARNING]
> Never edit a migration after it has been deployed. Add a new one instead.

### Contributing

1. Fork the repository and create a branch.
2. Make your change, with tests.
3. Run `bun run verify` until it passes.
4. Open a pull request.
