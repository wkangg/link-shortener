import { afterAll, beforeEach, describe, expect, test } from 'bun:test';

import { StaleEditError } from '../src/dashboard/revision.ts';
import { openDatabase } from '../src/db/client.ts';
import type {
    ApiError,
    Link,
    LinkListResponse,
    WebhookEndpoint,
    WebhookEndpointCreated,
    WebhookEventRow,
    WebhookSecretResponse
} from '../src/shared/types.ts';
import { EndpointRepo } from '../src/webhooks/endpoints.ts';
import { WebhookOutbox } from '../src/webhooks/outbox.ts';
import { sign } from '../src/webhooks/sign.ts';
import { WebhookUrlError } from '../src/webhooks/url.ts';
import { testApp } from './helpers.ts';

const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
const replies: number[] = [];
const t = testApp({
    webhookFetch: (url, init) => {
        sent.push({
            url,
            headers: init.headers as Record<string, string>,
            body: init.body as string
        });
        return Promise.resolve(new Response(null, { status: replies.shift() ?? 204 }));
    }
});
afterAll(() => t.close());
beforeEach(() => {
    sent.length = 0;
    replies.length = 0;
    t.db.run('DELETE FROM webhook_endpoints');
    t.app.outbox.refresh();
});

const DISCORD_URL = 'https://discord.com/api/webhooks/123456789/abc-DEF_ghi';

