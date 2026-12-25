import { createRedirectHandler, type RedirectHandlerOptions } from './handler.ts';
import { MAX_SIGNALS_BODY } from './interstitial.ts';

interface RedirectServerOptions extends RedirectHandlerOptions {
    port: number;
}

/** The short-link listener. A bare fetch handler: no router, no middleware. */
export function startRedirectServer(opts: RedirectServerOptions) {
    const handler = createRedirectHandler(opts);

    return Bun.serve({
        port: opts.port,
        // The only bodies this server accepts are the device-signals report and site events.
        maxRequestBodySize: MAX_SIGNALS_BODY,
        fetch: handler,
        error(error) {
            console.error('[redirect] unhandled error', error);
            return new Response('Internal error', { status: 500 });
        }
    });
}
