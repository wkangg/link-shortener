import { DARK, getArt, LIGHT, type Stamp, stampOutlines } from './art.ts';
import { CAP, charsOf, isEmoji } from './glyphs.ts';
import {
    applyCase,
    type DoodleOptions,
    type Page,
    placeWord,
    type Random,
    randomFrom,
    spread,
    wordsOf,
    writeText,
    type Writing
} from './layout.ts';
import { MAX_DOODLE_VERSION, OpenCode, smallestVersion } from './matrix.ts';
import { fitStamps, placeStamps, steady, tinyStamp, tinyStamps } from './stamps.ts';
import type { Point } from './trace.ts';

export interface Doodle {
    size: number;
    version: number;
    pen: number;
    /** Middles of the pen strokes that make up the words. */
    lines: Point[][];
    stamps: Stamp[];
    /** Middles of dark squares covered with a dot. */
    dots: Point[];
    /** Where ink has to be rubbed out for a square to read as light. */
    gaps: Point[];
    /** Top left corners of the finder and alignment squares, with their sizes. */
    squares: { x: number; y: number; size: number }[];
    /** Largest share of any block's error correction the drawing uses, 0 to 1. */
    used: number;
    /** Words of `text` there was no room for. */
    dropped: string[];
}

const REACH = 1.6;
/** Farther than this, a dark square gets its own mark instead of bending a letter. */
const PULL = 0.75;
const MASK_COUNT = 8;
const DOT = 0.36;
const GAP = 0.26;

/** Calls back for every module whose middle is within `reach` of a point. */
function eachNear(
    x: number,
    y: number,
    size: number,
    reach: number,
    visit: (module: number, distance: number) => void
) {
    const right = Math.min(size - 1, x - 0.5 + reach);
    const bottom = Math.min(size - 1, y - 0.5 + reach);
    for (let my = Math.max(0, Math.ceil(y - 0.5 - reach)); my <= bottom; my++) {
        for (let mx = Math.max(0, Math.ceil(x - 0.5 - reach)); mx <= right; mx++) {
            // Not Math.hypot: it's several times slower, and this runs millions of times.
            const square = (mx + 0.5 - x) ** 2 + (my + 0.5 - y) ** 2;
            if (square <= reach * reach) visit(my * size + mx, Math.sqrt(square));
        }
    }
}

/** Distance from each module's middle to the nearest stroke, Infinity past `reach`. */
class InkMap {
    readonly distance: Float32Array;
    readonly nearest: Int32Array;

    constructor(readonly size: number) {
        this.distance = new Float32Array(size * size).fill(Infinity);
        this.nearest = new Int32Array(size * size).fill(-1);
    }

    static of(strokes: Point[][], size: number): InkMap {
        const map = new InkMap(size);
        for (const stroke of strokes) for (const [x, y] of stroke) map.add(x, y);
        return map;
    }

    add(x: number, y: number, id = -1) {
        eachNear(x, y, this.size, REACH, (module, distance) => {
            if (distance >= (this.distance[module] ?? 0)) return;
            this.distance[module] = distance;
            this.nearest[module] = id;
        });
    }
}

const boxOf = (stroke: Point[]) => {
    const [xs, ys] = [stroke.map(([x]) => x), stroke.map(([, y]) => y)];
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] as const;
};

/** Groups consecutive strokes whose boxes overlap: the parts of one letter. */
function groupStrokes(strokes: Point[][]): Point[][][] {
    const groups: Point[][][] = [];
    for (const stroke of strokes) {
        const group = groups.at(-1);
        const [left, top, right, bottom] = boxOf(stroke);
        const box = group && boxOf(group.flat());
        if (
            group &&
            box &&
            left <= box[2] + 0.1 &&
            right >= box[0] - 0.1 &&
            top <= box[3] + 2 &&
            bottom >= box[1] - 2
        ) {
            group.push(stroke);
        } else groups.push([stroke]);
    }
    return groups;
}