async function send<T>(
    method: string,
    path: string,
    body?: unknown
): Promise<{ status: number; body: T }> {
    const res = await t.api(path, {
        method,
        ...(body !== undefined && { body: JSON.stringify(body) })
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

async function statusOf(method: string, path: string, body?: unknown): Promise<number> {
    const res = await send(method, path, body);
    return res.status;
}

async function crawl(): Promise<number | undefined> {
    await t.click('/crawled', { 'user-agent': 'Googlebot/2.1' });
    t.app.clicks.flush();
    return t.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM webhook_events').get()?.n;
}

const create = (body: Record<string, unknown>) =>
    send<WebhookEndpointCreated>('POST', '/api/webhooks', body);

describe('webhook endpoints API', () => {
    test('needs auth', async () => {
        t.auth.signedIn = false;
        try {
            expect(await t.status('/api/webhooks')).toBe(401);
        } finally {
            t.auth.signedIn = true;
        }
    });

    test('create shows the secret once; reads never include it', async () => {
        const created = await create({ url: 'https://hooks.example/in', description: 'Zapier' });
        expect(created.status).toBe(201);
        expect(created.body).toMatchObject({
            kind: 'standard',
            url: 'https://hooks.example/in',
            description: 'Zapier',
            enabled: true,
            allLinks: true,
            links: [],
            tags: [],
            filter: '-is:bot -is:datacenter -is:scraper -is:abusive',
            includeIp: false,
            counts: { pending: 0, delivered: 0, skipped: 0, failed: 0 },
            lastEvent: null
        });
        expect(created.body.secret).toMatch(/^whsec_/);

        const list = await send<WebhookEndpoint[]>('GET', '/api/webhooks');
        expect(list.body).toHaveLength(1);
        expect(list.body[0]).not.toHaveProperty('secret');
        const one = await send<WebhookEndpoint>('GET', `/api/webhooks/${created.body.id}`);
        expect(one.body).not.toHaveProperty('secret');
        expect(t.app.outbox.active).toBe(true);
    });

    test('Discord URLs are detected, need no secret and come back masked', async () => {
        const created = await create({ url: DISCORD_URL });
        expect(created.status).toBe(201);
        expect(created.body).toMatchObject({
            kind: 'discord',
            url: 'https://discord.com/api/webhooks/123456789/••••',
            secret: null
        });
        const list = await send<WebhookEndpoint[]>('GET', '/api/webhooks');
        expect(JSON.stringify(list.body)).not.toContain('abc-DEF_ghi');

        const rotate = await send<ApiError>('POST', `/api/webhooks/${created.body.id}/secret`);
        expect(rotate.status).toBe(400);
    });

    test('bad input is rejected with field errors', async () => {
        const notUrl = await send<ApiError>('POST', '/api/webhooks', { url: 'nope' });
        expect(notUrl.status).toBe(400);
        expect(notUrl.body.issues?.[0]?.path).toBe('url');

        const ftp = await send<ApiError>('POST', '/api/webhooks', { url: 'ftp://hooks.example' });
        expect(ftp.status).toBe(400);

        const notDiscord = await send<ApiError>('POST', '/api/webhooks', {
            url: 'https://hooks.example/in',
            kind: 'discord'
        });
        expect(notDiscord.status).toBe(400);
        expect(notDiscord.body.error).toContain('discord.com/api/webhooks');

        // `skip` was folded into `filter`.
        const skip = await send<ApiError>('POST', '/api/webhooks', {
            url: 'https://hooks.example/in',
            skip: ['bot']
        });
        expect(skip.status).toBe(400);

        const extra = await send<ApiError>('POST', '/api/webhooks', {
            url: 'https://hooks.example/in',
            secret: 'whsec_x'
        });
        expect(extra.status).toBe(400);
    });

    test('a filter is checked, saved, and cleared when blank', async () => {
        const bad = await send<ApiError>('POST', '/api/webhooks', {
            url: 'https://hooks.example/in',
            filter: 'colour:red'
        });
        expect(bad.status).toBe(400);
        expect(bad.body.issues?.[0]?.path).toBe('filter');
        expect(bad.body.error).toContain('Unknown search field');

        const unfinished = await send<ApiError>('POST', '/api/webhooks', {
            url: 'https://hooks.example/in',
            filter: 'region:'
        });
        expect(unfinished.status).toBe(400);
        expect(unfinished.body.issues?.[0]?.path).toBe('filter');

        for (const filter of ['region:"', '-is:bot region:"new york', 'region:=', '-region:=']) {
            const open = await send<ApiError>('POST', '/api/webhooks', {
                url: 'https://hooks.example/in',
                filter
            });
            expect(open.status).toBe(400);
            expect(open.body.issues?.[0]?.path).toBe('filter');
        }

        const blank = await create({ url: 'https://hooks.example/in', filter: 'region:=""' });
        expect(blank.body.filter).toBe('region:=""');

        // Operators with nothing to search for would send every click; blank means that.
        for (const filter of ['()', '||', '-(']) {
            const nothing = await send<ApiError>('POST', '/api/webhooks', {
                url: 'https://hooks.example/in',
                filter
            });
            expect(nothing.status).toBe(400);
            expect(nothing.body.issues?.[0]?.path).toBe('filter');
        }

        const created = await create({
            url: 'https://hooks.example/in',
            filter: ' region:ontario '
        });
        expect(created.body.filter).toBe('region:ontario');
        const cleared = await send<WebhookEndpoint>('PATCH', `/api/webhooks/${created.body.id}`, {
            filter: '  '
        });
        expect(cleared.body.filter).toBeNull();
    });

    test('update, turn off (skipping the queue) and back on', async () => {
        const created = await create({ url: 'https://hooks.example/in', filter: null });
        const id = created.body.id;
        const updated = await send<WebhookEndpoint>('PATCH', `/api/webhooks/${id}`, {
            description: 'CRM',
            tags: ['Promo', 'promo'],
            filter: '-is:bot -is:vpn',
            includeIp: true
        });
        expect(updated.body).toMatchObject({
            description: 'CRM',
            tags: ['promo'],
            filter: '-is:bot -is:vpn',
            includeIp: true
        });

        t.db
            .query(
                `INSERT INTO webhook_events (endpoint_id, event_id, due_at, created_at)
             VALUES (?, 'evt_x', 9e15, 0)`
            )
            .run(id);
        t.db
            .query(
                "UPDATE webhook_endpoints SET disabled_reason = 'x', failing_since = 1 WHERE id = ?"
            )
            .run(id);
        const off = await send<WebhookEndpoint>('PATCH', `/api/webhooks/${id}`, { enabled: false });
        expect(off.body).toMatchObject({ enabled: false, counts: { pending: 0, skipped: 1 } });
        expect(t.app.outbox.active).toBe(false);

        const on = await send<WebhookEndpoint>('PATCH', `/api/webhooks/${id}`, { enabled: true });
        expect(on.body).toMatchObject({ enabled: true, disabledReason: null, failingSince: null });
        expect(t.app.outbox.active).toBe(true);

        expect(await statusOf('PATCH', '/api/webhooks/999', { enabled: true })).toBe(404);
    });

    test('an endpoint can be limited to chosen links, and links toggled one at a time', async () => {
        const a = await send<Link>('POST', '/api/links', { url: 'https://a.example', slug: 'wa' });
        const b = await send<Link>('POST', '/api/links', { url: 'https://b.example', slug: 'wb' });

        const created = await create({ url: 'https://hooks.example/in', links: [a.body.id] });
        expect(created.body).toMatchObject({
            allLinks: false,
            links: [{ id: a.body.id, slug: 'wa' }],
            tags: []
        });
        const id = created.body.id;

        const added = await send<WebhookEndpoint>('PUT', `/api/webhooks/${id}/links/${b.body.id}`);
        expect(added.body.links.map(l => l.slug)).toEqual(['wa', 'wb']);
        const removed = await send<WebhookEndpoint>(
            'DELETE',
            `/api/webhooks/${id}/links/${a.body.id}`
        );
        expect(removed.body.links.map(l => l.slug)).toEqual(['wb']);
        const empty = await send<WebhookEndpoint>(
            'DELETE',
            `/api/webhooks/${id}/links/${b.body.id}`
        );
        expect(empty.body).toMatchObject({ allLinks: false, links: [] });

        const replaced = await send<WebhookEndpoint>('PATCH', `/api/webhooks/${id}`, {
            links: [b.body.id, a.body.id]
        });
        expect(replaced.body.links.map(l => l.slug)).toEqual(['wa', 'wb']);
        const all = await send<WebhookEndpoint>('PATCH', `/api/webhooks/${id}`, { allLinks: true });
        expect(all.body.allLinks).toBe(true);
        expect(await statusOf('PUT', `/api/webhooks/${id}/links/${a.body.id}`)).toBe(409);

        const missing = await send<ApiError>('POST', '/api/webhooks', {
            url: 'https://hooks.example/in',
            links: [999_999]
        });
        expect(missing.status).toBe(400);
        expect(missing.body.error).toContain('999999');
        expect(
            await statusOf('PATCH', `/api/webhooks/${id}`, { allLinks: false, links: [999_999] })
        ).toBe(400);
        await send('PATCH', `/api/webhooks/${id}`, { allLinks: false });
        expect(await statusOf('PUT', `/api/webhooks/${id}/links/999999`)).toBe(400);
        expect(await statusOf('PUT', `/api/webhooks/999999/links/${a.body.id}`)).toBe(404);

        expect(await statusOf('DELETE', `/api/links/${a.body.id}`)).toBe(204);
        expect(await statusOf('DELETE', `/api/links/${b.body.id}`)).toBe(204);
    });

    test('link assignments and webhook settings share a revision', async () => {
        const { body: link } = await send<Link>('POST', '/api/links', { url: 'https://a.example' });
        const { body: hook } = await create({ url: 'https://hooks.example/in', allLinks: false });
        const path = `/api/webhooks/${hook.id}`;
        const assignment = `${path}/links/${link.id}`;
        const headers = { 'If-Match': `"${hook.updatedAt}"` };
        expect(
            await t.status(assignment, { method: 'PUT', headers: { 'If-Match': 'invalid' } })
        ).toBe(400);
        expect(await t.status(assignment, { method: 'PUT', headers })).toBe(200);
        const assigned = await t.get<WebhookEndpoint>(path);
        expect(assigned.links).toEqual([{ id: link.id, slug: link.slug }]);
        expect(await t.status(assignment, { method: 'DELETE', headers })).toBe(412);
        expect(
            await t.status(path, {
                method: 'PATCH',
                headers,
                body: JSON.stringify({ links: [], includeIp: true })
            })
        ).toBe(412);
        expect(await t.get<WebhookEndpoint>(path)).toEqual(assigned);
        await send('DELETE', `/api/links/${link.id}`);
        const afterDelete = await t.get<WebhookEndpoint>(path);
        expect(afterDelete.links).toEqual([]);
        expect(afterDelete.updatedAt).toBeGreaterThan(assigned.updatedAt);
    });

    test('the links list says which webhooks each link was chosen for', async () => {
        const a = await send<Link>('POST', '/api/links', { url: 'https://a.example', slug: 'la' });
        const b = await send<Link>('POST', '/api/links', {
            url: 'https://b.example',
            slug: 'lb',
            tags: ['launch']
        });
        const c = await send<Link>('POST', '/api/links', { url: 'https://c.example', slug: 'lc' });
        const direct = await create({ url: 'https://hooks.example/a', links: [a.body.id] });
        const tagged = await create({
            url: 'https://hooks.example/b',
            description: 'Launch',
            tags: ['launch'],
            links: [b.body.id]
        });
        const every = await create({ url: 'https://zap.example/every', description: 'Zapier' });
        await send('PATCH', `/api/webhooks/${tagged.body.id}`, { enabled: false });

        const list = await send<LinkListResponse>('GET', '/api/links?limit=500');
        const of = (id: number) => list.body.links.find(l => l.id === id)?.webhooks;
        const zapier = { id: every.body.id, name: 'Zapier', enabled: true, allLinks: true };
        expect(of(a.body.id)).toEqual([
            { id: direct.body.id, name: 'hooks.example', enabled: true, allLinks: false },
            zapier
        ]);
        expect(of(b.body.id)).toEqual([
            { id: tagged.body.id, name: 'Launch', enabled: false, allLinks: false },
            zapier
        ]);
        expect(of(c.body.id)).toEqual([zapier]);

        for (const link of [a, b, c]) await send('DELETE', `/api/links/${link.body.id}`);
    });

    test('the links search finds links by webhook and by tracking', async () => {
        const a = await send<Link>('POST', '/api/links', {
            url: 'https://a.example',
            slug: 'sa',
            trackDevice: true
        });
        const b = await send<Link>('POST', '/api/links', {
            url: 'https://b.example',
            slug: 'sb',
            tags: ['launch']
        });
        const c = await send<Link>('POST', '/api/links', { url: 'https://c.example', slug: 'sc' });
        await create({
            url: 'https://hooks.example/a',
            description: 'Promo launch',
            links: [a.body.id]
        });
        await create({ url: DISCORD_URL, tags: ['launch'] });

        const slugs = async (q: string) => {
            const res = await send<LinkListResponse>(
                'GET',
                `/api/links?limit=500&q=${encodeURIComponent(q)}`
            );
            return res.body.links
                .map(l => l.slug)
                .filter(s => ['sa', 'sb', 'sc'].includes(s))
                .toSorted();
        };
        expect(await slugs('has:webhook')).toEqual(['sa', 'sb']);
        expect(await slugs('-has:webhook')).toEqual(['sc']);
        expect(await slugs('webhook:promo')).toEqual(['sa']);
        expect(await slugs('webhook:"promo launch"')).toEqual(['sa']);
        expect(await slugs('webhook:discord')).toEqual(['sb']);
        expect(await slugs('webhook:hooks.example')).toEqual(['sa']);
        expect(await slugs('has:tracking')).toEqual(['sa']);
        // A field with nothing after it yet (typing) filters nothing.
        expect(await slugs('has:')).toEqual(['sa', 'sb', 'sc']);
        expect(await slugs('has:tracking webhook:')).toEqual(['sa']);
        expect(await slugs('-has:tracking has:webhook')).toEqual(['sb']);
        const every = await create({ url: 'https://zap.example/every', description: 'Zapier' });
        expect(await slugs('has:webhook')).toEqual(['sa', 'sb', 'sc']);
        expect(await slugs('-has:webhook')).toEqual([]);
        expect(await slugs('webhook:zap')).toEqual(['sa', 'sb', 'sc']);
        await send('DELETE', `/api/webhooks/${every.body.id}`);
        expect(await slugs('slug:s')).toEqual(['sa', 'sb', 'sc']);
        expect(await slugs('slug:=SB')).toEqual(['sb']);
        expect(await slugs('destination:c.example')).toEqual(['sc']);
        expect(await slugs('url:=https://a.example')).toEqual(['sa']);
        expect(await slugs('url:=a.example')).toEqual([]);
        await send('PATCH', `/api/links/${b.body.id}`, { title: 'Spring launch' });
        expect(await slugs('title:spring')).toEqual(['sb']);
        expect(await slugs('title:"spring launch"')).toEqual(['sb']);
        // Links without a title count as not matching, so -title: keeps them.
        expect(await slugs('-title:spring')).toEqual(['sa', 'sc']);
        expect(await slugs('tag:launch')).toEqual(['sb']);
        expect(await slugs('tag:#LAUN')).toEqual(['sb']);
        expect(await slugs('tag:=laun')).toEqual([]);
        expect(await slugs('has:tag')).toEqual(['sb']);
        expect(await slugs('-has:tag')).toEqual(['sa', 'sc']);
        expect(await slugs('title:example')).toEqual([]);
        expect(await slugs('b.example')).toEqual(['sb']);
        expect(await slugs('https://c.example')).toEqual(['sc']);
        expect(await slugs('slug:=sa || slug:=sc')).toEqual(['sa', 'sc']);
        expect(await slugs('(has:tag || has:tracking) && -slug:=sa')).toEqual(['sb']);
        expect(await slugs('slug:=sa slug:=sc')).toEqual(['sa', 'sc']);
        expect(await slugs('url:a.example destination:c.example')).toEqual(['sa', 'sc']);
        expect(await slugs('slug:=sa slug:=sc has:tracking')).toEqual(['sa']);

        const bad = await send<ApiError>('GET', '/api/links?q=has:nope');
        expect(bad.status).toBe(400);
        expect(bad.body.error).toContain('has:tracking');

        for (const link of [a, b, c]) await send('DELETE', `/api/links/${link.body.id}`);
    });

    test('rotating the secret replaces it', async () => {
        const created = await create({ url: 'https://hooks.example/in' });
        const rotated = await send<WebhookSecretResponse>(
            'POST',
            `/api/webhooks/${created.body.id}/secret`
        );
        expect(rotated.status).toBe(200);
        expect(rotated.body.secret).toMatch(/^whsec_/);
        expect(rotated.body.secret).not.toBe(created.body.secret);
    });

    test('a test event is signed with the endpoint secret and shows in the log', async () => {
        const created = await create({ url: 'https://hooks.example/in' });
        const id = created.body.id;
        const queued = await send<WebhookEventRow>('POST', `/api/webhooks/${id}/test`);
        expect(queued.status).toBe(202);
        expect(queued.body).toMatchObject({ type: 'webhook.test', status: 'pending' });

        await t.app.webhooks.tick();
        expect(sent).toHaveLength(1);
        const [req] = sent;
        if (!req || !created.body.secret) throw new Error('not sent');
        expect(JSON.parse(req.body)).toMatchObject({ type: 'webhook.test' });
        const ts = Number(req.headers['webhook-timestamp']);
        expect(req.headers['webhook-signature']).toBe(
            sign(created.body.secret, queued.body.eventId, ts, req.body)
        );

        const events = await send<WebhookEventRow[]>('GET', `/api/webhooks/${id}/events`);
        expect(events.body.map(e => [e.type, e.status, e.httpStatus])).toEqual([
            ['webhook.test', 'delivered', 204]
        ]);
        const endpoint = await send<WebhookEndpoint>('GET', `/api/webhooks/${id}`);
        expect(endpoint.body.lastEvent).toMatchObject({ status: 'delivered', httpStatus: 204 });
        expect(endpoint.body.counts.delivered).toBe(1);

        await send('PATCH', `/api/webhooks/${id}`, { enabled: false });
        expect(await statusOf('POST', `/api/webhooks/${id}/test`)).toBe(409);
    });

    test('a failed event can be retried', async () => {
        const created = await create({ url: 'https://hooks.example/in' });
        const id = created.body.id;
        const queued = await send<WebhookEventRow>('POST', `/api/webhooks/${id}/test`);
        expect(await statusOf('POST', `/api/webhook-events/${queued.body.id}/retry`)).toBe(409);

        t.db
            .query(
                "UPDATE webhook_events SET status = 'failed', attempts = 7, finished_at = 1 WHERE id = ?"
            )
            .run(queued.body.id);
        const retried = await send<WebhookEventRow>(
            'POST',
            `/api/webhook-events/${queued.body.id}/retry`
        );
        expect(retried.body).toMatchObject({ status: 'pending', attempts: 0, finishedAt: null });
        await t.app.webhooks.tick();
        expect(sent).toHaveLength(1);
        expect(await statusOf('POST', '/api/webhook-events/999/retry')).toBe(404);
    });

    test('delete removes the endpoint and its events', async () => {
        const created = await create({ url: 'https://hooks.example/in' });
        await send('POST', `/api/webhooks/${created.body.id}/test`);
        expect(await statusOf('DELETE', `/api/webhooks/${created.body.id}`)).toBe(204);
        expect(await statusOf('GET', `/api/webhooks/${created.body.id}`)).toBe(404);
        expect(t.db.query('SELECT COUNT(*) AS n FROM webhook_events').get()).toEqual({ n: 0 });
        expect(t.app.outbox.active).toBe(false);
    });

    test('bots are queued again once the filter stops leaving them out', async () => {
        const created = await create({ url: 'https://hooks.example/in', filter: '-is:bot' });
        await send('POST', '/api/links', { url: 'https://example.com', slug: 'crawled' });
        expect(await crawl()).toBe(0);
        await send('PATCH', `/api/webhooks/${created.body.id}`, { filter: 'is:bot' });
        expect(await crawl()).toBe(1);
    });

    test('a click reaches the endpoint end to end', async () => {
        await create({ url: 'https://hooks.example/in', filter: null });
        const link = await send<Link>('POST', '/api/links', {
            url: 'https://example.com/landing',
            slug: 'hooked'
        });
        await t.click('/hooked', {
            'cf-connecting-ip': '9.9.9.9',
            'cf-ipcountry': 'CA',
            'user-agent':
                'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15'
        });
        t.app.clicks.flush();
        await t.app.webhooks.tick();
        expect(sent).toHaveLength(1);
        expect(JSON.parse(sent[0]?.body ?? '{}')).toMatchObject({
            type: 'link.clicked',
            data: {
                link: { id: link.body.id, slug: 'hooked', shortUrl: 'https://s.example/hooked' },
                click: { country: 'CA', browser: 'Safari' }
            }
        });
    });
});

describe('choosing what to send', () => {
    test('clicks only by default; site events by name; never nothing', async () => {
        const plain = await create({ url: 'https://hooks.example/in' });
        expect(plain.body).toMatchObject({ clicks: true, siteEvents: [] });
        const path = `/api/webhooks/${plain.body.id}`;

        const both = await send<WebhookEndpoint>('PATCH', path, {
            siteEvents: ['checkout_completed', 'signed_up', 'signed_up']
        });
        expect(both.body).toMatchObject({
            clicks: true,
            siteEvents: ['checkout_completed', 'signed_up']
        });
        expect(await statusOf('PATCH', path, { clicks: false })).toBe(200);
        expect(await statusOf('PATCH', path, { siteEvents: [] })).toBe(400);
        expect(
            await statusOf('POST', '/api/webhooks', {
                url: 'https://hooks.example/in',
                clicks: false
            })
        ).toBe(400);

        const bad = await send<ApiError>('PATCH', path, { siteEvents: ['Signed Up'] });
        expect(bad.status).toBe(400);
        expect(bad.body.issues?.[0]?.path).toBe('siteEvents.0');
    });

    test('the log names the event; events-only webhooks are not listed on short links', async () => {
        const endpoint = await create({
            url: 'https://hooks.example/in',
            description: 'Signups',
            clicks: false,
            siteEvents: ['signed_up'],
            filter: null
        });
        await send('POST', '/api/links', { kind: 'pixel', title: 'Site', slug: 'evsite' });
        await send('POST', '/api/links', { url: 'https://example.com/ev', slug: 'evlink' });
        const page = await t.click('/_/t/evsite.js?u=https%3A%2F%2Fshop.example%2F', {
            'user-agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0'
        });
        const view = /\}\)\("([\w-]+)",/.exec(await page.text())?.[1];
        await fetch(new URL('/_/events', t.app.short.url), {
            method: 'POST',
            body: JSON.stringify({ v: view, e: [{ i: 'a', n: 'signed_up' }] })
        });
        t.app.clicks.flush();
        const log = await send<WebhookEventRow[]>(
            'GET',
            `/api/webhooks/${endpoint.body.id}/events`
        );
        expect(log.body).toMatchObject([{ type: 'site.event', siteEvent: 'signed_up' }]);

        const found = async (kind: string) => {
            const { body } = await send<LinkListResponse>(
                'GET',
                `/api/links?kind=${kind}&q=has:webhook`
            );
            return body.links.map(l => [l.slug, l.webhooks.map(w => w.name)]);
        };
        expect(await found('link')).toEqual([]);
        expect(await found('pixel')).toEqual([['evsite', ['Signups']]]);
    });
});

const refusal = (pending: Promise<unknown>) =>
    pending.then(
        () => null,
        (error: unknown) => (error instanceof WebhookUrlError ? error.message : error)
    );

describe('endpoint URL checks in production', () => {
    test('an edit during URL validation wins even when the clock has not advanced', async () => {
        using db = openDatabase(':memory:');
        const lookup = Promise.withResolvers<string[]>();
        const repo = new EndpointRepo(db, new WebhookOutbox(db), {
            allowPrivate: false,
            now: () => 1000,
            resolve: () => lookup.promise
        });
        const hook = await repo.create({ url: 'https://93.184.215.14/in', includeIp: true });
        const pending = repo.update(
            hook.id,
            { url: 'https://new.example/in', includeIp: true },
            hook.updatedAt
        );
        const saved = await repo.update(hook.id, { includeIp: false }, hook.updatedAt);
        lookup.resolve(['93.184.215.14']);
        expect(await refusal(pending)).toBeInstanceOf(StaleEditError);
        expect(repo.get(hook.id)).toEqual(saved);
        expect(saved).toMatchObject({ url: hook.url, includeIp: false });
    });

    test('URLs that resolve to private addresses are refused', async () => {
        const db = openDatabase(':memory:');
        const repo = new EndpointRepo(db, new WebhookOutbox(db), {
            allowPrivate: false,
            resolve: host =>
                Promise.resolve(host === 'internal.example' ? ['192.168.1.10'] : ['93.184.215.14'])
        });
        expect(await refusal(repo.create({ url: 'https://internal.example/hook' }))).toBe(
            'internal.example points at a private network address'
        );
        // IP addresses are checked as they are, without a lookup.
        expect(await refusal(repo.create({ url: 'http://127.0.0.1:8080/hook' }))).toBe(
            '127.0.0.1 points at a private network address'
        );
        expect(await refusal(repo.create({ url: 'http://[::1]/hook' }))).toBe(
            '::1 points at a private network address'
        );
        // URLs write IPv4-mapped addresses in hex: this one is 127.0.0.1.
        expect(await refusal(repo.create({ url: 'http://[::ffff:127.0.0.1]/hook' }))).toBe(
            '::ffff:7f00:1 points at a private network address'
        );
        const ok = await repo.create({ url: 'https://hooks.example/in' });
        expect(await refusal(repo.update(ok.id, { url: 'https://internal.example/x' }))).toBe(
            'internal.example points at a private network address'
        );
        db.close();
    });
});
