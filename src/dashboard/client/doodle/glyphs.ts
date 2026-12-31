import { getArt } from './art.ts';
import type { Point } from './trace.ts';

/** Capitals span y 0 to CAP, small letters start at 3.2 and descenders end at 11. */
export const CAP = 8;
/** Letters are drawn a little wider than below, to leave room inside for a thick pen. */
const STRETCH = 1.15;

// Pen strokes, separated by "/". The pen curves through the points, except at one marked "!",
// where it turns a corner.
const LETTERS: Record<string, string> = {
    A: '0,8 2.6,0! 5.2,8/1,5.2 4.3,5.2',
    B: '0,0 0,8/0,0 2.8,0.1 4,1.8 2.8,3.6 0,3.8!/0,3.8 3.3,4 4.6,5.8 3.3,7.8 0,8',
    C: '4.8,1.4 3.2,0 1.2,0.8 0,4 1.2,7.3 3.2,8 4.9,6.6',
    D: '0,0 0,8/0,0 2.6,0.3 4.8,2.4 4.8,5.4 2.8,7.7 0,8',
    E: '4.4,0 0,0! 0,8! 4.5,8/0,3.9 3.6,3.9',
    F: '4.5,0 0,0! 0,8/0,3.9 3.6,3.9',
    G: '4.8,1.4 3.2,0 1.2,0.8 0,4 1.2,7.3 3.2,8 4.9,7! 4.9,4.5! 2.9,4.5',
    H: '0,0 0,8/4.8,0 4.8,8/0,4 4.8,4',
    I: '0,0 3,0/1.5,0 1.5,8/0,8 3,8',
    J: '1.4,0 4.4,0/3.3,0 3.3,6 2.2,7.9 0.8,7.7 0,6.2',
    K: '0,0 0,8/4.5,0 0,4.6! 4.8,8',
    L: '0,0 0,8! 4.4,8',
    M: '0,8 0.5,0! 3,5! 5.5,0! 6,8',
    N: '0,8 0,0! 4.8,8! 4.8,0',
    O: '2.6,0 0.7,1.2 0,4 0.7,6.9 2.6,8 4.6,6.9 5.3,4 4.6,1.2 2.6,0',
    P: '0,8 0,0! 3,0.1 4.6,2.1 3.1,4.2 0,4.5',
    Q: '2.6,0 0.7,1.2 0,4 0.7,6.9 2.6,8 4.6,6.9 5.3,4 4.6,1.2 2.6,0/3.3,5.8 5.7,8.6',
    R: '0,8 0,0! 3,0.1 4.5,2 3,4 0,4.3!/2,4.2 4.8,8',
    S: '4.4,1.2 2.8,0 0.8,0.6 0.4,2.4 2.2,3.8 4.2,5 4.3,7 2.4,8 0,6.9',
    T: '0,0 5.2,0/2.6,0 2.6,8',
    U: '0,0 0.1,5.6 1.2,7.7 2.6,8 4,7.6 4.9,5.6 5,0',
    V: '0,0 2.6,8! 5.2,0',
    W: '0,0 1.5,8! 3.3,2.6! 5.1,8! 6.6,0',
    X: '0,0 5,8/5,0 0,8',
    Y: '0,0 2.6,3.9/5.2,0 2.6,3.9 2.6,8',
    Z: '0,0 4.8,0! 0,8! 5,8',
    a: '4,3.8 2.2,3.2 0.5,4.2 0.1,6.2 1.2,8 2.8,7.6 4,5.8/4,3.3 4,6.8 4.6,8',
    b: '0,0 0,8/0,5 1.8,3.4 3.7,4 4.2,5.8 3.3,7.7 1.6,8 0,7',
    c: '3.8,4.2 2.4,3.2 0.7,4 0,5.8 0.8,7.6 2.4,8 3.9,7',
    d: '4,4.4 2.2,3.3 0.5,4.3 0,6 1.1,7.9 2.7,7.7 4,6/4,0 4,8',
    e: '0.2,5.7 3.9,5.5 3.4,3.7 1.8,3.2 0.4,4.3 0.1,6.2 1.2,7.8 2.8,8 4,7',
    f: '3.6,0.8 2.4,0 1.3,1.2 1.3,8/0,3.6 3.2,3.6',
    g: '4,4.2 2.3,3.2 0.5,4.2 0.1,5.9 1.3,7.5 2.8,7.2 4,5.6/4,3.4 4,9 3,10.8 1.4,11 0.2,10',
    h: '0,0 0,8/0,5.2 1.6,3.4 3.1,3.6 3.8,5 3.8,8',
    i: '0.3,3.4 0.3,8/0.3,0.9 0.35,1.1',
    j: '2,3.4 2,9.2 1.2,10.8 0,10.6/2,0.9 2.05,1.1',
    k: '0,0 0,8/3.6,3.4 0,6! 3.8,8',
    l: '0.2,0 0.2,7 1,8',
    m: '0,3.4 0,8/0,5 1.3,3.4 2.6,3.8 2.9,5.2 2.9,8/2.9,5 4.2,3.4 5.5,3.8 5.8,5.2 5.8,8',
    n: '0,3.4 0,8/0,5.2 1.6,3.4 3.1,3.6 3.8,5 3.8,8',
    o: '2.1,3.2 0.5,4.1 0,5.7 0.6,7.4 2.1,8 3.6,7.3 4.2,5.6 3.7,4 2.1,3.2',
    p: '0,3.4 0,11/0,5 1.8,3.3 3.6,3.9 4.2,5.6 3.4,7.4 1.7,7.9 0,6.8',
    q: '4,4.2 2.3,3.2 0.5,4.2 0.1,5.9 1.3,7.7 2.8,7.4 4,5.8/4,3.4 4,11 5.2,10',
    r: '0,3.4 0,8/0,5.4 1.2,3.7 2.9,3.4',
    s: '3.4,3.9 2,3.2 0.5,3.8 0.6,5.1 2.2,5.7 3.5,6.5 3.1,7.8 1.6,8 0,7.3',
    t: '1.5,0.8 1.5,6.6 2.3,8 3.5,7.5/0,3.4 3.3,3.4',
    u: '0,3.4 0.1,6.5 1.1,8 2.6,7.5 3.8,5.8/3.8,3.4 3.8,8',
    v: '0,3.4 2.1,8! 4.2,3.4',
    w: '0,3.4 1.3,8! 2.8,4.4! 4.3,8! 5.6,3.4',
    x: '0,3.4 4,8/4,3.4 0,8',
    y: '0,3.4 2.1,7.6/4.2,3.4 2.1,7.8 0.4,11',
    z: '0,3.4 3.8,3.4! 0,8! 4,8',
    '0': '2.4,0 0.7,1.2 0,4 0.7,6.9 2.4,8 4.1,6.9 4.8,4 4.1,1.2 2.4,0',
    '1': '0,1.7 1.8,0! 1.8,8',
    '2': '0,1.7 1.4,0.1 3.6,0.3 4.4,2.2 3,4.8 0,8! 4.8,8',
    '3': '0.2,0.8 2.2,0 4,1.2 3.6,3.1 1.7,3.8! 4,4.6 4.5,6.4 2.8,8 0,7.2',
    '4': '3.4,8 3.4,0! 0,5.4! 4.8,5.4',
    '5': '4.2,0 0.6,0! 0.3,3.6! 2.6,3 4.5,4.8 4,7.2 2,8 0,7.2',
    '6': '3.8,0 1.4,2 0,5.2 0.9,7.6 2.7,8 4.3,6.4 3.6,4.2 1.8,3.9 0.2,5.4',
    '7': '0,0 4.6,0! 1.6,8',
    '8': '2.3,3.8 0.5,2.2 1.4,0.2 3.3,0.2 4,2.2 2.3,3.8 0.2,5.8 1,7.8 3.5,7.8 4.5,5.8 2.3,3.8',
    '9': '4.1,2.6 2.8,4.3 0.9,4 0.1,2.2 1.2,0.2 3.2,0.2 4.2,2.6 3.4,8',
    '!': '0.4,0 0.3,5.3/0.3,7.7 0.35,7.9',
    '?': '0,1.6 1.4,0 3.4,0.4 3.8,2.2 2,3.9 1.9,5.4/1.9,7.7 1.95,7.9',
    '.': '0.3,7.7 0.35,7.9',
    ',': '0.8,7.3 0.7,8.4 0,9.4',
    ':': '0.3,4 0.35,4.2/0.3,7.5 0.35,7.7',
    ';': '0.7,4 0.75,4.2/0.8,7.3 0.7,8.4 0,9.4',
    "'": '0.3,0 0.2,2',
    '"': '0.2,0 0.1,2/1.9,0 1.8,2',
    '-': '0,4.8 3,4.7',
    _: '0,8.4 4.4,8.4',
    '+': '0,4.6 4,4.6/2,2.6 2,6.6',
    '=': '0,3.6 4,3.6/0,6 4,6',
    '/': '3.6,-0.4 0,8.4',
    '\\': '0,-0.4 3.6,8.4',
    '|': '0.3,-0.4 0.3,8.6',
    '(': '1.8,-0.4 0.3,2 0,4.2 0.4,6.6 1.9,8.8',
    ')': '0,-0.4 1.5,2 1.8,4.2 1.4,6.6 0,8.8',
    '[': '1.9,-0.2 0,-0.2! 0,8.4! 1.9,8.4',
    ']': '0,-0.2 1.9,-0.2! 1.9,8.4! 0,8.4',
    '<': '3.6,2 0,4.8! 3.6,7.6',
    '>': '0,2 3.6,4.8! 0,7.6',
    '^': '0,3 1.6,0! 3.2,3',
    '~': '0,5.2 1.3,4 2.8,5.2 4.2,4',
    '*': '1.9,0.4 1.9,4/0.2,1.2 3.6,3.2/3.6,1.2 0.2,3.2',
    '#': '1.6,0.6 0.9,7.6/3.9,0.6 3.2,7.6/0,2.8 4.9,2.8/0,5.4 4.7,5.4',
    '@': '4.4,3 2.6,2.4 1.7,4.4 2.6,5.8 4.4,4.6/4.5,2.6 4.5,5.4 6,5 6.4,2.8 4.6,0.4 1.8,0.6 0,3.6 0.8,7 3.4,8 5.4,7.4',
    '&': '5,8 1,2.4 1.2,0.5 2.8,0.2 3.3,1.8 0.4,4.8 0.4,7 2.2,8 4.8,5',
    $: '4.4,1.8 2.8,1 0.8,1.4 0.4,2.9 2.2,4 4.2,5 4.3,6.6 2.4,7.3 0,6.4/2.3,-0.4 2.3,8.8',
    '%': '4.8,0 0,8/1,0.2 0,1.3 1,2.4 2,1.3 1,0.2/3.9,5.6 2.9,6.7 3.9,7.8 4.9,6.7 3.9,5.6'
};

