import {
    CAP,
    charsOf,
    type Point,
    smooth,
    type Stroke,
    type SymbolName,
    wordGlyph
} from './glyphs.ts';
import type { Ecc } from './matrix.ts';

export const MARKS = ['line', 'dot', 'dash', 'star', 'heart', 'plus', 'cross'] as const;
export type Mark = (typeof MARKS)[number];

export type LetterCase = 'typed' | 'mixed' | 'upper' | 'lower';

export interface DoodleOptions {
    text: string;
    /** Percent of the largest size that fits. */
    textSize: number;
    letterCase: LetterCase;
    underline: boolean;
    /** Small words for the gaps, separated by spaces. Each is written once at most. */
    extraText: string;
    /** Percent of the space left by `text` that small words and symbols try to fill. */
    extraAmount: number;
    symbolAmount: number;
    symbols: SymbolName[];
    /** Symbols typed as text, such as ":3 <3", separated by spaces. */
    typedSymbols: string;
    /** What covers dark squares that no word or symbol reaches. */
    marks: Mark[];
    /** Pen width in modules. */
    pen: number;
    messiness: number;
    /** QR version, or 0 to choose one that suits the text. */
    version: number;
    ecc: Ecc;
    /**
     * 0 to 100. Higher keeps lines farther from light squares, which bends letters more but
     * survives blur, and leaves more of the error correction for real damage.
     */
    reliability: number;
    seed: number;
}

export type Random = () => number;

/** Smallest readable capital, in modules. */
const MIN_CAP = 3.6;
export const COMFORTABLE_CAP = 5;
export function randomFrom(seed: number): Random {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
        return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
}

export const pick = <T>(items: readonly T[], random: Random): T | undefined =>
    items[Math.floor(random() * items.length)];
export const spread = (random: Random) => random() * 2 - 1;
/** Words with at least one character there's handwriting for. */
export const wordsOf = (text: string) =>
    text.split(/\s+/).filter(word => wordGlyph(word, 0).strokes.length > 0);

export function place(
    strokes: Stroke[],
    at: { x: number; y: number; scale: number; angle: number; width: number }
): Stroke[] {
    const [cos, sin] = [Math.cos(at.angle), Math.sin(at.angle)];
    const [cx, cy] = [at.width / 2, CAP / 2];
    return strokes.map(stroke =>
        stroke.map(([px, py]): Point => {
            const [dx, dy] = [px - cx, py - cy];
            return [
                at.x + (cx + dx * cos - dy * sin) * at.scale,
                at.y + (cy + dx * sin + dy * cos) * at.scale
            ];
        })
    );
}

export function applyCase(word: string, letterCase: LetterCase, random: Random): string {
    switch (letterCase) {
        case 'upper':
            return word.toUpperCase();
        case 'lower':
            return word.toLowerCase();
        case 'mixed':
            return charsOf(word)
                .map(char => (random() < 0.4 ? char.toUpperCase() : char.toLowerCase()))
                .join('');
        case 'typed':
            return word;
    }
}

export const letterGap = (pen: number, scale: number) => 1.1 + pen / scale;

interface TextLine {
    words: string[];
    y: number;
    left: number;
    /** Room left over once the words are written with ordinary spaces. */
    spare: number;
}

export interface Page {
    size: number;
    /** How far a line should stay from the middle of a light module. */
    outside: number;
    blocked: Uint8Array;
    pen: number;
}

/** The widest run of columns free over some rows. */
function widestRun(page: Page, top: number, bottom: number): [left: number, right: number] {
    const { size, blocked } = page;
    let best: [number, number] = [0, 0];
    let start = 0;
    for (let x = 0; x <= size; x++) {
        let free = x < size;
        for (let y = Math.max(0, Math.floor(top)); free && y < Math.min(size, bottom); y++) {
            if (blocked[y * size + x]) free = false;
        }
        if (free) continue;
        if (x - start > best[1] - best[0]) best = [start, x];
        start = x + 1;
    }
    return best;
}

/** Writes words along lines of one height, or null when they don't all fit. */
function flow(
    page: Page,
    words: string[],
    spec: { cap: number; lineHeight: number; top: number; split: boolean }
): TextLine[] | null {
    const scale = spec.cap / CAP;
    const gap = letterGap(page.pen, scale);
    const space = (gap + 2.4) * scale;
    const widthOf = (word: string) => wordGlyph(word, gap).width * scale;
    const queue = [...words];
    const lines: TextLine[] = [];
    for (let y = spec.top; queue.length > 0; y += spec.lineHeight) {
        if (y + spec.cap > page.size - 0.3) return null;
        const [start, end] = widestRun(page, y - 0.2, y + spec.cap + 0.2);
        const left = start + (start > 0 ? 0.8 : 0.4);
        const room = end - (end < page.size ? 0.8 : 0.4) - left;
        const line: TextLine = { words: [], y, left, spare: room };
        for (;;) {
            const word = queue[0];
            if (word === undefined) break;
            const needed = widthOf(word) + (line.words.length > 0 ? space : 0);
            if (needed <= line.spare) {
                line.words.push(word);
                line.spare -= needed;
                queue.shift();
                continue;
            }
            // Only a word too wide for any line is broken, and only at the start of one.
            if (spec.split && line.words.length === 0 && widthOf(word) > page.size - 1) {
                const chars = charsOf(word);
                let count = chars.length - 1;
                while (count > 1 && widthOf(chars.slice(0, count).join('')) > room) count--;
                if (count < 2) break;
                queue.splice(0, 1, chars.slice(0, count).join(''), chars.slice(count).join(''));
                continue;
            }
            break;
        }
        if (line.words.length > 0) lines.push(line);
    }
    return lines;
}

