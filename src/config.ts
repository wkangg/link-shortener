import { z } from 'zod/v4';

const port = z.coerce.number().int().min(0).max(65535);
const origin = z.url({ protocol: /^https?$/ }).transform(s => {
    // Paths are added to it, so it can't keep a query or fragment.
    const url = new URL(s);
    return url.origin + url.pathname.replaceAll(/\/+/g, '/').replace(/\/$/, '');
});

const schema = z.object({
    // Production unless told otherwise, so a deploy that forgets NODE_ENV still requires Access.
    NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
    SHORT_PORT: port.default(3000),
    DASH_PORT: port.default(3001),
    SHORT_ORIGIN: origin.optional(),
    DASH_ORIGIN: origin.optional(),
    // bun:sqlite trims it too, so its folder has to match.
    DB_PATH: z.string().trim().min(1).default('./data/links.db'),
    // The bare domain, also when pasted as a URL.
    CF_ACCESS_TEAM_DOMAIN: z
        .string()
        .transform(s => s.trim().replaceAll(/^https?:\/\/|\/+$/gi, ''))
        .pipe(z.string().min(1))
        .optional(),
    CF_ACCESS_AUD: z.string().min(1).optional(),
    VISITOR_SALT: z.string().min(16).optional(),
    ABUSEIPDB_API_KEY: z.string().min(1).optional(),
    ABUSEIPDB_MIN_SCORE: z.coerce.number().int().min(1).max(100).default(25),
    ABUSEIPDB_DAILY_LIMIT: z.coerce.number().int().min(1).default(1000),
    EVENTS_KEY: z.string().min(16).optional(),
    STATS_WORKERS: z.coerce.number().int().min(1).max(64).optional()
});

export interface Config {
    env: 'development' | 'production' | 'test';
    isProd: boolean;
    shortPort: number;
    dashPort: number;
    /** Public origin of the short-link domain, no trailing slash (e.g. https://s.example). */
    shortOrigin: string;
    /** Public origin of the dashboard, no trailing slash (e.g. https://dash.example). */
    dashOrigin: string;
    dbPath: string;
    cfAccess: { teamDomain: string; aud: string } | null;
    /** Secret mixed into the visitor hash. Random per process when unset. */
    visitorSalt: string;
    /** AbuseIPDB reputation lookups; null when no API key is set. */
    abuseIpdb: { apiKey: string; dailyLimit: number } | null;
    /** Clicks from IPs with an abuse confidence score at or above this are hidden by default. */
    abuseMinScore: number;
    /** What tracked sites' servers send with purchases; null refuses them. */
    eventsKey: string | null;
    /** Most stats workers to run at once; null picks one per spare core, up to 4. */
    statsWorkers: number | null;
}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
    // Treat blank strings (common in container platforms and .env files) as unset.
    const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v?.trim()));
    const parsed = schema.safeParse(cleaned);
    if (!parsed.success) {
        throw new Error(`Invalid environment configuration:\n${z.prettifyError(parsed.error)}`);
    }
    const e = parsed.data;
    const isProd = e.NODE_ENV === 'production';

    if (e.SHORT_PORT !== 0 && e.SHORT_PORT === e.DASH_PORT) {
        throw new Error('Invalid environment configuration: SHORT_PORT and DASH_PORT must differ');
    }
    if (Boolean(e.CF_ACCESS_TEAM_DOMAIN) !== Boolean(e.CF_ACCESS_AUD)) {
        throw new Error(
            'Invalid environment configuration: set both CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD, or neither'
        );
    }
    if (isProd && (!e.SHORT_ORIGIN || !e.DASH_ORIGIN)) {
        throw new Error(
            'Invalid environment configuration: SHORT_ORIGIN and DASH_ORIGIN are required in production'
        );
    }
    if (isProd && !e.CF_ACCESS_TEAM_DOMAIN) {
        throw new Error(
            'Invalid environment configuration: CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD are required in production (the dashboard API would otherwise be unauthenticated)'
        );
    }

    return {
        env: e.NODE_ENV,
        isProd,
        shortPort: e.SHORT_PORT,
        dashPort: e.DASH_PORT,
        shortOrigin: e.SHORT_ORIGIN ?? `http://localhost:${e.SHORT_PORT}`,
        dashOrigin: e.DASH_ORIGIN ?? `http://localhost:${e.DASH_PORT}`,
        dbPath: e.DB_PATH,
        cfAccess:
            e.CF_ACCESS_TEAM_DOMAIN && e.CF_ACCESS_AUD
                ? { teamDomain: e.CF_ACCESS_TEAM_DOMAIN, aud: e.CF_ACCESS_AUD }
                : null,
        visitorSalt: e.VISITOR_SALT ?? crypto.randomUUID(),
        abuseIpdb: e.ABUSEIPDB_API_KEY
            ? { apiKey: e.ABUSEIPDB_API_KEY, dailyLimit: e.ABUSEIPDB_DAILY_LIMIT }
            : null,
        abuseMinScore: e.ABUSEIPDB_MIN_SCORE,
        eventsKey: e.EVENTS_KEY ?? null,
        statsWorkers: e.STATS_WORKERS ?? null
    };
}
