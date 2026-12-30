const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
export const whole = new Intl.NumberFormat();

export const formatCount = (n: number) => (n >= 10_000 ? compact.format(n) : whole.format(n));

export const plural = (n: number, word: string) =>
    `${whole.format(n)} ${word}${n === 1 ? '' : 's'}`;

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

export function formatBytes(n: number): string {
    let unit = 0;
    // From 1023.5 on, it would round to 1024 of this unit.
    while (n >= 1023.5 && unit < BYTE_UNITS.length - 1) {
        n /= 1024;
        unit++;
    }
    return `${unit === 0 ? n : n.toFixed(n < 10 ? 1 : 0)} ${BYTE_UNITS[unit]}`;
}

export const percentChange = (current: number, previous: number): number | null =>
    previous === 0 ? null : Math.round(((current - previous) / previous) * 100);

export const formatPercent = (pct: number) => `${pct > 0 ? '+' : ''}${pct}%`;

const two = (n: number) => String(n).padStart(2, '0');

export function formatSeconds(seconds: number): string {
    const s = Math.round(seconds);
    if (s < 60) return `${s}s`;
    return s < 3600
        ? `${Math.floor(s / 60)}m ${two(s % 60)}s`
        : `${Math.floor(s / 3600)}h ${two(Math.floor((s % 3600) / 60))}m`;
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

export const hostOf = (origin: string) => origin.replace(/^https?:\/\//, '');

export const pageTitle = (page: string, shortOrigin: string) => `${page} · ${hostOf(shortOrigin)}`;

const regionNames = new Intl.DisplayNames(undefined, { type: 'region' });

/** U+1F1E6, the regional indicator for "A"; flags are two of these. */
const REGIONAL_INDICATOR_A = 127_462;

export function countryLabel(code: string): string {
    if (!/^[A-Z]{2}$/.test(code)) return code;
    const flag = String.fromCodePoint(
        ...[...code].map(c => REGIONAL_INDICATOR_A + (c.codePointAt(0) ?? 65) - 65)
    );
    return `${flag} ${regionNames.of(code) ?? code}`;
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

export function screenLabel(screen: string): string {
    const m = /^(\d+)x(\d+)@([\d.]+)$/.exec(screen);
    if (!m) return screen;
    return `${m[1]}×${m[2]}${m[3] === '1' ? '' : ` @${m[3]}x`}`;
}