// Above the letter; `y` is where small letters start and capitals shift it up.
const ACCENTS: Record<string, string> = {
    '\u0300': '-0.8,-1.9 0.6,-0.7',
    '\u0301': '0.8,-1.9 -0.6,-0.7',
    '\u0302': '-1.2,-0.7 0,-2! 1.2,-0.7',
    '\u0303': '-1.4,-1 -0.5,-1.8 0.5,-1 1.4,-1.8',
    '\u0304': '-1.2,-1.3 1.2,-1.3',
    '\u0308': '-1,-1.4 -0.95,-1.3/1,-1.4 1.05,-1.3',
    '\u030A': '0,-2.4 -0.8,-1.6 0,-0.8 0.8,-1.6 0,-2.4',
    '\u030C': '-1.2,-2 0,-0.7! 1.2,-2'
};

// Symbols fit in a CAP by CAP square.
const SYMBOLS = {
    heart: '4,2.2 2.6,0.4 0.6,0.8 0,2.8 1.4,5.2 4,7.8! 6.6,5.2 8,2.8 7.4,0.8 5.4,0.4 4,2.2',
    star: '4,0! 5.1,2.9! 8,3! 5.7,4.9! 6.6,8! 4,6.2! 1.4,8! 2.3,4.9! 0,3! 2.9,2.9! 4,0!',
    sparkle: '4,0! 4.8,3.2! 8,4! 4.8,4.8! 4,8! 3.2,4.8! 0,4! 3.2,3.2! 4,0!',
    burst: '4,0 4,2.2/4,5.8 4,8/0,4 2.2,4/5.8,4 8,4/1.2,1.2 2.6,2.6/5.4,5.4 6.8,6.8/6.8,1.2 5.4,2.6/2.6,5.4 1.2,6.8',
    smile: '1.8,0.6 1.8,2.6/6,0.6 6,2.6/0,4.6 1.6,7 4,7.8 6.4,7 8,4.6',
    face: '4,0 1.2,1.2 0,4 1.2,6.8 4,8 6.8,6.8 8,4 6.8,1.2 4,0/2.7,2.6 2.7,3.4/5.3,2.6 5.3,3.4/2.2,5 4,6.2 5.8,5',
    arrow: '0,6.4 2.2,3.6 7.6,3.8/5,1 7.8,3.8! 5.2,6.8',
    curl: '0.6,0 0,3.6 1.8,6.4 6.8,6.6/4.6,4.2 7.2,6.6! 4.8,8.4',
    spiral: '4.2,4.4 5.4,3.6 4.4,2 2,2.6 1,5 2.8,7.4 6,7.6 8,5.4',
    flower: '4,2.8 2.8,4 4,5.2 5.2,4 4,2.8/4,2.6 2.8,1 4,0 5.2,1 4,2.6/5.4,4 7,2.8 8,4 7,5.2 5.4,4/4,5.4 5.2,7 4,8 2.8,7 4,5.4/2.6,4 1,5.2 0,4 1,2.8 2.6,4',
    sun: '4,2.2 2.4,3.2 2.4,4.8 4,5.8 5.6,4.8 5.6,3.2 4,2.2/4,0 4,0.6/4,7.4 4,8/0,4 0.6,4/7.4,4 8,4/1,1 1.5,1.5/6.5,6.5 7,7/7,1 6.5,1.5/1.5,6.5 1,7',
    moon: '5.6,0 2.4,0.8 0.8,4 2.4,7.2 5.6,8! 3.8,5.8 3.8,2.2 5.6,0!',
    bolt: '4.8,0! 1,4.6! 3.8,4.6! 2.6,8! 6.6,3.2! 3.8,3.2! 4.8,0!',
    cloud: '1.8,6.8 0,5.4 1,3.6 2.4,3.4 3.4,1.4 5.4,1.4 6.4,3.4 8,4.4 7.8,6.2 6.4,6.8 1.8,6.8',
    cat: '4,8 1.2,7 0.3,4.4 0.6,0! 2.8,1.8! 5.2,1.8! 7.4,0! 7.7,4.4 6.8,7 4,8/2.6,3.8 2.6,4.4/5.4,3.8 5.4,4.4/3.2,5.8 4,6.3 4.8,5.8',
    house: '0,3.8 4,0! 8,3.8/1.2,3 1.2,8! 6.8,8! 6.8,3/3.2,8 3.2,5! 4.8,5! 4.8,8',
    crown: '0,7.4 0,1.4! 2.4,4.4! 4,0.6! 5.6,4.4! 8,1.4! 8,7.4! 0,7.4!',
    diamond: '2,0.8! 6,0.8! 8,3.2! 4,8! 0,3.2! 2,0.8!/0,3.2 8,3.2',
    note: '2.6,6.6 2.6,0.6! 7.4,0! 7.4,5.8/2.6,6.6 1.2,6 0,7 1.2,8 2.6,6.6/7.4,5.8 6,5.2 4.8,6.2 6,7.2 7.4,5.8',
    check: '0,4.4 2.8,7.6! 8,0.4',
    cross: '0.6,0.6 7.4,7.4/7.4,0.6 0.6,7.4',
    wave: '0,4.6 1.4,3 2.8,4.6 4.2,3 5.6,4.6 7,3 8,4.2',
    zigzag: '0,5.6 1.6,2.4! 3.2,5.6! 4.8,2.4! 6.4,5.6! 8,2.4',
    infinity: '4,4 2,2.2 0,4 2,5.8 4,4 6,2.2 8,4 6,5.8 4,4'
};

