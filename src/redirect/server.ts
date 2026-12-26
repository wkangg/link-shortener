import { createRedirectHandler, type RedirectHandlerOptions } from './handler.ts';
import { MAX_SIGNALS_BODY } from './interstitial.ts';

interface RedirectServerOptions extends RedirectHandlerOptions {
    port: number;
    /** Only present while the queue to the writer is nearly full. */
    backpressure?: () => Promise<void> | undefined;
}

/** The short-link listener. A bare fetch handler: no router, no middleware. */
export function startRedirectServer(opts: RedirectServerOptions) {
    const handler = createRedirectHandler(opts);

    return Bun.serve({
        port: opts.port,
        // The only bodies this server accepts are the device-signals report and site events.
        maxRequestBodySize: MAX_SIGNALS_BODY,
        fetch(req, server) {
            const response = handler(req, server);
            const wait = opts.backpressure?.();
            if (
                wait &&
                req.method === 'GET' &&
                response instanceof Response &&
                response.status < 400
            ) {
                return wait.then(() => response);
            }
            return response;
        },
        error(error) {
            console.error('[redirect] unhandled error', error);
            return new Response('Internal error', { status: 500 });
        }
    });
}
