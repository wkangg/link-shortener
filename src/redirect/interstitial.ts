// The page served instead of a 30x on links with device tracking on. It reads
// what only the browser knows and posts it to SIGNALS_PATH with the click's token.
// By default (track_mode 'speed') it starts the navigation to the destination first
// and probes while that loads, so tracking costs the visitor almost no time. In
// 'complete' mode it probes and reports first, then forwards. With JS off
// refresh immediately. Keep the delayed fallback for a script that stalls.
//
// The same script runs on tracked sites' own pages (trackerJs), with no destination:
// it probes once the page has painted and reports, and the visitor stays put.

import './interstitial.client.ts' with { type: 'text' };
import { clientScript } from './client.macro.ts' with { type: 'macro' };
import { REPORT_JS } from './report.ts';

/** Where the page posts its signals. Not a valid slug, so it can't shadow a link. */
export const SIGNALS_PATH = '/_/signals';

/** Largest signals body accepted, in bytes. Voices and WebGL extensions are the big ones. */
export const MAX_SIGNALS_BODY = 16_384;

// The device probes (interstitial.client.ts), built while Bun compiles this file. They use
// the variables the page defines around them; `report` comes from report.ts.
const SCRIPT = clientScript('interstitial.client.ts');

const XOR_KEY = 'k7Qd';

function cloak(src: string): string {
    const bytes = Uint8Array.from(
        Buffer.from(src, 'utf8'),
        (byte, i) => byte ^ XOR_KEY.charCodeAt(i % XOR_KEY.length)
    );
    const blob = Buffer.from(bytes).toString('base64');
    return (
        `(function(k,e){var b=atob(e),s="",i=0;` +
        `for(;i<b.length;i++)s+=String.fromCharCode(b.charCodeAt(i)^k.charCodeAt(i%k.length));` +
        `(0,eval)(decodeURIComponent(escape(s)))})(${JSON.stringify(XOR_KEY)},${JSON.stringify(blob)})`
    );
}

// Not on tracked sites (trackerJs): their Content-Security-Policy may not allow eval.
const CLOAKED_SCRIPT = cloak(REPORT_JS + SCRIPT);

function escapeHtml(value: string): string {
    return value
        .replaceAll('&', '&amp;')
        .replaceAll('"', '&quot;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');
}

/** A JS string literal that can't close the surrounding <script>. */
function jsString(value: string): string {
    // `<` becomes its JSON escape, so a destination can't close the script tag.
    return JSON.stringify(value).replaceAll('<', `${String.fromCodePoint(92)}u003c`);
}

/**
 * `complete`: finish probing and report before forwarding (the link's track_mode).
 * `blank`: show nothing (no text, no title), so it looks like the browser is still
 * loading; the color scheme follows the visitor's, so dark mode doesn't flash white.
 * `signalsPath`: SIGNALS_PATH, after the path of SHORT_ORIGIN if it has one.
 */
export function interstitialHtml(
    destination: string,
    token: string,
    complete = false,
    blank = false,
    signalsPath = SIGNALS_PATH
): string {
    const href = escapeHtml(destination);
    // Warm the destination connection while Complete mode collects signals.
    const url = URL.parse(destination);
    const hint =
        complete && url && (url.protocol === 'https:' || url.protocol === 'http:')
            ? `<link rel="preconnect" href="${escapeHtml(url.origin)}">`
            : '';
    const visible = blank
        ? '<meta name="color-scheme" content="light dark">\n</head><body>'
        : `<title>Redirecting…</title>
<style>body{font:15px system-ui,sans-serif;color:#666;display:grid;place-items:center;min-height:90vh;margin:0}a{color:inherit}</style>
</head><body>
<p>Redirecting to <a href="${href}">${escapeHtml(url?.host ?? destination)}</a>…</p>`;
    return `<!doctype html>
<html><head><meta charset="utf-8">${hint}
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer-when-downgrade">
<meta name="viewport" content="width=device-width">
<noscript><meta http-equiv="refresh" content="0;url=${href}"></noscript>
<meta http-equiv="refresh" content="3;url=${href}">
${visible}
<script>var D=${jsString(destination)},T=${jsString(token)},P=${jsString(signalsPath)},S=true,C=${complete ? 1 : 0};${CLOAKED_SCRIPT}</script>
</body></html>`;
}

/**
 * The script a tracked site's page loads (redirect/handler.ts records the view as it's
 * served). It reports the device signals for `token` to `signalsUrl`, on the short
 * domain; `sameSite` is whether that's the page's own site (report.ts). Its variables stay
 * inside one function, so the page's own globals are safe.
 * The probes hold the main thread for a moment, so they start only once the page has
 * loaded and the browser is idle (at most 2 s later), out of the way of the site's own
 * loading and hydration. A visitor who leaves (or hides the page) before then still
 * reports, with nothing but the token, so the view counts as having run JavaScript.
 */
export function trackerJs(token: string, signalsUrl: string, sameSite: boolean): string {
    return `(function(){var D=null,T=${jsString(token)},P=${jsString(signalsUrl)},S=${sameSite},C=0,begun=false;${REPORT_JS}function early(){if(begun)return;begun=true;report(P,JSON.stringify({t:T,partial:true}))}addEventListener('pagehide',early);document.addEventListener('freeze',early);document.addEventListener('visibilitychange',function(){if(document.visibilityState==='hidden')early()});function start(){if(begun)return;begun=true;${SCRIPT}}function r(){if(document.readyState!=='complete')return addEventListener('load',r,{once:true});if(window.requestIdleCallback)requestIdleCallback(start,{timeout:2000});else setTimeout(start,1)}r()})();`;
}