/** Moves each letter a little, to where it needs the least bending. */
function nudgeLetters(letters: Point[][][], code: OpenCode, page: Page): Point[][][] {
    return letters.map(letter => {
        let best = letter;
        let least = Infinity;
        for (let dy = -0.45; dy < 0.5; dy += 0.15) {
            for (let dx = -0.45; dx < 0.5; dx += 0.15) {
                const moved = letter.map(stroke => stroke.map(([x, y]): Point => [x + dx, y + dy]));
                let cost = Math.hypot(dx, dy) * 0.12;
                InkMap.of(moved, page.size).distance.forEach((distance, module) => {
                    if (distance > 1) return;
                    if (page.blocked[module] && distance < page.pen / 2 + 0.4) cost += 1;
                    else if (code.value[module] === 0) {
                        cost += Math.max(0, page.outside - distance) ** 2;
                    } else {
                        cost += Math.min(PULL, Math.max(0, distance - page.inside)) ** 2;
                    }
                });
                if (cost < least) [best, least] = [moved, cost];
            }
        }
        return best;
    });
}

/** Bends the strokes through dark squares and around light ones, keeping them smooth. */
function bend(strokes: Point[][], code: OpenCode, page: Page): Point[][] {
    const { size } = code;
    const home = strokes.flat();
    const n = home.length;
    let move = new Float32Array(n * 2);
    const at = (i: number, axis: 0 | 1) => (home[i]?.[axis] ?? 0) + (move[i * 2 + axis] ?? 0);
    const nudge = (i: number, dx: number, dy: number) => {
        move[i * 2] = (move[i * 2] ?? 0) + dx;
        move[i * 2 + 1] = (move[i * 2 + 1] ?? 0) + dy;
    };
    const strokeAt = strokes.flatMap((stroke, s) => stroke.map(() => s));

    for (let round = 0; round < 45; round++) {
        // Neighbours share each push, which keeps a bend round instead of a spike.
        const next = new Float32Array(move);
        for (let i = 0; i < n; i++) {
            const before = strokeAt[i - 1] === strokeAt[i] ? i - 1 : i;
            const after = strokeAt[i + 1] === strokeAt[i] ? i + 1 : i;
            for (const axis of [0, 1]) {
                const sum =
                    (move[before * 2 + axis] ?? 0) +
                    (move[i * 2 + axis] ?? 0) +
                    (move[after * 2 + axis] ?? 0);
                next[i * 2 + axis] = (sum / 3) * 0.985;
            }
        }
        move = next;

        const ink = new InkMap(size);
        for (let i = 0; i < n; i++) ink.add(at(i, 0), at(i, 1), i);
        for (let module = 0; module < size * size; module++) {
            const distance = ink.distance[module] ?? Infinity;
            const i = ink.nearest[module] ?? -1;
            if (code.value[module] !== 1 || page.blocked[module]) continue;
            if (i < 0 || distance <= page.inside || distance > PULL) continue;
            const pull = ((distance - page.inside) / distance) * 0.8;
            const dx = ((module % size) + 0.5 - at(i, 0)) * pull;
            const dy = (Math.floor(module / size) + 0.5 - at(i, 1)) * pull;
            for (let k = -3; k <= 3; k++) {
                if (strokeAt[i + k] !== strokeAt[i]) continue;
                const share = 1 - Math.abs(k) / 4;
                nudge(i + k, dx * share, dy * share);
            }
        }
        for (let i = 0; i < n; i++) {
            const [x, y] = [at(i, 0), at(i, 1)];
            eachNear(x, y, size, page.outside, (module, distance) => {
                if (code.value[module] === 1) return;
                const push = ((page.outside - distance) / Math.max(0.01, distance)) * 0.5;
                const [mx, my] = [(module % size) + 0.5, Math.floor(module / size) + 0.5];
                nudge(i, (x - mx) * push, (y - my) * push);
            });
        }
    }
    let index = 0;
    return strokes.map(stroke =>
        stroke.map((): Point => {
            const i = index++;
            return [at(i, 0), at(i, 1)];
        })
    );
}

function squaresOf(code: OpenCode): Doodle['squares'] {
    const { size, types } = code;
    const far = size - 7;
    const squares = [
        { x: 0, y: 0, size: 7 },
        { x: far, y: 0, size: 7 },
        { x: 0, y: far, size: 7 }
    ];
    const isAlignment = (x: number, y: number) => x >= 0 && y >= 0 && types[y * size + x] === 4;
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            if (isAlignment(x, y) && !isAlignment(x - 1, y) && !isAlignment(x, y - 1)) {
                squares.push({ x, y, size: 5 });
            }
        }
    }
    return squares;
}

/** Part of the code to keep the words in: how far from its left, right and top edges. */
interface Area {
    left: number;
    right: number;
    top: number;
}

