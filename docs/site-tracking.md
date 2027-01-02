# Site tracking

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

- **What's recorded.** Loading the script records the view, from the same headers as a redirect, with the page's URL and referrer. The script then runs the device checks that [detailed device tracking](./analytics.md#detailed-device-tracking) runs, and reports them as the page loads. Nothing on the page waits for it.
- **Pages.** A pixel's dashboard adds a **Pages** panel, and `page:/pricing` searches by path. Query parameters on the page (UTM tags and others) are reported as they are for links.
- **Referrers.** Moving between the site's own pages isn't counted as a referral.
- **Either URL form.** The id can be in the path (`/_/t/<id>.js`, `/_/p/<id>.gif`) or the query (`/_/t.js?id=<id>`, `/_/p.gif?id=<id>`). They behave the same.
- **Emails.** Emails can't run scripts, so a pixel can also be an image for them, turned on with **Record views with an image** under **Emails** on its page or in its editor (off by default, since anyone with its address can add views; `has:image` finds the pixels that have it on), `<img src="https://s.example/_/p/<id>.gif?v=e">`. Each open is recorded from the image request alone: no referrer, page or device report. Mail apps that load images through their own servers (Gmail) or ahead of time (Apple Mail Privacy Protection) report the provider's location and network, and Apple's can count unopened emails.
- **Without JavaScript.** The pixel's page can also show an optional `<noscript>` image to paste right after `<body>`, so visitors with JavaScript off are counted too. It's the same image as for emails, so it records only while that's on, and its views have no page, referrer or device report.
- **What recorded each view.** The **Script tag vs images** panel (in place of QR codes, which pixels don't have) splits views into the script tag, email opens and the `<noscript>` image (their snippets add `?v=e` and `?v=n`; an image without either, such as one in an email sent before, shows as unknown), and `via:email`, `via:script` or `via:noscript` searches by it. Views recorded before this was kept show as unknown, except script-tag views that got a device report token (every visitor but bots), which are backfilled.
- **Everything else is shared with links:** tags, archiving (an archived pixel stops recording), search, CSV export and webhooks. A pixel's views are sent as `link.clicked` with `link.kind` set to `pixel`, its label in `link.title`, `link.shortUrl` null, `link.url` empty, the path in `click.page` and `click.via` set to `script`, `email`, `noscript` or null when unknown.
- **Content-Security-Policy.** The script doesn't use `eval` and is served with `Cross-Origin-Resource-Policy: cross-origin`. A site with a CSP must allow the short domain in `script-src` and `connect-src` (and `img-src`, or `default-src` if it has none, for the `<noscript>` image), and also allow the inline loader in `script-src` with a nonce or a hash (or `'unsafe-inline'`). A site that enforces Trusted Types (`require-trusted-types-for 'script'`) needs a `default` policy whose `createScriptURL` allows the short domain's script URL (and `default` allowed by its `trusted-types` directive), since the loader assigns a plain string to `script.src`. A named policy works only if you edit the loader to pass the URL through it.
- **Privacy.** The page's `#fragment` is never sent, and query parameters whose names look like secrets (`token`, `code`, `password`, `session`, `key`, `email`, …, also as `resetToken` or `user[email]`) aren't stored, on the page or the referrer.
- **Ad blockers.** Some block beacons to other sites, so the script reports with `sendBeacon` only when the short domain is on the same site as the page (`t.shop.example` for `www.shop.example`), and with a `keepalive` fetch otherwise. Browsers without `keepalive` (Firefox before 133) always use `sendBeacon`. If a proxy serves the script from the site's own subdomain, it must keep the `Host` header, since reports go to that host.
- **Page speed.** The script waits until the page has loaded and the browser is idle before running its device checks, and a prerendered page counts only once it's opened.
- One view per page load. Single-page apps that change pages with `history.pushState` count only the first page.

## Sessions and events

The script tag also reports what visitors do, shown on the pixel's page. No setup is needed for:

- **Sessions.** A visit ends after 30 minutes without activity; the next page opened after that starts a new one. A random session id is kept in the site's `localStorage` (`wksessid`); if storage is blocked, each page view is its own session. A bounce is a session with one page view under 10 seconds where the visitor did nothing.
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
| `checkout_completed` (server only)                                                        | Checkout and campaign conversions     |
| `search_submitted`                                                                        | Searches (`label` is the search)      |
| `page_viewed`-style names ending in `_viewed`, e.g. `product_viewed`, `collection_viewed` | Events, without preventing a bounce   |

### Multiple pixels on one page

Pixels share the site's `wksessid` in local storage. Each pixel records its own page view, time on page and clicks. By default, **every pixel receives your custom events**, including events queued before its script loads. The page keeps up to 500 custom events in memory for late scripts.

To send an event to just one pixel, put its id third. This works even if another pixel loads first. Pixel ids are case-insensitive.

```js
(window.pixelq = window.pixelq || []).push(['checkout_started', {}, 'shop']);
```

Send `checkout_started` only to the pixel that will receive the purchase. Otherwise, the other pixels can count the checkout as abandoned after an hour.

Use `window.pixelq?.viewFor?.('shop')` to get the matching view id. If that pixel hasn't loaded, the result is `undefined`. Never fall back to `window.pixelq?.view` on a multi-pixel page. It refers to the only pixel loaded so far and becomes `undefined` once a second pixel loads.

### Purchases

**Purchases come from your server**, since anyone can forge what a browser sends. Set [`EVENTS_KEY`](./deployment.md#optional). When checkout starts, pass the view id to your server (`window.pixelq?.view` for a single pixel, or `window.pixelq?.viewFor?.('shop')` for a specific pixel). Skip the report if the id is missing. Once the order is paid, send:

```sh
curl https://s.example/_/events -H "Authorization: Bearer $EVENTS_KEY" \
  -d '{"v":"<view>","e":[{"i":"<order id>","n":"checkout_completed","p":{"value":4998,"currency":"USD"}}]}'
```

An order id (letters, digits, `-` and `_`) counts once per site. Keep the same id on retries, even if the buyer opened several pages. The first saved amount and currency stand.

- **204** confirms that each purchase in an authenticated report was saved or already recorded for that site. Without the Authorization header, the endpoint treats the report as browser traffic and ignores purchases, even when it returns **204**.
- **503** means the queue was full or a write failed. Retry after a delay with the same order id. Do the same after any other 5xx response or a network error.
- **404** means Linklytica couldn't find the view, for example after the pixel was deleted. Check the view id before resending.
- **400** means the report is invalid. A purchase needs a whole-number `value` and a `currency`.
- **401** means the events key was rejected.

A checkout is **abandoned** when an hour passes without a purchase in that session. Buyers whose browser blocks the script or who arrive while the view queue is full may have no view id, so your payment provider's total can be higher.

Each step in **Checkout** counts tracked sessions once, even when a buyer places several orders. **Sales** includes orders without a session. The panel shows their count separately and leaves percentages blank when there are no tracked sessions.

Clicking an event searches for the visits that had it: `event:checkout_started -event:checkout_completed` lists checkouts without a purchase, including ones still in progress. `engaged:>=30` and `session:` search by seconds on the page and by visit. Events aren't in the CSV export. A [webhook](./webhooks.md) can be sent for each one you choose, but its filter can't use `event:` or `engaged:`.

## Campaign conversions

The pixel dashboard groups sessions by the **first recorded page** on that pixel. A visit that opens `/?utm_source=letter&utm_campaign=launch` and pays on `/cart` credits `launch` from `letter`. A later tag doesn't replace the first one. The table shows the ten largest groups by sessions, breaking ties by orders.

- **Buyers** counts sessions with at least one completed order. Conversion is buyers divided by sessions. Two orders in one session count as one buyer and two orders. The same person can count again on another visit.
- **Revenue** adds order values separately for each currency. A repeated order id counts once per pixel. An order missing its value or currency counts toward orders but contributes no revenue.
- **Filters** select a session when any of its pages matches. The first page can be outside the date range or search. Orders count when their page falls inside the date range and passes the traffic settings, even if only the landing page matched the search. A search that rules traffic out, such as `-is:bot`, also leaves out orders from it. This can differ from the Checkout panel, which sums sales on matching pages only. A late report counts against its page's date.
- **No campaign** means the first page had no `utm_campaign`. The source uses `utm_source`, then the recorded referrer. **Direct / unknown** includes visits where the browser hid the referrer. **No session recorded** shows orders whose own page matched but had no session id. They contribute no sessions, buyers or conversion rate.

Only recorded views in the same session on the same pixel can be connected. Missing page reports, blocked storage or a new session can break attribution. The report uses existing page views and events and collects nothing extra.

## Custom funnels

The **Funnel** panel on a pixel's page counts sessions that did up to 10 events in the order you choose, such as `product_viewed`, `product_added_to_cart`, then `checkout_started`. Each step shows how many sessions reached it, the share of all sessions and of the previous step, and how many dropped off. The list offers the 200 most frequent events that match the filters.

- **Order.** Other events can happen in between. Choosing an event twice needs it to happen twice. Events at the same millisecond count in the order they were stored.
- **Missing steps.** A session that skips a step stops at the one before it, even if it did the later ones.
- **Sessions.** Steps can be on different pages, but not in different sessions or on different pixels. Views that never reported a session are left out, so a step can be lower than in the Events panel.
- **Filters.** Unlike Campaign conversions, only events on page views that match the date range and search count. To filter whole visits, search for `event:` or `session:`.

[Back to the README](../README.md)
