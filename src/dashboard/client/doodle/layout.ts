import { getArt, type Stamp } from './art.ts';
import { fillPage, hangs, MAX_STRETCH, RISE, rises, TAIL } from './fill.ts';
import {
    CAP,
    charsOf,
    EMOJI_WIDTH,
    isEmoji,
    smooth,
    type SymbolName,
    widthOfWord,
    writeWord
} from './glyphs.ts';
import type { Ecc } from './matrix.ts';
import { capOf, letterGap, type Page, widestRun } from './page.ts';
import type { Point } from './trace.ts';

/** What covers dark squares that no word or larger symbol reaches. */
export const LEFTOVERS = ['squiggles', 'drawings', 'dots', 'both'] as const;
export type Leftovers = (typeof LEFTOVERS)[number];

/** Lines sized to fill the whole code, or one block of words of the same size. */
export const LAYOUTS = ['fill', 'block'] as const;
export type Layout = (typeof LAYOUTS)[number];

export const LETTER_CASES = ['typed', 'mixed', 'upper', 'lower'] as const;
export type LetterCase = (typeof LETTER_CASES)[number];

export interface DoodleOptions {
    text: string;
    layout: Layout;
    /** Whether words may be broken over two lines, which lets them be larger. */
    splitWords: boolean;
    /** Percent of the largest size that fits. */
    textSize: number;
    letterCase: LetterCase;
    underline: boolean;
    /** Percent of the space left by `text` that symbols, small words and larger emoji may fill. */
    symbolAmount: number;
    /** Drawn with the pen, like the letters. */
    symbols: SymbolName[];
    /** Emoji to draw from, and words to write small, such as "🍕 :3 wow". */
    typedSymbols: string;
    leftovers: Leftovers;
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
const MIN_CAP = 3.8;
/** Larger than this looks clumsy, and leaves too little of the code for anything else. */
const MAX_CAP = 0.24;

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
export const wordsOf = (text: string) => text.split(/\s+/).filter(word => widthOfWord(word, 0) > 0);

export interface Placement {
    x: number;
    y: number;
    scale: number;
    angle: number;
    /** How much wider than usual to draw the letters. */
    stretch?: number;
    /** Extra room between letters, in modules. */
    spacing?: number;
    /** Whether to draw small letters nearly as high as capitals. */
    isTall?: boolean;
}

/** Writes a word on the page, turned around its middle. */
export function placeWord(
    word: string,
    pen: number,
    at: Placement
): { strokes: Point[][]; stamps: Stamp[]; width: number } {
    const { strokes, emoji, width } = writeWord(
        word,
        letterGap(pen, at.scale) + (at.spacing ?? 0) / at.scale,
        at.isTall
    );
    const stretch = at.stretch ?? 1;
    const [cos, sin] = [Math.cos(at.angle), Math.sin(at.angle)];
    const [cx, cy] = [(width * stretch) / 2, CAP / 2];
    const move = ([px, py]: Point): Point => {
        const [dx, dy] = [px * stretch - cx, py - cy];
        return [
            at.x + (cx + dx * cos - dy * sin) * at.scale,
            at.y + (cy + dx * sin + dy * cos) * at.scale
        ];
    };
    const stamps = emoji.flatMap(({ char, x: left }): Stamp[] => {
        const art = getArt(char);
        const [x, y] = move([left + EMOJI_WIDTH / 2, cy]);
        const size = EMOJI_WIDTH * at.scale;
        return art ? [{ art, solid: false, x, y, size, turn: at.angle }] : [];
    });
    return {
        strokes: strokes.map(stroke => stroke.map(point => move(point))),
        stamps,
        width: width * stretch
    };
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

interface TextLine {
    words: string[];
    y: number;
    left: number;
    /** Room left over once the words are written with ordinary spaces. */
    spare: number;
}

/** The smallest page a word fits on without being broken, in modules. */
export function pageForWord(word: string, pen: number, layout: Layout = 'block'): number {
    const cap = layout === 'fill' ? capOf(smallestRows(pen), pen) : MIN_CAP;
    const scale = cap / CAP;
    return widthOfWord(word, letterGap(pen, scale)) * scale + 1;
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
    const widthOf = (word: string) => widthOfWord(word, gap) * scale;
    // Emoji reach below the line, where the edge and the corner squares have to stay clear.
    const depth = spec.cap * (words.some(word => isEmoji(word)) ? 1.09 : 1);
    const queue = [...words];
    const lines: TextLine[] = [];
    for (let y = spec.top; queue.length > 0;) {
        if (y + depth > page.size - 0.3) return null;
        const [start, end] = widestRun(page, y - 0.2, y + depth + 0.2);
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
            if (spec.split && line.words.length === 0 && pageForWord(word, page.pen) > page.size) {
                const chars = charsOf(word);
                let count = 0;
                let width = -gap * scale;
                for (const char of chars.slice(0, -1)) {
                    const wide = widthOf(char);
                    if (wide > 0) width += wide + gap * scale;
                    if (width > room) break;
                    count++;
                }
                if (count < 2) break;
                // Addresses read best broken after a dot or slash.
                const joint = chars.slice(0, count).findLastIndex(char => './-_@'.includes(char));
                if (joint > 0) count = joint + 1;
                queue.splice(0, 1, chars.slice(0, count).join(''), chars.slice(count).join(''));
                continue;
            }
            break;
        }
        const text = line.words.join('');
        const top = rises(text) ? y - spec.cap * RISE - page.pen / 2 : y;
        const bottom = y + (hangs(text) ? spec.cap * TAIL + page.pen / 2 : depth);
        if (bottom > page.size) return null;
        // A tail that touches a corner square can keep the code from being found.
        const [low, high] = widestRun(
            page,
            Math.min(y - 0.2, top + 1),
            Math.max(y + depth + 0.2, bottom - 1)
        );
        if (top < 0 || low > start || high < end) {
            queue.unshift(...line.words);
            y += 0.5;
        } else if (line.words.length > 0) {
            lines.push(line);
            y += spec.lineHeight;
        } else y += 0.5;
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

const LINE_HEIGHT = 1.3;
const UNDERLINED_HEIGHT = 1.62;

export function fitCap(page: Page, words: string[], underline: boolean): number | null {
    const height = underline ? UNDERLINED_HEIGHT : LINE_HEIGHT;
    const fit = (split: boolean) =>
        largest(MIN_CAP, page.size * MAX_CAP, cap =>
            Boolean(flow(page, words, { cap, lineHeight: cap * height, top: 0.5, split }))
        );
    return fit(false) ?? fit(true);
}

export interface Writing {
    strokes: Point[][];
    stamps: Stamp[];
    dropped: string[];
    /** Height of a capital, in modules. */
    cap: number;
    /** Share of the page the words fill, when they're laid out to fill it. */
    filled?: number;
    /** Rows left free below lines, for waves. */
    waves: number[];
}

/** Codes this size have no alignment square, and hardly anything to choose. */
export const SMALLEST_SIZE = 21;

/** Letters a thin pen draws can be smaller. */
const smallestRows = (pen: number) => Math.max(3, Math.round(pen * 5.2));
const smallestLine = ({ size, pen }: Page) => (size === SMALLEST_SIZE ? 2 : smallestRows(pen));

/** Writes the words over the whole page, or null when they don't all fit. */
export function writeFilling(
    page: Page,
    words: string[],
    options: DoodleOptions,
    random: Random
): Writing | null {
    const smallest = smallestLine(page);
    const fit = (tallest: number) =>
        fillPage(page, words, { smallest, tallest, split: options.splitWords });
    // Larger letters are hollow and need filling in turn, so they're only for a few words.
    let found = fit(5);
    if (found && found.score < 0.35 && page.size < 35)
        found = fit(Math.round(page.size * 0.27)) ?? found;
    if (!found) return null;
    const mess = options.messiness / 100;
    const strokes: Point[][] = [];
    const stamps: Stamp[] = [];
    for (const { words: pieces, y, left, room, cap, width } of found.lines) {
        const scale = cap / CAP;
        const stretch = 1 + (Math.min(MAX_STRETCH, room / width) - 1) * (0.5 + random() * 0.5);
        // Letters move about on the smallest code, so words need more room to stay apart.
        const between = page.size === SMALLEST_SIZE ? 3 : 1;
        const gaps = charsOf(pieces.join('')).length - 1 + (pieces.length - 1) * (between - 1);
        const spare = room - width * stretch;
        const spacing = gaps > 0 ? Math.min(0.9, spare / gaps) : 0;
        let x = left + (spare - spacing * gaps) * random();
        for (const word of pieces) {
            const angle = (spread(random) * 0.07 * mess) / Math.max(1, (word.length * cap) / 16);
            const placed = placeWord(word, page.pen, {
                x,
                y,
                scale,
                angle,
                stretch,
                spacing: spacing / stretch,
                isTall: page.size === SMALLEST_SIZE && cap < 3
            });
            strokes.push(...placed.strokes);
            stamps.push(...placed.stamps);
            x +=
                (placed.width + (letterGap(page.pen, scale) + 2.4) * stretch) * scale +
                spacing * between;
        }
    }
    const waves = found.lines.map(({ y, cap }) => Math.round(y + cap + page.pen / 2 + 0.15));
    return {
        strokes,
        stamps,
        dropped: [],
        cap: Math.min(...found.lines.map(({ cap }) => cap)),
        filled: found.score,
        waves: waves.filter(row => row < page.size)
    };
}

export function writeText(
    page: Page,
    words: string[],
    options: DoodleOptions,
    random: Random
): Writing {
    const kept = [...words];
    let fitted = fitCap(page, kept, options.underline);
    while (fitted === null && kept.length > 0) {
        kept.pop();
        fitted = fitCap(page, kept, options.underline);
    }
    if (fitted === null || kept.length === 0)
        return { strokes: [], stamps: [], dropped: words, cap: 0, waves: [] };

    const specOf = (cap: number) => ({
        cap,
        lineHeight: cap * (options.underline ? UNDERLINED_HEIGHT : LINE_HEIGHT),
        top: 0.5,
        split: true
    });
    // Smaller text can still fail to fit, when that puts a line beside a corner square.
    const scaled = specOf(Math.max(MIN_CAP, (fitted * options.textSize) / 100));
    const spec = flow(page, kept, scaled) ? scaled : specOf(fitted);
    const { cap, lineHeight: base } = spec;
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
    const strokes: Point[][] = [];
    const stamps: Stamp[] = [];
    for (const line of lines) {
        let spare = line.spare;
        let x = line.left;
        const lineStart = strokes.length;
        line.words.forEach(word => {
            const shift = spare * random() * 0.4 * mess;
            spare -= shift;
            x += shift;
            const scale = (cap / CAP) * (1 - 0.16 * mess * random());
            const placed = placeWord(word, page.pen, {
                x,
                y: line.y + (cap - scale * CAP) * random(),
                scale,
                angle: (spread(random) * 0.13 * mess) / Math.max(1, (word.length * cap) / 16)
            });
            strokes.push(...placed.strokes);
            stamps.push(...placed.stamps);
            x += (placed.width + letterGap(page.pen, scale) + 2.4) * scale;
        });
        const text = line.words.join('');
        // Not where something hangs below the line.
        if (options.underline && !/[gjpqy,;]/.test(text.normalize('NFD')) && !isEmoji(text)) {
            const xs = strokes.slice(lineStart).flatMap(points => points.map(([px]) => px));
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
    return { strokes, stamps, dropped: words.slice(kept.length), cap, waves: [] };
}
