// Runs in the visitor's browser, before the scripts that report. Built by report.ts.
// See interstitial.client.ts for the syntax older browsers need.

export type Report = (url: string, body: string) => void;

// Defined by the page around this script.
/** Whether the page is on the same site as the host it reports to (isSameSite's answer). */
declare const S: boolean;
/** Declared by REPORT_JS and assigned here, so the scripts after this one can call it. */
declare let report: Report;

/**
 * Ad blockers stop beacons to other sites (uBlock Origin's `*$ping,3p`) and sendBeacon still
 * returns true, so only the page's own site gets one. Comparing hosts is exact even behind a proxy
 * that changes the Host header. Others get a `keepalive` fetch, or a beacon in browsers without it
 * (Firefox before 133), so reports sent on leaving survive.
 */
// eslint-disable-next-line prefer-const, @typescript-eslint/no-unused-vars
report = (url, body) => {
    let beacon = true;
    try {
        beacon =
            S ||
            new URL(url, location.href).hostname === location.hostname ||
            !('keepalive' in Request.prototype);
    } catch {
        // Too old for one of these: use a beacon.
    }
    // Missing in some browsers, whatever TypeScript's DOM types say.
    if (beacon && navigator.sendBeacon && navigator.sendBeacon(url, body)) return;
    // A string body and no-cors: no preflight.
    const post = (keepalive: boolean) =>
        fetch(url, { method: 'POST', body, mode: 'no-cors', keepalive });
    // Beacons and keepalive fetches share 64 KB of pending bytes, which a burst of replayed
    // events can fill. The server stores a repeated report once, so trying again is safe.
    post(true)
        .catch(() => post(false))
        .catch(() => {});
};
