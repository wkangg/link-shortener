<div align="center">

# Linklytica

**A fast, self-hosted link shortener with built-in analytics.**

One Bun process, one SQLite file. Short links run on a dedicated worker and never set cookies.

[![CI](https://github.com/wkangg/linklytica/actions/workflows/ci.yml/badge.svg)](https://github.com/wkangg/linklytica/actions/workflows/ci.yml)
[![Bun](https://img.shields.io/badge/runtime-Bun-f9f1e1?logo=bun&logoColor=black)](https://bun.com)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![SQLite](https://img.shields.io/badge/database-SQLite-003b57?logo=sqlite&logoColor=white)](https://sqlite.org)
[![Docker](https://img.shields.io/badge/deploy-Docker-2496ed?logo=docker&logoColor=white)](./Dockerfile)

[Quick start](#quick-start) · [Deployment](./docs/deployment.md) · [Development](./docs/development.md)

</div>

## Quick start

Requires [Bun](https://bun.com) 1.5.0 or later.

```sh
git clone https://github.com/wkangg/linklytica.git
cd linklytica
bun install
bun run dev
```

1. Open the [dashboard](http://localhost:3001) and paste a destination URL.
2. Enter `demo` as the custom slug and click **Shorten**.
3. Visit [localhost:3000/demo](http://localhost:3000/demo), then check the click in the dashboard.

The short domain returns `404` at `/` until you create a link with the slug `/`.

> [!WARNING]
> By default, anyone on your local network can access the development dashboard. Set up [Cloudflare Access](./docs/deployment.md#cloudflare) before exposing it through a tunnel or proxy.

## Features

- **Short links and QR codes.** Choose a slug and expiration date. Download a custom QR code as PNG or SVG, plain or handwritten from your own words, and see scans as a separate traffic source.
- **[Analytics](./docs/analytics.md).** Explore clicks and unique visitors by source, location, device or campaign. Search click history, filter bot traffic and export results to CSV.
- **[Site tracking](./docs/site-tracking.md).** Add a script tag to track page views, sessions, searches and abandoned checkouts. Use an image pixel for email opens.
- **[Webhooks](./docs/webhooks.md).** Send clicks and site events to Discord or deliver them as signed JSON to your own endpoint. Filter by link, tag or visitor.

Clicks include IP addresses. Detailed device tracking is opt-in per link. The site tracking script collects device fingerprints by default. See [what gets stored and shared](./docs/analytics.md#privacy).

## Deployment

Production requires separate origins for short links and the dashboard, plus Cloudflare Access for the dashboard. The [deployment guide](./docs/deployment.md) covers environment variables, Docker, Cloudflare and backups.

## Development

Run `bun run verify` to check formatting, lint, types and tests. See the [development guide](./docs/development.md) for browser tests, benchmarks, migrations and the [architecture](./docs/development.md#architecture).
