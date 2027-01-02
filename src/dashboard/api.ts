import type { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { type FileHandle, open, unlink } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { BunRequest, Server } from 'bun';
import { z } from 'zod/v4';

import type { StatsReader } from '../analytics/stats-reader.ts';
import { BadQueryError, whereClause } from '../analytics/stats.ts';
import { copyDatabase, databaseInfo } from '../db/client.ts';
import { EVENT_NAME_RE, MAX_FUNNEL_STEPS } from '../shared/events.ts';
import type {
    AboutResponse,
    ApiError,
    ConfigResponse,
    StatsQuery,
    WebhookSecretResponse
} from '../shared/types.ts';
import {
    type EndpointRepo,
    WebhookFilterError,
    WebhookRequestError
} from '../webhooks/endpoints.ts';
import { WebhookUrlError } from '../webhooks/url.ts';
import type { Authenticate } from './auth.ts';
import { LinkOrderChangedError, type LinkRepo, type ListOptions, SlugTakenError } from './links.ts';
import { StaleEditError } from './revision.ts';
import { type LinkSchemas, webhookSchemas } from './schemas.ts';

export interface ApiDeps {
    db: Database;
    version: string;
    links: LinkRepo;
    webhooks: EndpointRepo;
    stats: StatsReader;
    schemas: LinkSchemas;
    authenticate: Authenticate;
    /** Browser requests that change data must come from this origin. */
    dashOrigin: string;
    /** Not production: writes may also come from the address the dashboard was opened at. */
    dev?: boolean;
    shortOrigin: string;
    reputation: boolean;
    abuseMinScore: number;
    writerStats: () => AboutResponse['writer'];
    /** Exports must include pending device reports and events as well as clicks. */
    flushClicks: () => Promise<boolean>;
    syncRedirects: () => Promise<void>;
}

type Handler<Path extends string> = (
    req: BunRequest<Path>,
    server: Server<undefined>
) => Response | Promise<Response>;

export const DASHBOARD_IDLE_TIMEOUT_SECONDS = 120;
const MAX_RANGE = 5 * 366 * 86_400_000;
// Leave room for the 10-second response margin within Bun's 255-second idle limit.
const CSV_PREPARE_TIMEOUT_MS = 4 * 60_000;

const flag = z
    .enum(['0', '1', 'true', 'false'])
    .optional()
    .transform(v => v === '1' || v === 'true');

/**
 * From 1970 to the start of 9999: time zone lookups go a day either side, and fail
 * or go wrong near the ends of what JavaScript dates can hold.
 */
const time = z.coerce
    .number()
    .int()
    .min(0)
    .max(Date.UTC(9999, 0, 1));

const statsQuerySchema = z.object({
    from: time,
    to: time,
    tz: z.coerce.number().int().min(-840).max(840).default(0),
    zone: z.string().min(1).max(64).optional(),
    link: z.coerce.number().int().positive().optional(),
    bots: flag,
    dc: flag,
    scrapers: flag,
    vpn: z
        .enum(['0', '1', 'true', 'false'])
        .optional()
        .transform(v => v !== '0' && v !== 'false'),
    abusive: flag,
    q: z.string().optional()
});

function json(body: unknown, status = 200): Response {
    return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

function error(message: string, status: number, issues?: ApiError['issues']): Response {
    const body: ApiError = issues ? { error: message, issues } : { error: message };
    return json(body, status);
}

export async function writeCsvSnapshot(
    output: FileHandle,
    pages: Generator<string>,
    signal: AbortSignal,
    deadline: number,
    remaining = 256 * 1024 * 1024
) {
    try {
        while (true) {
            signal.throwIfAborted();
            if (performance.now() >= deadline) return 'timeout';
            const piece = pages.next();
            if (piece.done) return 'ready';
            remaining -= Buffer.byteLength(piece.value);
            if (remaining < 0) return 'too-large';
            await output.writeFile(piece.value);
        }
    } finally {
        pages.return(null);
    }
}

function temporaryDownload(
    file: string | FileHandle,
    cleanup: () => void | Promise<void>,
    headers: HeadersInit
): Response {
    const reader = typeof file === 'string' ? Bun.file(file).stream().getReader() : null;
    let position = 0;
    async function read() {
        if (typeof file === 'string') return reader?.read();
        // The descriptor is still positioned at EOF after preparation.
        const buffer = Buffer.allocUnsafe(64 * 1024);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
        position += bytesRead;
        return { done: bytesRead === 0, value: buffer.subarray(0, bytesRead) };
    }
    const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                const chunk = await read();
                if (!chunk || chunk.done) {
                    // First, so an export started as soon as this one ends isn't refused.
                    await cleanup();
                    controller.close();
                } else controller.enqueue(chunk.value);
            } catch (error) {
                controller.error(error);
                await cleanup();
            }
        },
        async cancel(reason) {
            try {
                await reader?.cancel(reason);
            } finally {
                await cleanup();
            }
        }
    });
    return new Response(body, { headers });
}

