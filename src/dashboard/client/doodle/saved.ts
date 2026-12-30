import { SYMBOLS } from './art.ts';
import { type DoodleOptions, LEFTOVERS } from './layout.ts';

const KEY = 'qr.handwriting';

export const DEFAULT_DOODLE: DoodleOptions = {
    text: 'Hi! You should scan this code',
    textSize: 100,
    letterCase: 'typed',
    underline: false,
    symbolAmount: 10,
    symbols: [...SYMBOLS],
    typedSymbols: '',
    leftovers: 'dots',
    pen: 0.85,
    messiness: 40,
    version: 0,
    ecc: 'L',
    reliability: 65,
    seed: 1
};

/** Remembered per browser; anything missing, or saved by another version, is the default. */
export function savedDoodle(): DoodleOptions {
    try {
        const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, unknown>;
        const known = Object.entries(saved).filter(
            ([key, value]) =>
                Object.hasOwn(DEFAULT_DOODLE, key) &&
                typeof value === typeof DEFAULT_DOODLE[key as keyof DoodleOptions] &&
                Array.isArray(value) === Array.isArray(DEFAULT_DOODLE[key as keyof DoodleOptions])
        );
        const options: DoodleOptions = { ...DEFAULT_DOODLE, ...Object.fromEntries(known) };
        return {
            ...options,
            symbols: SYMBOLS.filter(char => options.symbols.includes(char)),
            leftovers: LEFTOVERS.includes(options.leftovers) ? options.leftovers : 'dots'
        };
    } catch {
        return DEFAULT_DOODLE;
    }
}

export function saveDoodle(options: DoodleOptions): void {
    try {
        localStorage.setItem(KEY, JSON.stringify(options));
    } catch {
        // Not remembered; still applies for this session.
    }
}