export type SymbolName = keyof typeof SYMBOLS;
export const SYMBOL_NAMES = Object.keys(SYMBOLS).filter((name): name is SymbolName =>
    Object.hasOwn(SYMBOLS, name)
);

/** Catmull-Rom through the points, in steps of about `step`. */
export function smooth(points: Point[], corners: boolean[], step: number): Point[] {
    const first = points[0];
    if (!first) return [];
    const out: Point[] = [first];
    for (let i = 0; i + 1 < points.length; i++) {
        const [b, c] = [points[i] ?? first, points[i + 1] ?? first];
        const a = corners[i] ? b : (points[i - 1] ?? b);
        const d = corners[i + 1] ? c : (points[i + 2] ?? c);
        const count = Math.max(1, Math.round(Math.hypot(c[0] - b[0], c[1] - b[1]) / step));
        for (let k = 1; k <= count; k++) {
            const t = k / count;
            const at = (axis: 0 | 1) =>
                0.5 *
                (2 * b[axis] +
                    (c[axis] - a[axis]) * t +
                    (2 * a[axis] - 5 * b[axis] + 4 * c[axis] - d[axis]) * t ** 2 +
                    (3 * b[axis] - a[axis] - 3 * c[axis] + d[axis]) * t ** 3);
            out.push([at(0), at(1)]);
        }
    }
    return out;
}