function removeExport(dir: string): void {
    try {
        rmSync(dir, { recursive: true, force: true });
    } catch (error) {
        console.error('[export] could not remove', dir, error);
    }
}

function exportUnavailable() {
    return error('Couldn’t save recent clicks or reports. Try exporting again.', 503);
}

/** Streamed from a private (0700) temporary directory, so the copy isn't held in memory. */
async function exportDatabase(deps: ApiDeps): Promise<Response> {
    if (!(await deps.flushClicks())) return exportUnavailable();
    const dir = mkdtempSync(path.join(tmpdir(), 'links-export-'));
    const cleanup = () => removeExport(dir);
    try {
        const file = path.join(dir, 'links.db');
        await copyDatabase(deps.db, file);
        const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
        return temporaryDownload(file, cleanup, {
            'Content-Type': 'application/vnd.sqlite3',
            'Content-Disposition': `attachment; filename="links-${stamp}.db"`,
            'Cache-Control': 'no-store'
        });
    } catch (error) {
        cleanup();
        throw error;
    }
}

function zodIssues(err: z.ZodError): NonNullable<ApiError['issues']> {
    return err.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }));
}

async function readJson(req: Request): Promise<unknown> {
    if (!req.headers.get('content-type')?.includes('application/json')) {
        throw new BadQueryError('Expected a JSON body (Content-Type: application/json)');
    }
    try {
        return await req.json();
    } catch {
        throw new BadQueryError('Malformed JSON body');
    }
}

function parseId(raw: string): number | null {
    const id = Number(raw);
    return Number.isInteger(id) && id > 0 ? id : null;
}

/** Dashboard edits send the record's quoted updatedAt. Older API clients can still patch unconditionally. */
function editRevision(req: Request): number | undefined {
    const header = req.headers.get('if-match');
    if (header === null) return;
    const revision = Number(/^"(\d+)"$/.exec(header)?.[1]);
    if (!Number.isSafeInteger(revision)) throw new BadQueryError('Invalid If-Match revision');
    return revision;
}

function parseStatsQuery(url: URL): StatsQuery {
    const parsed = statsQuerySchema.safeParse(Object.fromEntries(url.searchParams));
    if (!parsed.success) throw new BadQueryError(z.prettifyError(parsed.error));
    const { from, to } = parsed.data;
    if (to <= from) throw new BadQueryError('`to` must be after `from`');
    if (to - from > MAX_RANGE) throw new BadQueryError('Date range is too long (max 5 years)');
    return parsed.data;
}

function statsQueryOf(req: Request): StatsQuery {
    return parseStatsQuery(new URL(req.url));
}

/**
 * In development the dashboard is opened by address (http://192.168.1.5:3001), which
 * isn't DASH_ORIGIN. Such a page may write when it was served by this same host. Only
 * for IP addresses and localhost: a name could be an attacker's, re-pointed at this
 * machine (DNS rebinding).
 */
export function isOwnAddress(origin: string, host: string | null): boolean {
    if (!host || !URL.canParse(origin)) return false;
    const url = new URL(origin);
    const name = url.hostname.replace(/^\[(.*)\]$/, '$1');
    return url.host === host && (name === 'localhost' || isIP(name) !== 0);
}

/** A whole-number query parameter: 1.5 is rounded down; text and numbers too big to bind fall back. */
function numberParam(params: URLSearchParams, name: string, fallback: number): number {
    const value = Math.trunc(Number(params.get(name) ?? fallback));
    return Number.isSafeInteger(value) ? value : fallback;
}

function parseListQuery(req: Request): ListOptions {
    const p = new URL(req.url).searchParams;
    const kind = p.get('kind');
    return {
        q: p.get('q') ?? undefined,
        tag: p.get('tag') ?? undefined,
        sort: p.get('sort') === 'clicks' ? 'clicks' : 'created',
        archived: p.get('archived') === '1',
        kind: kind === 'link' || kind === 'pixel' ? kind : undefined,
        limit: numberParam(p, 'limit', 50),
        offset: numberParam(p, 'offset', 0),
        tz: numberParam(p, 'tz', 0),
        zone: p.get('zone') || undefined
    };
}

