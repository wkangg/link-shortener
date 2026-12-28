import { pingDatabase } from '../db/client.ts';
import { type ApiDeps, apiRoutes, DASHBOARD_IDLE_TIMEOUT_SECONDS } from './api.ts';
import app from './client/index.html';

interface DashboardServerOptions extends ApiDeps {
    port: number;
    dev: boolean;
}

/** The dashboard listener: React SPA + JSON API + health check. */
export function startDashboardServer(opts: DashboardServerOptions) {
    return Bun.serve({
        port: opts.port,
        development: opts.dev ? { hmr: true, console: true } : false,
        // Stats queries wait their turn for a few workers, so over a large database a
        // refresh's last panels can wait well past Bun's 10 s default with nothing sent.
        idleTimeout: DASHBOARD_IDLE_TIMEOUT_SECONDS,
        routes: {
            // Container health check (Docker HEALTHCHECK, load balancers). Not behind auth.
            '/api/health': () =>
                pingDatabase(opts.db)
                    ? new Response('ok', { headers: { 'Cache-Control': 'no-store' } })
                    : new Response('db unavailable', { status: 503 }),

            ...apiRoutes(opts),

            // Everything else is the SPA (client-side routing).
            '/*': app
        },
        error(error) {
            console.error('[dashboard] unhandled error', error);
            return Response.json({ error: 'Internal error' }, { status: 500 });
        }
    });
}
