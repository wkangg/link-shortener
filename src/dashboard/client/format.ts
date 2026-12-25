const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat();

export const formatCount = (n: number) => (n >= 10_000 ? compact.format(n) : whole.format(n));

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

/** "512 B", "1.4 MB" (1 KB = 1024 B). */
export function formatBytes(n: number): string {
    let unit = 0;
    while (n >= 1024 && unit < BYTE_UNITS.length - 1) {
        n /= 1024;
        unit++;
    }
    return `${unit === 0 ? n : n.toFixed(n < 10 ? 1 : 0)} ${BYTE_UNITS[unit]}`;
}

/** Whole-percent change from `previous` to `current`; null when there's nothing to compare with. */
export const percentChange = (current: number, previous: number): number | null =>
    previous === 0 ? null : Math.round(((current - previous) / previous) * 100);

/** "+12%", "-3%", "0%". */
export const formatPercent = (pct: number) => `${pct > 0 ? '+' : ''}${pct}%`;

const two = (n: number) => String(n).padStart(2, '0');

/** "45s", "2m 05s", "1h 12m". */
export function formatSeconds(seconds: number): string {
    const s = Math.round(seconds);
    if (s < 60) return `${s}s`;
    return s < 3600
        ? `${Math.floor(s / 60)}m ${two(s % 60)}s`
        : `${Math.floor(s / 3600)}h ${two(Math.floor((s % 3600) / 60))}m`;
}

/** An amount in the currency's smallest unit (cents; whole yen) as money. */
export function formatMoney(amount: number, currency: string): string {
    const money = new Intl.NumberFormat(undefined, { style: 'currency', currency });
    return money.format(amount / 10 ** (money.resolvedOptions().maximumFractionDigits ?? 2));
}

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

export const formatDateTime = (ms: number) =>
    Number.isNaN(new Date(ms).getTime()) ? 'Invalid date' : dateTime.format(ms);
export const formatDate = (ms: number) =>
    Number.isNaN(new Date(ms).getTime()) ? 'Invalid date' : date.format(ms);

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
const RELATIVE_UNITS = [
    ['year', 365 * 24 * 3_600_000],
    ['month', 30 * 24 * 3_600_000],
    ['week', 7 * 24 * 3_600_000],
    ['day', 24 * 3_600_000],
    ['hour', 3_600_000],
    ['minute', 60_000]
] as const;

/** "3 minutes ago", "5 hours ago", "yesterday"; "just now" under a minute. */
export function formatRelative(ms: number, now = Date.now()): string {
    const diff = ms - now;
    for (const [unit, size] of RELATIVE_UNITS) {
        if (Math.abs(diff) >= size) return relative.format(Math.trunc(diff / size), unit);
    }
    return 'just now';
}

/** Whether a link with this expiry has stopped redirecting by `now` (as the redirect decides). */
export const isExpired = (expiresAt: number | null, now: number) =>
    expiresAt !== null && expiresAt <= now;

/** "s.example" from "https://s.example". */
export const hostOf = (origin: string) => origin.replace(/^https?:\/\//, '');

/** A tab title that says which page it is, not just the short domain: "Links · s.example". */
export const pageTitle = (page: string, shortOrigin: string) => `${page} · ${hostOf(shortOrigin)}`;

const regionNames =
    typeof Intl.DisplayNames === 'function'
        ? new Intl.DisplayNames(undefined, { type: 'region' })
        : null;

/** U+1F1E6, the regional indicator for "A"; flags are two of these. */
const REGIONAL_INDICATOR_A = 127_462;

/** Flag emoji + country name for an ISO 3166-1 alpha-2 code. */
export function countryLabel(code: string): string {
    if (!/^[A-Z]{2}$/.test(code)) return code;
    const flag = String.fromCodePoint(
        ...[...code].map(c => REGIONAL_INDICATOR_A + (c.codePointAt(0) ?? 65) - 65)
    );
    let name = code;
    try {
        name = regionNames?.of(code) ?? code;
    } catch {
        // Unknown code: keep it as is.
    }
    return `${flag} ${name}`;
}

/**
 * A readable GPU name from a WebGL renderer string, e.g.
 * "ANGLE (Intel, Intel(R) Arc(TM) 140V GPU (0x000064A0) Direct3D11 vs_5_0 ps_5_0, D3D11)"
 * -> "Intel Arc 140V GPU". Unrecognised strings come back tidied but otherwise whole.
 */
export function gpuName(renderer: string): string {
    // ANGLE wraps "vendor, renderer, backend"; the renderer is the useful part.
    const angle = /^ANGLE \((.*)\)$/.exec(renderer)?.[1]?.split(', ');
    const name = (angle?.[1] ?? renderer)
        .replace(/^ANGLE \w+ Renderer: /, '')
        .replaceAll(/\s*\((R|TM)\)/gi, '')
        .replace(/\s*\(0x[\da-f]+\)/i, '')
        .replace(/\s+(Direct3D|OpenGL|Vulkan|Metal).*$/i, '')
        .replace(/\/PCIe\/SSE2$/, '')
        .replaceAll(/\s+/g, ' ')
        .trim();
    return name || renderer;
}

/** "1440×900 @2x" from a reported "1440x900@2"; "@1x" is left off. */
export function screenLabel(screen: string): string {
    const m = /^(\d+)x(\d+)@([\d.]+)$/.exec(screen);
    if (!m) return screen;
    return `${m[1]}×${m[2]}${m[3] === '1' ? '' : ` @${m[3]}x`}`;
}
