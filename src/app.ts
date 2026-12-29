import type { Database } from 'bun:sqlite';

import { ClickClassifier } from './analytics/classify.ts';
import { ClickBuffer, type ReverseDns } from './analytics/clicks.ts';
import { backfillDatacenterHostnames } from './analytics/datacenter.ts';
import { createReverseDns } from './analytics/hostname.ts';
import { type CheckIp, createAbuseIpdb, IpReputation } from './analytics/reputation.ts';
import { StatsReader } from './analytics/stats-reader.ts';
import { type FetchText, VpnLists } from './analytics/vpn.ts';
import type { Config } from './config.ts';
import { type Authenticate, createAuthenticator } from './dashboard/auth.ts';
import { LinkRepo } from './dashboard/links.ts';
import { linkSchemas } from './dashboard/schemas.ts';
import { startDashboardServer } from './dashboard/server.ts';
import { startRedirectService } from './redirect-service.ts';
import { SIGNALS_PATH } from './redirect/interstitial.ts';
import { WebhookDeliverer, type WebhookFetch } from './webhooks/deliverer.ts';
import { EndpointRepo } from './webhooks/endpoints.ts';
import { WebhookOutbox } from './webhooks/outbox.ts';
import type { ResolveHost } from './webhooks/url.ts';

interface AppOptions {
    config: Config;
    db: Database;
    version: string;
    /** Override auth (tests). */
    authenticate?: Authenticate;
    /** Click flush interval (tests use a manual flush). */
    flushIntervalMs?: number;
    /** Hostname lookups for click IPs; null turns them off (tests). */
    reverseDns?: ReverseDns | null;
    /** IP reputation lookups; defaults to AbuseIPDB when a key is configured, null turns them off. */
    checkIp?: CheckIp | null;
    /** Downloads the VPN / relay lists; null uses only the stored copies (tests). */
    fetchText?: FetchText | null;
    /** Sends webhooks (tests pass a fake). */
    webhookFetch?: WebhookFetch;
    /** Resolves webhook hostnames for the private-network check (tests pass a fake). */
    resolveHost?: ResolveHost;
    /** Webhook outbox poll interval (tests drive it by hand). */
    webhookIntervalMs?: number;
}

/** Reputation backfill runs at startup and then this often. */
const BACKFILL_INTERVAL_MS = 6 * 3_600_000;

/** Wires both servers to one database. Await short.ready before using its address. */
export function startApp(opts: AppOptions) {
    const { config, db } = opts;
    const shortHost = new URL(config.shortOrigin).hostname.replace(/\.$/, '');

    backfillDatacenterHostnames(db);

    const vpnLists = new VpnLists(db, { fetchText: opts.fetchText });
    const classifier = new ClickClassifier(db, { lookup: ip => vpnLists.lookup(ip) });

    const checkIp =
        opts.checkIp === undefined
            ? config.abuseIpdb && createAbuseIpdb(config.abuseIpdb.apiKey)
            : opts.checkIp;
    const reputation = checkIp
        ? new IpReputation(db, {
              check: checkIp,
              dailyLimit: config.abuseIpdb?.dailyLimit,
              onUpdate: ip => classifier.ip(ip)
          })
        : null;
    reputation?.backfill();
    // Catches up on clicks recorded before classification existed or changed.
    classifier.all();
    // Reclassify in batches so dashboard requests and click writes can run in between.
    vpnLists.start(() => classifier.allInTurns());
    const backfill = reputation
        ? setInterval(() => {
              try {
                  reputation.backfill();
              } catch (error) {
                  // Uncaught, a database error here would end the process.
                  console.error('[reputation] backfill failed, will retry:', error);
              }
          }, BACKFILL_INTERVAL_MS)
        : null;
    backfill?.unref();

    const outbox = new WebhookOutbox(db);
    const webhooks = new WebhookDeliverer(db, {
        shortOrigin: config.shortOrigin,
        dashOrigin: config.dashOrigin,
        abuseMinScore: config.abuseMinScore,
        allowPrivate: !config.isProd,
        fetch: opts.webhookFetch,
        resolve: opts.resolveHost,
        intervalMs: opts.webhookIntervalMs,
        onDisable: () => outbox.refresh(),
        lookupPending: reputation ? ip => reputation.pending(ip) : undefined
    });
    webhooks.start();

    const clicks = new ClickBuffer(db, {
        shortHost,
        salt: config.visitorSalt,
        intervalMs: opts.flushIntervalMs ?? 1000,
        reverseDns: opts.reverseDns === undefined ? createReverseDns() : opts.reverseDns,
        reputation,
        classifier,
        webhooks: outbox
    });
    clicks.start();

    const short = startRedirectService({
        port: config.shortPort,
        db,
        clicks,
        signalsUrl: `${config.shortOrigin}${SIGNALS_PATH}`,
        eventsKey: config.eventsKey
    });

    const stats = new StatsReader(db, {
        abuseMinScore: config.abuseMinScore,
        workers: config.statsWorkers ?? undefined
    });
    const dash = startDashboardServer({
        port: config.dashPort,
        dev: !config.isProd,
        db,
        version: opts.version,
        links: new LinkRepo(db, short, Date.now, config.abuseMinScore),
        webhooks: new EndpointRepo(db, outbox, {
            allowPrivate: !config.isProd,
            resolve: opts.resolveHost
        }),
        stats,
        schemas: linkSchemas(shortHost),
        authenticate: opts.authenticate ?? createAuthenticator(config.cfAccess),
        dashOrigin: config.dashOrigin,
        shortOrigin: config.shortOrigin,
        reputation: reputation !== null,
        abuseMinScore: config.abuseMinScore,
        syncRedirects: short.sync,
        flushClicks: async () => {
            await short.sync();
            clicks.flush();
            // Hostnames a flush queues for the next one aren't unsaved clicks.
            return clicks.unsaved === 0;
        }
    });

    return {
        short,
        dash,
        clicks,
        reputation,
        vpnLists,
        outbox,
        webhooks,
        async stop() {
            // Even if a listener fails, finish draining clicks and stop the timers
            // before reporting the failure to the caller.
            const servers = await Promise.allSettled([short.stop(), dash.stop()]);
            await stats.stop();
            if (backfill) clearInterval(backfill);
            reputation?.stop();
            vpnLists.stop();
            clicks.stop();
            await webhooks.stop();
            for (const server of servers) {
                if (server.status === 'rejected') throw server.reason;
            }
        }
    };
}