function parse(source: string, stretch: number): Point[][] {
    return source.split('/').map(stroke => {
        const corners: boolean[] = [];
        const points = stroke.split(' ').map((pair): Point => {
            corners.push(pair.endsWith('!'));
            const [x = 0, y = 0] = pair.replace('!', '').split(',').map(Number);
            return [x * stretch, y];
        });
        return smooth(points, corners, 0.35);
    });
}

const parsed = new Map<string, Point[][]>();

function strokesOf(source: string, stretch = STRETCH): Point[][] {
    let strokes = parsed.get(source);
    if (!strokes) {
        strokes = parse(source, stretch);
        parsed.set(source, strokes);
    }
    return strokes;
}

export const symbolStrokes = (name: SymbolName): Point[][] => strokesOf(SYMBOLS[name], 1);

const right = (strokes: Point[][]) => Math.max(0, ...strokes.flat().map(([x]) => x));

/** Width of an emoji in a word. */
export const EMOJI_WIDTH = CAP * 1.15;

interface Glyph {
    strokes: Point[][];
    width: number;
}

/** A letter with its accents, or null when it can't be drawn. */
function glyph(char: string): Glyph | null {
    const [base = '', ...marks] = char.normalize('NFD');
    const source = Object.hasOwn(LETTERS, base) ? LETTERS[base] : undefined;
    if (!source) return null;
    const accents = marks.map(mark => ACCENTS[mark]);
    if (accents.includes(undefined)) return null;
    const strokes = strokesOf(source);
    const width = right(strokes);
    const top = base === base.toUpperCase() ? 0 : 3.2;
    return {
        width,
        strokes: [
            // An accent takes the place of the dot on i and j.
            ...(accents.length > 0 && /[ij]/.test(base) ? strokes.slice(0, 1) : strokes),
            ...accents.flatMap(accent =>
                strokesOf(accent ?? '').map(stroke =>
                    stroke.map(([x, y]): Point => [x + width / 2, y + top])
                )
            )
        ]
    };
}

