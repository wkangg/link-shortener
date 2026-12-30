import { SYMBOL_NAMES } from './glyphs.ts';
import { type DoodleOptions, MARKS } from './layout.ts';

const KEY = 'qr.handwritten';

export const DEFAULT_DOODLE: DoodleOptions = {
    text: 'Hi! You should scan this code',
    textSize: 100,
    letterCase: 'typed',
    underline: true,
    extraText: '',
    extraAmount: 80,
    symbolAmount: 15,
    symbols: ['heart', 'star', 'smile', 'arrow', 'sparkle'],
    typedSymbols: '^^ :3',
    marks: ['line', 'dot'],
    pen: 0.5,
    messiness: 50,
    version: 0,
    ecc: 'L',
    reliability: 60,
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
            symbols: SYMBOL_NAMES.filter(name => options.symbols.includes(name)),
            marks: MARKS.filter(mark => options.marks.includes(mark))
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