// Words in one block leave the squares that can't be chosen at the sides, where symbols
// cover them. The corner squares are 8 wide with their margins.
const AREAS: Area[] = [
    { left: 8, right: 8, top: 0 },
    { left: 8, right: 0, top: 0 },
    { left: 0, right: 0, top: 0 },
    { left: 0, right: 0, top: 8 },
    { left: 5, right: 5, top: 8 }
];

function pageFor(code: OpenCode, options: DoodleOptions, area?: Area): Page {
    const { pen, reliability } = options;
    const { size } = code;
    return {
        size,
        pen,
        inside: Math.max(0.05, pen / 2 - 0.2),
        outside: pen / 2 + 0.12 + reliability * 0.002,
        // Timing dots (3) run through the drawing; format and version bits (1) sit by the
        // corner squares.
        blocked: code.types.map((type, module) => {
            const [x, y] = [module % size, Math.floor(module / size)];
            const outOfArea = area && (x < area.left || x >= size - area.right || y < area.top);
            return Number((type !== 0 && type !== 3) || outOfArea);
        })
    };
}

interface Draft {
    code: OpenCode;
    page: Page;
    text: Writing;
    ink: InkMap;
    random: Random;
    /** Lower is neater. */
    cost: number;
}

/** Writes the words, and spends free bits on the squares under and right beside them. */
function draft(
    link: string,
    options: DoodleOptions,
    version: number,
    area: Area,
    mask: number
): Draft {
    const random = randomFrom(options.seed * 31 + version);
    const code = new OpenCode(link, version, options.ecc, mask);
    const words = wordsOf(options.text).map(word => applyCase(word, options.letterCase, random));
    const text = writeText(pageFor(code, options, area), words, options, random);
    text.stamps = text.stamps.map(stamp => steady(stamp, options.reliability, random));
    const page = pageFor(code, options);
    const { size } = code;
    const ink = InkMap.of(text.strokes, size);
    const edge = (page.inside + page.outside) / 2;

    const wanted: { module: number; want: number; weight: number }[] = [];
    ink.distance.forEach((distance, module) => {
        if (distance > page.outside + 0.6) return;
        const beside = distance - edge;
        const weight = beside < 0 ? 0.7 - beside * 2 : 0.8 - Math.max(0, beside - 0.3) * 0.7;
        wanted.push({ module, want: Number(beside < 0), weight });
    });
    for (const stamp of text.stamps) {
        for (const { module, ink } of placeStamps([stamp], size, options.reliability)) {
            wanted.push({ module, want: Number(ink > 0.5), weight: 0.3 + Math.abs(ink - 0.5) });
        }
    }
    wanted.sort((a, b) => b.weight - a.weight);
    let cost = text.dropped.length * 100 - Math.min(0.16, text.cap / size) * 500 + size;
    for (const { module, want, weight } of wanted) {
        if (!page.blocked[module] && !code.set(module, want)) cost += weight * (want ? 0.8 : 1);
    }
    return { code, page, text, ink, random, cost };
}

/** Writes typed words such as ":3" small, wherever they need the fewest squares changed. */
function addSmallWords(from: Draft, words: string[], taken: Uint8Array): void {
    const { page, random, code } = from;
    const { size } = page;
    for (const word of words) {
        let best: { strokes: Point[][]; stamps: Stamp[]; ink: InkMap } | null = null;
        let least = Infinity;
        for (let attempt = 0; attempt < 60; attempt++) {
            const at = {
                x: random() * size,
                y: 0.5 + random() * (size - 5),
                scale: (3.6 + random()) / CAP,
                angle: spread(random) * 0.12
            };
            const { strokes, stamps } = placeWord(word, page.pen, at);
            const points = strokes.flat();
            if (points.some(([x, y]) => x < 0.4 || y < 0.4 || x > size - 0.4 || y > size - 0.4)) {
                continue;
            }
            const ink = InkMap.of(strokes, size);
            let cost = 0;
            ink.distance.forEach((distance, module) => {
                if (distance > page.outside + 0.3) return;
                if (taken[module] || page.blocked[module]) cost = Infinity;
                if (code.isFree(module)) cost += 0.3;
                else if ((code.value[module] === 1) !== distance < 0.45) cost++;
            });
            if (cost < least) [best, least] = [{ strokes, stamps, ink }, cost];
        }
        if (!best) continue;
        best.ink.distance.forEach((distance, module) => {
            if (distance > page.outside + 0.3) return;
            code.set(module, Number(distance < 0.45));
            taken[module] = 1;
        });
        from.text.strokes.push(...best.strokes);
        from.text.stamps.push(...best.stamps);
    }
}

