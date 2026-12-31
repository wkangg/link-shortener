import { SYMBOL_NAMES } from './glyphs.ts';
import { type DoodleOptions, LAYOUTS, LEFTOVERS, LETTER_CASES } from './layout.ts';
import { ECCS, MAX_DOODLE_VERSION } from './matrix.ts';

const KEY = 'qr.handwriting';
export const MAX_TEXT = 200;
export const MAX_TYPED = 100;

export const DEFAULT_DOODLE: DoodleOptions = {
    text: 'Hi! You should scan this code',
    layout: 'fill',
    splitWords: false,
    textSize: 100,
    letterCase: 'typed',
    underline: false,
    symbolAmount: 10,
    symbols: [
        'heart',
        'star',
        'sparkle',
        'moon',
        'bolt',
        'cloud',
        'cat',
        'house',
        'crown',
        'diamond',
        'flower',
        'smile',
        'arrow',
        'note'
    ],
    typedSymbols: '',
    leftovers: 'squiggles',
    pen: 0.75,
    messiness: 40,
    version: 0,
    ecc: 'L',
    reliability: 75,
    seed: 1
};

const oneOf = <T>(all: readonly T[], value: T, other: T) => (all.includes(value) ? value : other);
const within = (value: number, least: number, most: number) =>
    Math.min(most, Math.max(least, value));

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
            text: options.text.slice(0, MAX_TEXT),
            typedSymbols: options.typedSymbols.slice(0, MAX_TYPED),
            // Their order matters: the same symbols in another give another drawing.
            symbols: [...new Set(options.symbols)].filter(name => SYMBOL_NAMES.includes(name)),
            layout: oneOf(LAYOUTS, options.layout, DEFAULT_DOODLE.layout),
            leftovers: oneOf(LEFTOVERS, options.leftovers, DEFAULT_DOODLE.leftovers),
            letterCase: oneOf(LETTER_CASES, options.letterCase, DEFAULT_DOODLE.letterCase),
            ecc: oneOf(ECCS, options.ecc, DEFAULT_DOODLE.ecc),
            textSize: within(options.textSize, 40, 100),
            symbolAmount: within(options.symbolAmount, 0, 100),
            messiness: within(options.messiness, 0, 100),
            reliability: within(options.reliability, 0, 100),
            pen: within(options.pen, 0.5, 1),
            version: within(Math.round(options.version), 0, MAX_DOODLE_VERSION),
            seed: Math.max(0, Math.round(options.seed))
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
