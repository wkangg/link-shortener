# Webhooks

Add endpoints under **Settings → Webhooks**, or from a link's page with **Webhooks → Add a webhook for this link**.

- **What to send:** clicks and page views, [site events](./site-tracking.md#sessions-and-events) by name (including your own), or both. New endpoints start with clicks only.
- **Which links:** each endpoint is for **every link and site**, or **only the ones you choose**: specific ones, any with certain tags, or both. To pick which webhooks a link sends to, open the link's page and click **Webhooks**. That shows a switch for each endpoint that isn't for every link and site.
- **Which visitors:** **Only visitors matching** takes a [click-history search](./analytics.md#searchable-click-history) and skips clicks that don't match. A site event is checked by the page view it happened on. It starts as `-is:bot -is:datacenter -is:scraper -is:abusive`, leaving out what the dashboard hides by default; add terms like `region:ontario` or `-is:vpn`, or clear it to send everything. Endpoints with a filter wait 10 seconds per click or event so late verdicts (VPN, hostname, abuse score) are in, and longer when the filter reads a verdict still to come: up to 10 minutes for the IP lookup, and up to about 11 minutes for a scraper or VPN verdict on a tracked click whose browser doesn't report back. Fields from the device report (`ram:`, `gpu:`, `is:private`, …) are checked as they stand then, so a late report isn't seen.

**Send test** checks the connection, and **Delivery log** shows what was sent and lets you send failed events again.

## Discord

1. In Discord, open the channel's settings and go to **Integrations → Webhooks → New Webhook**. Copy its URL.
2. Paste the URL into **Add webhook**. It's recognized as Discord automatically.

Each click becomes an embed with location, source, device, UTM tags and any traffic flags. Each site event becomes one titled like "Completed checkout · $49.98 · Shop · Toronto, CA · from Instagram". What arrives together is batched into one message (10 embeds at most, with a summary for the rest; purchases are summarized last), and Discord's rate limits are respected. If the webhook is deleted in Discord, the endpoint turns itself off.

## Any other URL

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
            "kind": "link",
            "slug": "GitHub",
            "shortUrl": "https://s.example/GitHub",
            "url": "https://github.com/example",
            "title": null,
            "tags": ["dev"]
        },
        "click": {
            "id": 98123,
            "ts": "2026-10-17T12:00:00.000Z",
            "page": null,
            "via": null,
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

## Delivery

- **Delivery can fail or repeat.** Queued webhooks survive restarts because they're stored in the same transaction as the click or site event. Use `webhook-id` to drop duplicates. Reporting the same purchase again won't queue another webhook.
- **Limits on pages.** A page view can queue 50 site events per endpoint. Each site can have 1,000 waiting for their first try per endpoint (3,000 including retries). Extra events are stored without queuing a webhook. Events sent with `EVENTS_KEY` bypass these limits.
- **When delivery starts.** Endpoints with a filter wait at least 10 s for late verdicts. Those without a filter are usually ready within a second, or after 5 s if a device report may still come. A backlog can delay delivery further.
- **Edits apply to what's waiting.** Clicks and events queued for links, sites or events you've since removed from an endpoint are skipped.
- **Retries.** A non-2xx response or a timeout (10 s) is retried after 1 min, 5 min, 30 min, 2 h, 6 h and 12 h. After that the event is marked failed. An endpoint that has failed for 3 days straight is turned off once an event runs out of retries; changing a signed JSON URL, or switching to a different Discord webhook, starts the 3 days over. If a full queue drops an event that has already failed, the next failure is enough.
- **Private networks are refused.** In production, URLs that resolve to loopback, private or link-local addresses are rejected when saved and again before every send.

### Queue limits and recovery

About once a minute, maintenance trims the queue to **100,000 pending deliveries across all endpoints**, including retries. It can grow larger between passes. Each endpoint's copy counts separately.

Maintenance keeps `checkout_completed` notifications first, then fills any remaining space with other events. Within each group it keeps each endpoint's newest queued delivery, then each endpoint's second newest, and so on. Newer rows win ties. Purchases can be dropped only when pending purchase notifications alone exceed 100,000. Other events sent with `EVENTS_KEY` have ordinary priority.

Each affected endpoint gets a server log warning with the number dropped and how many had zero recorded attempts. Dropped deliveries are marked **Failed** with `Dropped: too many pending events`. The order stays in the database. A request may already be in flight, so check the receiver for duplicates before replaying.

Finished deliveries are kept for **7 days**. Once the backlog clears, check the endpoint's URL and filters, enable it and choose **Delivery log → Send again**. The log shows the latest 50 deliveries. For older drops, find the delivery on a recent read-only database copy and send an authenticated `POST /api/webhook-events/<id>/retry` to the dashboard using `webhook_events.id`. The retry keeps the original `webhook-id`.

```sql
SELECT id, endpoint_id, event_id, attempts, finished_at
FROM webhook_events
WHERE status = 'failed' AND last_error = 'Dropped: too many pending events'
ORDER BY finished_at DESC, id DESC;
```

[Back to the README](../README.md)
