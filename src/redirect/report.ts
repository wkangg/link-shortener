import { clientScript } from './client.macro.ts' with { type: 'macro' };
import './report.client.ts' with { type: 'text' };

/**
 * Whether the page that loads this script is on the same site (registrable domain) as the
 * host it asks. The browser works it out, public suffixes included. Without the header
 * (plain HTTP, Safari before 16.4), after a redirect through another site, or on an http page
 * that loads the script over https, it's false.
 */
export function isSameSite(req: Request): boolean {
    return req.headers.get('sec-fetch-site') === 'same-site';
}

/**
 * Defines `report(url, body)` (report.client.ts) for the scripts that run in visitors'
 * browsers; they define `S`, isSameSite's answer.
 */
export const REPORT_JS = `var report;${clientScript('report.client.ts')}`;