function* finish(
    from: Draft,
    options: DoodleOptions,
    version: number
): Generator<undefined, Doodle> {
    const { page, text, ink, random } = from;
    const { size } = page;
    const { types } = from.code;
    const near = page.pen / 2 + 0.42;
    // Squares that no symbol may use: corner squares, words, and in time other symbols.
    const taken = Uint8Array.from(types, (type, module) =>
        Number(type === 2 || type === 4 || (ink.distance[module] ?? 9) < near)
    );
    for (const { module } of placeStamps(text.stamps, size, options.reliability)) taken[module] = 1;
    const open = taken.filter(value => value === 0).length;

    const typed = wordsOf(options.typedSymbols);
    const chars = [
        ...options.symbols,
        ...typed.flatMap(word => charsOf(word)).filter(char => isEmoji(char))
    ];
    const arts = [...new Set(chars)].flatMap(char => getArt(char) ?? []);
    const amount = options.symbolAmount / 100;
    if (amount > 0) {
        const written = typed.filter(word => !charsOf(word).every(char => isEmoji(char)));
        addSmallWords(from, written, taken);
    }
    const stamps = yield* fitStamps(from.code, arts, taken, {
        area: open * amount,
        reliability: options.reliability,
        random
    });
    const { code } = stamps;

    // Whatever is still undecided stays white, first where it shows most: near the words.
    const rest = [...code.value.keys()].filter(module => code.isFree(module));
    const away = (module: number) => ink.distance[module] ?? Infinity;
    for (const module of rest.toSorted((a, b) => away(a) - away(b))) {
        code.set(module, Number(away(module) < (page.inside + page.outside) / 2));
    }
    const filled = yield* stamps.fill();

    const lines = bend(nudgeLetters(groupStrokes(text.strokes), code, page).flat(), code, page);
    const drawn = [...text.stamps, ...filled];
    const written = InkMap.of(lines, size);
    const stamped = new Map<number, number>();
    for (const { module, ink } of placeStamps(drawn, size, options.reliability)) {
        stamped.set(module, Math.max(ink, stamped.get(module) ?? 0));
    }
    const bare = new Set<number>();
    const smudged = new Set<number>();
    for (let module = 0; module < size * size; module++) {
        if (types[module] === 2 || types[module] === 4) continue;
        const distance = written.distance[module] ?? Infinity;
        const ink = stamped.get(module) ?? 0;
        if (code.value[module] === 1) {
            if (distance > page.pen / 2 - 0.08 && ink <= DARK) bare.add(module);
        } else if (distance < page.pen / 2 + 0.06 || ink >= LIGHT) smudged.add(module);
    }
    const used = spendCorrection(code, bare, smudged, 0.2 * (1 - options.reliability / 100));
    const tiny = tinyStamps(arts, options.reliability);
    const dots: Point[] = [];
    for (const module of bare) {
        const middle: Point = [(module % size) + 0.5, Math.floor(module / size) + 0.5];
        // Beside other ink there's only room for a dot.
        const crowded =
            (written.distance[module] ?? 9) < page.pen / 2 + 0.42 || stamped.has(module);
        const small =
            options.leftovers === 'dots' || (options.leftovers === 'both' && random() < 0.5)
                ? null
                : tinyStamp(tiny, middle, random);
        if (small && !crowded) drawn.push(small);
        else dots.push(middle);
    }
    return {
        size,
        version,
        pen: page.pen,
        lines,
        stamps: drawn,
        dots,
        gaps: [...smudged].map((module): Point => [
            (module % size) + 0.5,
            Math.floor(module / size) + 0.5
        ]),
        squares: squaresOf(code),
        used,
        dropped: text.dropped
    };
}

/**
 * Leaves the messiest codewords wrong, as far as error correction may be used: their squares
 * need no mark or gap. Returns the largest share of any block's correction used.
 */
function spendCorrection(
    code: OpenCode,
    bare: Set<number>,
    smudged: Set<number>,
    slack: number
): number {
    const wrong = new Map<number, number[]>();
    for (const module of [...bare, ...smudged]) {
        const codeword = code.codeword[module] ?? -1;
        if (codeword < 0) continue;
        const modules = wrong.get(codeword);
        if (modules) modules.push(module);
        else wrong.set(codeword, [module]);
    }
    const cost = (modules: number[]) => modules.length + modules.filter(m => smudged.has(m)).length;
    const budget = Math.floor(code.repairable * slack);
    const spent = new Map<number, number>();
    for (const [codeword, modules] of [...wrong].toSorted((a, b) => cost(b[1]) - cost(a[1]))) {
        const block = code.codewordBlock[codeword] ?? 0;
        const soFar = spent.get(block) ?? 0;
        if (soFar >= budget) continue;
        spent.set(block, soFar + 1);
        for (const module of modules) {
            bare.delete(module);
            smudged.delete(module);
        }
    }
    return Math.max(0, ...spent.values()) / code.repairable;
}