export function apiRoutes(deps: ApiDeps) {
    const { links, webhooks, stats, schemas } = deps;
    const dashOrigin = new URL(deps.dashOrigin).origin;
    let csvExportActive = false;

    function guard<Path extends string>(handler: Handler<Path>): Handler<Path> {
        return async (req, server) => {
            // Without Access, a site could point its own name at this machine to read the API.
            const host = req.headers.get('host');
            if (
                deps.dev === true &&
                host !== new URL(dashOrigin).host &&
                !isOwnAddress(`http://${host}`, host)
            ) {
                return error('Open the dashboard at localhost, an IP address or DASH_ORIGIN', 403);
            }
            if (req.method !== 'GET' && req.method !== 'HEAD') {
                const origin = req.headers.get('origin');
                const allowed =
                    !origin ||
                    origin === dashOrigin ||
                    (deps.dev === true && isOwnAddress(origin, host));
                if (!allowed) return error('Cross-origin request', 403);
            }
            const peerIp = server.requestIP(req)?.address ?? '';
            if (!(await deps.authenticate(req, peerIp)))
                return error('Not signed in through Cloudflare Access', 401);
            try {
                return await handler(req, server);
            } catch (error_) {
                // The client went away and its query was dropped; nobody reads this.
                if (req.signal.aborted && error_ === req.signal.reason) {
                    return new Response(null, { status: 499 });
                }
                if (error_ instanceof BadQueryError) return error(error_.message, 400);
                if (error_ instanceof SlugTakenError) return error(error_.message, 409);
                if (error_ instanceof StaleEditError) return error(error_.message, 412);
                if (error_ instanceof WebhookUrlError) {
                    return error(error_.message, 400, [{ path: 'url', message: error_.message }]);
                }
                if (error_ instanceof WebhookFilterError) {
                    return error(error_.message, 400, [
                        { path: 'filter', message: error_.message }
                    ]);
                }
                if (error_ instanceof WebhookRequestError) {
                    return error(error_.message, error_.status);
                }
                throw error_;
            }
        };
    }

    return {
        '/api/config': {
            GET: guard(() => {
                const body: ConfigResponse = {
                    shortOrigin: deps.shortOrigin,
                    dashOrigin: deps.dashOrigin,
                    version: deps.version,
                    reputation: deps.reputation,
                    abuseMinScore: deps.abuseMinScore
                };
                return json(body);
            })
        },

        '/api/about': {
            GET: guard(() => {
                const body: AboutResponse = {
                    version: deps.version,
                    bunVersion: Bun.version,
                    startedAt: Math.round(performance.timeOrigin),
                    database: databaseInfo(deps.db),
                    writer: deps.writerStats()
                };
                return json(body);
            })
        },

        '/api/export': {
            GET: guard(() => exportDatabase(deps))
        },

        '/api/link-suggestions': {
            GET: guard(req => json(links.suggestions(parseListQuery(req))))
        },

        '/api/links': {
            GET: guard(async req => {
                const orderToken = new URL(req.url).searchParams.get('orderToken') ?? undefined;
                const opts = parseListQuery(req);
                try {
                    const result =
                        orderToken !== undefined && (opts.offset ?? 0) > 0
                            ? await stats.linkPage(links, opts, orderToken, req.signal)
                            : links.list(opts, orderToken);
                    return json(result);
                } catch (error) {
                    if (!(error instanceof LinkOrderChangedError)) throw error;
                    return json({ error: 'The link order changed. Try again.' }, 409);
                }
            }),
            POST: guard(async req => {
                const parsed = schemas.create.safeParse(await readJson(req));
                if (!parsed.success) return error('Invalid link', 400, zodIssues(parsed.error));
                const link = links.create(parsed.data);
                await deps.syncRedirects();
                return json(link, 201);
            })
        },

        '/api/links/by-slug': {
            GET: guard(req => {
                const params = new URL(req.url).searchParams;
                const slug = params.get('slug');
                const link = slug === null ? null : links.getBySlug(slug);
                return link && link.kind === params.get('kind')
                    ? json(link)
                    : error('Link not found', 404);
            })
        },

        '/api/links/:id': {
            GET: guard<'/api/links/:id'>(req => {
                const id = parseId(req.params.id);
                const link = id === null ? null : links.get(id);
                return link ? json(link) : error('Link not found', 404);
            }),
            PATCH: guard<'/api/links/:id'>(async req => {
                const id = parseId(req.params.id);
                if (id === null) return error('Link not found', 404);
                const parsed = schemas.update.safeParse(await readJson(req));
                if (!parsed.success) return error('Invalid link', 400, zodIssues(parsed.error));
                const link = links.update(id, parsed.data, editRevision(req));
                await deps.syncRedirects();
                return link ? json(link) : error('Link not found', 404);
            }),
            DELETE: guard<'/api/links/:id'>(async req => {
                const id = parseId(req.params.id);
                // Write its buffered clicks first so they are removed with the link.
                if (!(await deps.flushClicks())) {
                    return error('Couldn’t save recent clicks before deleting; try again', 503);
                }
                if (id === null || !links.delete(id)) return error('Link not found', 404);
                await deps.syncRedirects();
                return new Response(null, { status: 204 });
            })
        },

        '/api/tags': {
            GET: guard(req => {
                const { kind, archived } = parseListQuery(req);
                const all = !new URL(req.url).searchParams.has('archived');
                return json(links.allTags({ kind, archived: all ? undefined : archived }));
            })
        },

        '/api/stats/summary': {
            GET: guard(async req => json(await stats.for(req.signal).summary(statsQueryOf(req))))
        },

        '/api/stats/behavior': {
            GET: guard(async req => json(await stats.for(req.signal).behavior(statsQueryOf(req))))
        },

        '/api/stats/funnel': {
            GET: guard(async req => {
                const url = new URL(req.url);
                const steps = url.searchParams.getAll('step');
                if (steps.length > MAX_FUNNEL_STEPS)
                    throw new BadQueryError(`A funnel has at most ${MAX_FUNNEL_STEPS} steps`);
                const unknown = steps.find(name => !EVENT_NAME_RE.test(name));
                if (unknown !== undefined) throw new BadQueryError(`Not an event name: ${unknown}`);
                return json(await stats.for(req.signal).funnel(parseStatsQuery(url), steps));
            })
        },

        '/api/stats/timeseries': {
            GET: guard(async req => json(await stats.for(req.signal).timeseries(statsQueryOf(req))))
        },

        '/api/stats/top': {
            GET: guard(async req => {
                const url = new URL(req.url);
                const dim = url.searchParams.get('dim') ?? '';
                const limit = numberParam(url.searchParams, 'limit', 10) || 10;
                return json(await stats.for(req.signal).top(parseStatsQuery(url), dim, limit));
            })
        },

        '/api/stats/suggest': {
            GET: guard(async req => {
                const url = new URL(req.url);
                const p = url.searchParams;
                return json(
                    await stats
                        .for(req.signal)
                        .suggest(parseStatsQuery(url), p.get('field') ?? '', p.get('text') ?? '')
                );
            })
        },

        '/api/stats/clicks': {
            GET: guard(async req => {
                const url = new URL(req.url);
                const p = url.searchParams;
                return json(
                    await stats.for(req.signal).history(parseStatsQuery(url), {
                        limit: numberParam(p, 'limit', 50),
                        offset: numberParam(p, 'offset', 0)
                    })
                );
            })
        },

        '/api/export.csv': {
            GET: guard(async (req, server) => {
                const query = statsQueryOf(req);
                const date = new Date().toISOString().slice(0, 10);
                const headers = {
                    'Content-Type': 'text/csv; charset=utf-8',
                    'Content-Disposition': `attachment; filename="clicks-${date}.csv"`,
                    'Cache-Control': 'no-store'
                };
                if (req.method === 'HEAD') {
                    whereClause(query, query.from, query.to, deps.abuseMinScore);
                    return new Response(null, { headers });
                }
                if (csvExportActive)
                    return error('A CSV export is already running. Try again shortly.', 503);
                csvExportActive = true;
                let output: FileHandle | undefined;
                let released = false;
                const cleanup = async () => {
                    if (released) return;
                    released = true;
                    try {
                        await output?.close();
                    } catch (error) {
                        // Every row may already be sent, so this mustn't fail the download.
                        console.error('[export] could not close the CSV file', error);
                    } finally {
                        csvExportActive = false;
                    }
                };
                const deadline = performance.now() + CSV_PREPARE_TIMEOUT_MS;
                try {
                    server.timeout(req, CSV_PREPARE_TIMEOUT_MS / 1000 + 10);
                    if (!(await deps.flushClicks())) {
                        await cleanup();
                        return exportUnavailable();
                    }
                    // Unlink before writing visitor data. Even a crash releases the anonymous file.
                    const file = path.join(tmpdir(), `clicks-${crypto.randomUUID()}.csv`);
                    output = await open(file, 'wx+', 0o600);
                    await unlink(file);
                    const result = await writeCsvSnapshot(
                        output,
                        stats.csvPages(query),
                        req.signal,
                        deadline
                    );
                    req.signal.throwIfAborted();
                    if (result !== 'ready') {
                        await cleanup();
                        return result === 'too-large'
                            ? error('CSV exceeds 256 MiB. Try a shorter date range.', 413)
                            : error(
                                  'Preparing the CSV took too long. Try a shorter date range.',
                                  503
                              );
                    }
                    server.timeout(req, DASHBOARD_IDLE_TIMEOUT_SECONDS);
                    return temporaryDownload(output, cleanup, headers);
                } catch (error) {
                    await cleanup();
                    throw error;
                }
            })
        },

        '/api/webhooks': {
            GET: guard(() => json(webhooks.list())),
            POST: guard(async req => {
                const parsed = webhookSchemas.create.safeParse(await readJson(req));
                if (!parsed.success) return error('Invalid webhook', 400, zodIssues(parsed.error));
                return json(await webhooks.create(parsed.data), 201);
            })
        },

        '/api/webhooks/:id': {
            GET: guard<'/api/webhooks/:id'>(req => {
                const id = parseId(req.params.id);
                const endpoint = id === null ? null : webhooks.get(id);
                return endpoint ? json(endpoint) : error('Webhook not found', 404);
            }),
            PATCH: guard<'/api/webhooks/:id'>(async req => {
                const id = parseId(req.params.id);
                if (id === null) return error('Webhook not found', 404);
                const parsed = webhookSchemas.update.safeParse(await readJson(req));
                if (!parsed.success) return error('Invalid webhook', 400, zodIssues(parsed.error));
                const endpoint = await webhooks.update(id, parsed.data, editRevision(req));
                return endpoint ? json(endpoint) : error('Webhook not found', 404);
            }),
            DELETE: guard<'/api/webhooks/:id'>(req => {
                const id = parseId(req.params.id);
                return id !== null && webhooks.delete(id)
                    ? new Response(null, { status: 204 })
                    : error('Webhook not found', 404);
            })
        },

        '/api/webhooks/:id/links/:linkId': {
            PUT: guard<'/api/webhooks/:id/links/:linkId'>(req => {
                const id = parseId(req.params.id);
                const linkId = parseId(req.params.linkId);
                const endpoint =
                    id === null || linkId === null
                        ? null
                        : webhooks.setLink(id, linkId, true, editRevision(req));
                return endpoint ? json(endpoint) : error('Webhook not found', 404);
            }),
            DELETE: guard<'/api/webhooks/:id/links/:linkId'>(req => {
                const id = parseId(req.params.id);
                const linkId = parseId(req.params.linkId);
                const endpoint =
                    id === null || linkId === null
                        ? null
                        : webhooks.setLink(id, linkId, false, editRevision(req));
                return endpoint ? json(endpoint) : error('Webhook not found', 404);
            })
        },

        '/api/webhooks/:id/secret': {
            POST: guard<'/api/webhooks/:id/secret'>(req => {
                const id = parseId(req.params.id);
                const secret = id === null ? null : webhooks.rotateSecret(id);
                if (secret === null) return error('Webhook not found', 404);
                const body: WebhookSecretResponse = { secret };
                return json(body);
            })
        },

        '/api/webhooks/:id/test': {
            POST: guard<'/api/webhooks/:id/test'>(req => {
                const id = parseId(req.params.id);
                const event = id === null ? null : webhooks.sendTest(id);
                return event ? json(event, 202) : error('Webhook not found', 404);
            })
        },

        '/api/webhooks/:id/events': {
            GET: guard<'/api/webhooks/:id/events'>(req => {
                const id = parseId(req.params.id);
                const limit = numberParam(new URL(req.url).searchParams, 'limit', 50);
                const events = id === null ? null : webhooks.events(id, limit);
                return events ? json(events) : error('Webhook not found', 404);
            })
        },

        '/api/webhook-events/:id/retry': {
            POST: guard<'/api/webhook-events/:id/retry'>(req => {
                const id = parseId(req.params.id);
                const event = id === null ? null : webhooks.retry(id);
                return event ? json(event) : error('Event not found', 404);
            })
        },

        '/api/*': () => error('Not found', 404)
    } as const;
}
