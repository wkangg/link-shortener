# Analytics

- Clicks and unique visitors over time.
- Top links, sources, referrers, countries, regions, cities, browsers, operating systems, devices, UTM tags, query parameters and QR scans.
- Click any row to filter the whole dashboard. Export up to 256 MiB per CSV. For larger exports, split the date range.
- Per-click history showing device, browser, location, IP, ISP and abuse score, with relative timestamps.

The overview includes short links and pixels. **Top links** and **QR codes vs links** count only short-link traffic. **Pixel views** groups views by the script or image that recorded them. Select a row to filter the dashboard to that traffic.

## QR codes

Every link has a QR code, as PNG or SVG with custom colors and error correction. Scans are tracked as their own source.

Set **Style** to **Handwritten words** to draw the code as your own words, with small drawings such as hearts and stars around them. You choose the words, which drawings may appear, how many large ones there are, the pen and how messy it looks. Emoji appear only if you type them, among your words or under **Your own emoji or small words**, which also takes small words such as `:3`. Each of your words is written once. **Layout** fills the whole code with them, each line as large as it fits, or keeps them together in the middle. When they fill the code, **Split words across lines** allows larger letters and a simpler code for long words. A short link gives a calmer drawing, and one with `_` in it a busier one. **Detail** sets how many squares the code has. The smallest, 21 × 21, has no square in the bottom right corner and looks the most like handwriting, but it only takes short links and has to be scanned from straight above. If the link or one of your words is too long for the detail you choose, or emoji among your words would keep it from scanning, the code gets more squares. Small words that don't fit are left out, with a note. Your browser remembers the choices. **Redraw** gives another drawing of the same words. **Show squares** fades the drawing and marks which squares should be dark or light when scanned. Downloads don't include the marks. **Leftover squares** sets what covers the dark squares that no word or drawing reaches: squiggles are calmest, or choose small drawings or dots.

A handwritten code is harder to scan than a plain one, so test it with a phone at its final size before printing many. If it's slow to scan, move **Neater ↔ easier to scan** to the right, use fewer words or print it larger.

## Searchable click history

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

Terms are AND-ed, except that the same field twice matches either value (`os:ios os:android`). `is:`, `has:`, negated terms and numeric ranges are always AND-ed. `||`, `&&` and brackets combine terms explicitly. The search filters the totals, chart, top lists, history and CSV export together.

## Traffic quality

| Category                 | Default | How it's detected                                                                          |
| ------------------------ | ------- | ------------------------------------------------------------------------------------------ |
| Bots and crawlers        | Hidden  | User agent                                                                                 |
| Datacenter / hosting IPs | Hidden  | Reverse DNS, plus AbuseIPDB usage type when it's configured                                |
| Scrapers                 | Hidden  | Automated behavior without a bot UA: `navigator.webdriver`, software GPU, missing headers… |
| Abusive IPs              | Hidden  | [AbuseIPDB](https://www.abuseipdb.com/) confidence score (optional)                        |
| VPN, Tor and relays      | Shown   | Public Tor and iCloud Private Relay lists, Cloudflare WARP ranges, VPN-like behavior       |

Each category has its own toggle, and a search like `is:bot` overrides the default.

## Detailed device tracking

Detailed tracking is opt-in per link. When you turn it on, visitors see a short page instead of a bare redirect. The page reads what only the browser knows. Browsers with JavaScript off get an immediate meta refresh. Each link picks a tracking priority:

- **Speed** (default): visitors are sent on right away and the page records while the destination loads, so tracking adds almost no delay. A fast destination can cut the slowest checks short; those clicks are marked `partial` (search `is:partial`).
- **Complete data**: the page sends the report before forwarding. It normally waits up to 0.5 s after the synchronous checks for other results. Bluetooth is included if ready but never delays forwarding on its own. Any unfinished check marks the click `partial`.

It records:

- OS version, screen size, orientation, GPU, RAM, CPU cores, touch points, network type and battery
- Private browsing and ad-blocker detection
- A **device fingerprint** that groups one device's clicks across days and IP changes, built from the browser version, languages, regional formats, timezone, display, GPU and WebGL details, keyboard layout, media codecs, installed fonts and browser settings
- Per click: canvas, audio and math hashes, speech voices, emoji version, display features (HDR, color gamut, pointer), cameras and microphones, permissions, multiple monitors, WebGPU adapter and window size

## Privacy

This is an analytics tool, and it records a lot about each click. Know what's stored before you deploy:

- **IP addresses are stored** with each click, along with ISP, reverse DNS hostname and abuse score, for the click history and reputation checks.
- **Unique visitors** are counted with a hash of your `VISITOR_SALT`, the IP and the user agent. The same IP and browser count as one visitor across any date range.
- **Location** comes from Cloudflare's headers. There's no GeoIP database.
- **Device signals and fingerprints** are collected only on links with detailed tracking turned on, and on pages that run the [site tracking script](./site-tracking.md). The fingerprint starts as a hash of request headers and incorporates browser properties when the device report arrives. It groups clicks and cannot reliably identify a person. Plain redirects and image pixels still count toward unique visitors.
- Every click lives in one SQLite file you control. No data goes to third parties, except reverse DNS lookups of visitor IPs through the server's DNS resolver, IP lookups to AbuseIPDB when you configure a key, and the webhooks you add yourself.
- **Webhooks** send coarse location, device, source and the visitor hash by default. IP addresses, ISPs and user agents go only to endpoints you turn that on for.

You're responsible for meeting the privacy laws that apply to you (GDPR and similar) when you collect this data.

[Back to the README](../README.md)
