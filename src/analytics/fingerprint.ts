// Groups clicks by device across networks, unlike visitor_hash, which mixes in the IP. Never a
// unique-person identifier: many devices share a header-only fingerprint.

interface FingerprintParts {
    ua?: string | null;
    /** First Accept-Language tag, or navigator.language when reported. */
    language?: string | null;
    timezone?: string | null;
    /** "1920x1080@2" (CSS pixels @ devicePixelRatio). */
    screen?: string | null;
    gpu?: string | null;
    platform?: string | null;
    memory?: number | null;
    touchPoints?: number | null;
    browserVersion?: string | null;
    display?: string | null;
    codecs?: string | null;
    fonts?: string | null;
    settings?: string | null;
    webgl?: string | null;
    keyboard?: string | null;
    intl?: string | null;
    languages?: string | null;
}

const ORDER: (keyof FingerprintParts)[] = [
    'ua',
    'language',
    'timezone',
    'screen',
    'gpu',
    'platform',
    'memory',
    'touchPoints'
];

// Added later, and hashed only when present, so header-only fingerprints keep
// the value they had before these existed.
const EXTRA: (keyof FingerprintParts)[] = [
    'browserVersion',
    'display',
    'codecs',
    'fonts',
    'settings',
    'webgl',
    'keyboard',
    'intl',
    'languages'
];

/** The field order is fixed, so values stay comparable across clicks. */
export function computeFingerprint(parts: FingerprintParts): string | null {
    const field = (key: keyof FingerprintParts) => {
        const value = parts[key];
        return value === null || value === undefined ? '' : String(value);
    };
    const fields = ORDER.map(key => field(key));
    const extra = EXTRA.map(key => field(key));
    if (extra.some(f => f !== '')) fields.push(...extra);
    if (fields.every(f => f === '')) return null;
    return Bun.hash(fields.join('\u0001')).toString(36);
}