export const isEmoji = (char: string) =>
    /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(char);

const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export const charsOf = (text: string) => [...segments.segment(text)].map(s => s.segment);

/** Characters of `text` that can't be drawn, each once. */
export function undrawable(text: string): string[] {
    return [...new Set(charsOf(text))].filter(char => {
        if (char.trim() === '') return false;
        // One that hasn't been looked for yet may still turn out fine.
        return isEmoji(char) ? getArt(char) === null : !glyph(char);
    });
}

export interface Word {
    strokes: Point[][];
    /** Emoji in the word, by where their left edges are. */
    emoji: { char: string; x: number }[];
    width: number;
}

interface Metrics {
    letters: number;
    width: number;
}
const metrics = new Map<string, Metrics>();

/** How wide `writeWord` draws a word, without drawing it: layouts ask for this many times. */
export function widthOfWord(word: string, gap: number): number {
    let known = metrics.get(word);
    if (!known) {
        const widths = charsOf(word).flatMap(char => {
            if (isEmoji(char)) return getArt(char) ? [EMOJI_WIDTH] : [];
            return glyph(char)?.width ?? [];
        });
        known = { letters: widths.length, width: widths.reduce((sum, width) => sum + width, 0) };
        // Whether an emoji can be drawn isn't known until it has loaded.
        if (!isEmoji(word)) {
            if (metrics.size > 2000) metrics.clear();
            metrics.set(word, known);
        }
    }
    return known.width + gap * Math.max(0, known.letters - 1);
}

/** Letters with nothing above the middle, and those of them with a tail. */
const LOW = /^[acemnorsuvwxz]$/;
const LOW_TAILED = /^[gpqy]$/;

/**
 * Handwrites one word, with letters `gap` apart. Skips what can't be drawn. `isTall` draws small
 * letters nearly as high as capitals, for text so small that they would fill in.
 */
export function writeWord(word: string, gap: number, isTall = false): Word {
    const strokes: Point[][] = [];
    const emoji: Word['emoji'] = [];
    let x = 0;
    for (const char of charsOf(word)) {
        if (isEmoji(char)) {
            if (!getArt(char)) continue;
            emoji.push({ char, x });
            x += EMOJI_WIDTH + gap;
            continue;
        }
        const letter = glyph(char);
        if (!letter) continue;
        const left = x;
        const taller = isTall ? (LOW.test(char) ? 1.45 : LOW_TAILED.test(char) ? 1.25 : 1) : 1;
        for (const stroke of letter.strokes) {
            strokes.push(
                stroke.map(([px, py]): Point => [
                    px + left,
                    py < CAP ? CAP - (CAP - py) * taller : py
                ])
            );
        }
        x += letter.width + gap;
    }
    return { strokes, emoji, width: Math.max(0, x - gap) };
}