/** Largest value in [low, high] that `fits`, or null when even `low` doesn't. */
function largest(low: number, high: number, fits: (value: number) => boolean): number | null {
    if (!fits(low)) return null;
    let [good, bad] = [low, high];
    if (fits(high)) return high;
    for (let i = 0; i < 9; i++) {
        const middle = (good + bad) / 2;
        if (fits(middle)) good = middle;
        else bad = middle;
    }
    return good;
}

const LINE_HEIGHT = 1.42;
const UNDERLINED_HEIGHT = 1.62;

export function fitCap(page: Page, words: string[], underline: boolean): number | null {
    const height = underline ? UNDERLINED_HEIGHT : LINE_HEIGHT;
    const fit = (split: boolean) =>
        largest(MIN_CAP, page.size / 3, cap =>
            Boolean(flow(page, words, { cap, lineHeight: cap * height, top: 0.5, split }))
        );
    const whole = fit(false);
    return whole !== null && whole >= COMFORTABLE_CAP ? whole : (fit(true) ?? whole);
}

export function writeText(
    page: Page,
    words: string[],
    options: DoodleOptions,
    random: Random
): { strokes: Stroke[]; dropped: string[] } {
    const kept = [...words];
    let fitted = fitCap(page, kept, options.underline);
    while (fitted === null && kept.length > 0) {
        kept.pop();
        fitted = fitCap(page, kept, options.underline);
    }
    if (fitted === null || kept.length === 0) return { strokes: [], dropped: words };

    const cap = Math.max(MIN_CAP, (fitted * options.textSize) / 100);
    const base = cap * (options.underline ? UNDERLINED_HEIGHT : LINE_HEIGHT);
    const spec = { cap, lineHeight: base, top: 0.5, split: true };
    const lineHeight =
        largest(base, base * 1.25, value =>
            Boolean(flow(page, kept, { ...spec, lineHeight: value }))
        ) ?? base;
    const top =
        largest(0.5, page.size, value =>
            Boolean(flow(page, kept, { ...spec, lineHeight, top: value }))
        ) ?? 0.5;
    const lines =
        flow(page, kept, { ...spec, lineHeight, top: 0.5 + (top - 0.5) * random() }) ??
        flow(page, kept, { ...spec, lineHeight }) ??
        [];

    const mess = options.messiness / 100;
    const strokes: Stroke[] = [];
    for (const line of lines) {
        let spare = line.spare;
        let x = line.left;
        const lineStart = strokes.length;
        line.words.forEach((word, i) => {
            const shift = spare * random() * (i === 0 ? 0.6 : 0.5);
            spare -= shift;
            x += shift;
            const scale = (cap / CAP) * (1 - 0.16 * mess * random());
            const gap = letterGap(page.pen, scale);
            const { strokes: glyph, width } = wordGlyph(word, gap);
            strokes.push(
                ...place(glyph, {
                    x,
                    y: line.y + (cap - scale * CAP) * random(),
                    scale,
                    angle: (spread(random) * 0.13 * mess) / Math.max(1, (width * scale) / 10),
                    width
                })
            );
            x += (width + gap + 2.4) * scale;
        });
        if (options.underline && !/[gjpqy,;]/.test(line.words.join(''))) {
            const xs = strokes
                .slice(lineStart)
                .flat()
                .map(([px]) => px);
            const [from, to] = [Math.min(...xs), Math.max(...xs)];
            // Along the middle of a row, so a straight pen covers it.
            const y = Math.floor(line.y + cap * 1.26) + 0.5;
            const [start, end] = widestRun(page, y - 0.8, y + 0.8);
            if (y > page.size - 0.5 || start + 1 > to || end - 1 < from) continue;
            const [a, b] = [Math.max(from, start + 0.6), Math.min(to, end - 0.6)];
            const bends = Math.max(2, Math.round((b - a) / 3.5));
            const points = Array.from({ length: bends + 1 }, (_, i): Point => [
                a + ((b - a) * i) / bends,
                y + (i % 2 ? 0.2 : -0.2) * (0.4 + mess)
            ]);
            strokes.push(smooth(points, [], 0.2));
        }
    }
    return { strokes, dropped: words.slice(kept.length) };
}