/**
 * Tries out sizes, places for the words and masks, then finishes the neatest. It's a
 * generator so the page can respond, or give up, in between.
 */
export function* doodles(link: string, options: DoodleOptions): Generator<undefined, Doodle> {
    const smallest = smallestVersion(link, options.ecc);
    if (smallest === null) throw new Error('This link is too long to handwrite');
    const last = Math.min(MAX_DOODLE_VERSION, Math.max(6, smallest + 3));
    let versions = [Math.max(options.version, smallest)];
    if (options.version === 0) {
        // One size up at least, or there are no free squares to draw with.
        const first = Math.min(MAX_DOODLE_VERSION, Math.max(3, smallest + 1));
        versions = Array.from({ length: last - first + 1 }, (_, i) => first + i);
    }

    let tried: { version: number; area: Area; mask: number; from: Draft }[] = [];
    const attempt = (version: number, area: Area, mask: number) => {
        tried.push({ version, area, mask, from: draft(link, options, version, area, mask) });
    };
    for (;;) {
        for (const version of versions) {
            for (const area of AREAS) {
                attempt(version, area, options.seed % MASK_COUNT);
                yield;
            }
        }
        const largest = Math.max(...versions);
        const fits = tried.some(({ from }) => from.text.dropped.length === 0);
        if (fits || options.version > 0 || largest >= MAX_DOODLE_VERSION) break;
        versions = [Math.min(MAX_DOODLE_VERSION, largest + 2)];
    }
    const neatest = () => tried.toSorted((a, b) => a.from.cost - b.from.cost);
    for (const { version, area, mask } of neatest().slice(0, Math.max(...versions) > 8 ? 1 : 2)) {
        for (let other = 0; other < MASK_COUNT; other++) {
            if (other === mask) continue;
            attempt(version, area, other);
            yield;
        }
    }
    const [best] = neatest();
    tried = [];
    if (!best) throw new Error('Could not draw this');
    return yield* finish(best.from, options, best.version);
}

const round = (value: number) => String(Math.round(value * 100) / 100);

/** SVG in the same units as uqr's: 10 per module. */
export function doodleSvg(
    doodle: Doodle,
    look: { border: number; color: string; background: string }
): string {
    const total = (doodle.size + look.border * 2) * 10;
    const px = (value: number) => round((value + look.border) * 10);
    const rect = (x: number, y: number, side: number, corner: number, fill: string) =>
        `<rect x="${px(x)}" y="${px(y)}" width="${side * 10}" height="${side * 10}" rx="${corner}" fill="${fill}"/>`;
    const path = (outlines: Point[][], end = '') =>
        outlines
            .map(points => `M${points.map(([x, y]) => `${px(x)} ${px(y)}`).join('L')}${end}`)
            .join('');
    const circles = (middles: Point[], radius: number, fill: string) =>
        middles.map(
            ([x, y]) => `<circle cx="${px(x)}" cy="${px(y)}" r="${radius * 10}" fill="${fill}"/>`
        );
    const parts = [
        `<rect width="${total}" height="${total}" fill="${look.background}"/>`,
        ...doodle.squares.flatMap(({ x, y, size }) => [
            rect(x, y, size, 7, look.color),
            rect(x + 1, y + 1, size - 2, 5, look.background),
            rect(x + 2, y + 2, size - 4, size > 5 ? 5 : 3, look.color)
        ]),
        ...doodle.stamps.map(
            stamp =>
                `<path d="${path(stampOutlines(stamp), 'Z')}" fill="${look.color}" fill-rule="evenodd"/>`
        ),
        `<path d="${path(doodle.lines)}" fill="none" stroke="${look.color}" stroke-width="${round(doodle.pen * 10)}" stroke-linecap="round" stroke-linejoin="round"/>`,
        ...circles(doodle.gaps, GAP, look.background),
        ...circles(doodle.dots, DOT, look.color)
    ];
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}">${parts.join('')}</svg>`;
}
