import { DARK, getArt, LIGHT, type Stamp, stampOutlines } from './art.ts';
import { fitLetters } from './fit.ts';
import { CAP, charsOf, isEmoji, type SymbolName, symbolStrokes } from './glyphs.ts';
import {
    applyCase,
    type DoodleOptions,
    pageForWord,
    type Placement,
    placeWord,
    type Random,
    randomFrom,
    SMALLEST_SIZE,
    spread,
    wordsOf,
    writeFilling,
    writeText,
    type Writing
} from './layout.ts';
import { MASK_COUNT, MAX_DOODLE_VERSION, OpenCode, smallestVersion } from './matrix.ts';
import type { Page } from './page.ts';
import { squiggles, waves } from './squiggles.ts';
import {
    correctionFor,
    fitStamps,
    MOST_RISK,
    placeStamps,
    steady,
    symbolArt,
    tinyStamp,
    tinyStamps
} from './stamps.ts';
import type { Point } from './trace.ts';

export interface Doodle {
    size: number;
    version: number;
    pen: number;
    lines: Point[][];
    squiggles: Point[][];
    stamps: Stamp[];
    dots: Point[];
    gaps: Point[];
    squares: { x: number; y: number; size: number }[];
    /** What each square outside those reads as when scanned, by its middle. */
    modules: { middle: Point; dark: boolean }[];
    /** Largest share of any block's error correction the drawing uses, 0 to 1. */
    used: number;
    dropped: string[];
}

const REACH = 1.6;
/** Farther than this, a dark square gets its own mark instead of bending a letter. */
const PULL = 0.75;
/** How far any point of a letter may move, in modules, for it to stay readable. */
const MOST_BENT = 0.5;
const limit = (move: number) => Math.max(-MOST_BENT, Math.min(MOST_BENT, move));
/**
 * What to try with each mask when words fill the page, each with its own spacing: how many columns
 * to leave free on the right, where the link's squares are.
 */
const INSETS = [0, 0, 2, 3, 4, 5];
/** On the smallest code letters go where they suit it, so spacing them otherwise adds little. */
const SMALLEST_INSETS = [0, 0];
const DOT = 0.36;
/** Thinner than all but the thinnest words, so those stand out, but wide enough to read as dark. */
export const squiggleWidth = (pen: number) => Math.min(pen * 1.15, Math.max(0.58, pen * 0.75));
const GAP = 0.26;
const MARK = 0.3;
const MARK_COLOR = '#e5252a';
const SETTLINGS = 10;
const CLUTTER = 0.4;
/** Cost of a word left out: more than anything else could be worth. */
const DROPPED = 1000;
/** Cost of emoji that need all of the error correction: it wouldn't scan, which is worst of all. */
const UNREADABLE = 1_000_000;
const FINISHED = 3;
/** Cost of each row, when the words fill the page: they only stand out on a small one. */
const ROW = 3;
const BENT_TRIED = 16;
/** A letter bent by less than this share of its height still looks right. */
const BENT_FINE = 0.03;
const BENT_COST = 20_000;
const HOLE = 25;
const FILLED = 0.3;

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

    constructor(
        readonly size: number,
        private readonly reach = REACH
    ) {
        this.distance = new Float32Array(size * size).fill(Infinity);
        this.nearest = new Int32Array(size * size).fill(-1);
    }

    static of(strokes: Point[][], size: number): InkMap {
        const map = new InkMap(size);
        for (const stroke of strokes) for (const [x, y] of stroke) map.add(x, y);
        return map;
    }

    add(x: number, y: number, id = -1) {
        eachNear(x, y, this.size, this.reach, (module, distance) => {
            if (distance >= (this.distance[module] ?? 0)) return;
            this.distance[module] = distance;
            this.nearest[module] = id;
        });
    }

    clear() {
        this.distance.fill(Infinity);
        this.nearest.fill(-1);
    }
}

const boxOf = (stroke: Point[]) => {
    const [xs, ys] = [stroke.map(([x]) => x), stroke.map(([, y]) => y)];
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] as const;
};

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

function nudgeLetters(letters: Point[][][], code: OpenCode, page: Page): Point[][][] {
    const nearest = new Float64Array(page.size ** 2).fill(Infinity);
    return letters.map(letter => {
        const points = letter.flat();
        let best: Point = [0, 0];
        let least = Infinity;
        for (let dy = -0.45; dy < 0.5; dy += 0.15) {
            for (let dx = -0.45; dx < 0.5; dx += 0.15) {
                const near: number[] = [];
                for (const [x, y] of points) {
                    eachNear(x + dx, y + dy, page.size, 1, (module, distance) => {
                        const known = nearest[module] ?? 0;
                        if (known === Infinity) near.push(module);
                        if (distance < known) nearest[module] = distance;
                    });
                }
                let cost = Math.hypot(dx, dy) * 0.12;
                for (const module of near) {
                    const distance = nearest[module] ?? 0;
                    nearest[module] = Infinity;
                    if (page.blocked[module] && distance < page.pen / 2 + 0.4) cost += 1;
                    else if (code.value[module] === 0) {
                        cost += Math.max(0, page.outside - distance) ** 2;
                    } else {
                        cost += Math.min(PULL, Math.max(0, distance - page.inside)) ** 2;
                    }
                }
                if (cost < least) [best, least] = [[dx, dy], cost];
            }
        }
        const [dx, dy] = best;
        return letter.map(stroke => stroke.map(([x, y]): Point => [x + dx, y + dy]));
    });
}

function bend(strokes: Point[][], code: OpenCode, page: Page, given: Set<number>): Point[][] {
    const { size } = code;
    const points = strokes.flat();
    const n = points.length;
    const home = Float64Array.from({ length: n * 2 }, (_, i) => points[i >> 1]?.[i & 1] ?? 0);
    let move = new Float32Array(n * 2);
    let next = new Float32Array(n * 2);
    const at = (i: number, axis: 0 | 1) =>
        (home[i * 2 + axis] ?? 0) + limit(move[i * 2 + axis] ?? 0);
    const nudge = (i: number, dx: number, dy: number) => {
        move[i * 2] = (move[i * 2] ?? 0) + dx;
        move[i * 2 + 1] = (move[i * 2 + 1] ?? 0) + dy;
    };
    const strokeAt = Int32Array.from(strokes.flatMap((stroke, s) => stroke.map(() => s)));
    const pulls: number[] = [];
    const isLight = new Uint8Array(size * size);
    code.value.forEach((value, module) => {
        if (given.has(module)) return;
        if (value !== 1) isLight[module] = 1;
        else if (!page.blocked[module]) pulls.push(module);
    });
    // A little past PULL, as distances are rounded.
    const ink = new InkMap(size, PULL + 0.01);
    const { outside } = page;

    for (let round = 0; round < 45; round++) {
        // Neighbours share each push, which keeps a bend round instead of a spike.
        for (let i = 0; i < n; i++) {
            const before = strokeAt[i - 1] === strokeAt[i] ? i - 1 : i;
            const after = strokeAt[i + 1] === strokeAt[i] ? i + 1 : i;
            for (let axis = 0; axis < 2; axis++) {
                const sum =
                    (move[before * 2 + axis] ?? 0) +
                    (move[i * 2 + axis] ?? 0) +
                    (move[after * 2 + axis] ?? 0);
                next[i * 2 + axis] = (sum / 3) * 0.985;
            }
        }
        [move, next] = [next, move];

        ink.clear();
        for (let i = 0; i < n; i++) ink.add(at(i, 0), at(i, 1), i);
        for (const module of pulls) {
            const distance = ink.distance[module] ?? Infinity;
            const i = ink.nearest[module] ?? -1;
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
            eachNear(x, y, size, outside, (module, distance) => {
                if (!isLight[module]) return;
                const push = ((outside - distance) / Math.max(0.01, distance)) * 0.5;
                const [mx, my] = [(module % size) + 0.5, Math.floor(module / size) + 0.5];
                nudge(i, (x - mx) * push, (y - my) * push);
            });
        }
    }
    for (let i = 0; i < 2; i++) {
        const before = new Float32Array(move);
        for (let j = 1; j + 1 < n; j++) {
            if (strokeAt[j - 1] !== strokeAt[j + 1]) continue;
            for (const axis of [0, 1]) {
                const near = (k: number) => limit(before[(j + k) * 2 + axis] ?? 0);
                move[j * 2 + axis] = (near(-1) + 2 * near(0) + near(1)) / 4;
            }
        }
    }
    let index = 0;
    const bent = strokes.map(stroke =>
        stroke.map((): Point => {
            const i = index++;
            return [at(i, 0), at(i, 1)];
        })
    );
    return dodge(bent, code, page, given);
}

/** Closer to a light square than this, ink would need a hole there. */
const clearOf = (pen: number) => pen / 2 + 0.06;
/** The widest pen that fits between light squares two apart, with room to curve. */
const PASSING = 0.7;
const FOLLOWING = 5;

function dodge(strokes: Point[][], code: OpenCode, page: Page, given: Set<number>): Point[][] {
    const { size } = code;
    const target = clearOf(page.pen) + 0.04;
    return strokes.map(stroke => {
        let points = stroke;
        for (let round = 0; round < 25; round++) {
            const nearest = new Map<number, { i: number; distance: number }>();
            for (const [i, [x, y]] of points.entries()) {
                eachNear(x, y, size, target, (module, distance) => {
                    if (code.value[module] === 1 || page.blocked[module] || given.has(module))
                        return;
                    if (code.types[module] === 3) return;
                    if (distance < (nearest.get(module)?.distance ?? Infinity)) {
                        nearest.set(module, { i, distance });
                    }
                });
            }
            if (![...nearest.values()].some(({ distance }) => distance < clearOf(page.pen))) break;
            const push = points.map((): Point => [0, 0]);
            for (const [module, { i, distance }] of nearest) {
                const [mx, my] = [(module % size) + 0.5, Math.floor(module / size) + 0.5];
                const [x, y] = points[i] ?? [mx, my];
                let [nx, ny] = [x - mx, y - my];
                if (distance < 0.02) {
                    // Right through the middle: to either side of the stroke.
                    const [ax, ay] = points[i - 1] ?? [x, y];
                    const [bx, by] = points[i + 1] ?? [x, y];
                    [nx, ny] = [ay - by, bx - ax];
                }
                const length = Math.hypot(nx, ny) || 1;
                const by = target - distance;
                for (let k = -FOLLOWING; k <= FOLLOWING; k++) {
                    const to = push[i + k];
                    if (!to) continue;
                    const share = (1 + Math.cos((Math.PI * k) / (FOLLOWING + 1))) / 2;
                    to[0] += (nx / length) * by * share;
                    to[1] += (ny / length) * by * share;
                }
            }
            points = points.map(([x, y], i): Point => [
                x + (push[i]?.[0] ?? 0) * 0.7,
                y + (push[i]?.[1] ?? 0) * 0.7
            ]);
        }
        return points;
    });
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

interface Area {
    left: number;
    right: number;
    top: number;
}

// Words in one block leave the squares that can't be chosen at the sides, where symbols
// cover them. The corner squares are 8 wide with their margins.
const AREAS: Area[] = [
    { left: 8, right: 8, top: 0 },
    { left: 8, right: 8, top: 8 },
    { left: 8, right: 0, top: 0 },
    { left: 0, right: 0, top: 0 },
    { left: 0, right: 0, top: 8 },
    { left: 5, right: 5, top: 8 }
];

const MISFIT = 4;
const THIN = 0.6;

const WHOLE: Area = { left: 0, right: 0, top: 0 };

const reachOf = (pen: number, reliability: number) => ({
    pen,
    inside: Math.max(0.05, pen / 2 - 0.2),
    outside: pen / 2 + 0.12 + reliability * 0.002
});

function pageFor(code: OpenCode, options: DoodleOptions, area?: Area): Page {
    const { reliability } = options;
    const { size } = code;
    const isSmallest = size === SMALLEST_SIZE;
    // Slips between light squares, which words on so few can't avoid otherwise.
    const pen = options.pen * (isSmallest ? THIN : 1);
    return {
        size,
        ...reachOf(pen, reliability),
        // Timing dots (3) run through the drawing; format and version bits (1) sit by the
        // corner squares.
        blocked: code.types.map((type, module) => {
            const [x, y] = [module % size, Math.floor(module / size)];
            const outOfArea = area && (x < area.left || x >= size - area.right || y < area.top);
            return Number((type !== 0 && type !== 3 && !(isSmallest && type === 1)) || outOfArea);
        })
    };
}

function blockOf(text: Writing, size: number): Uint8Array {
    const points = text.strokes.flat();
    for (const { x, y, size: side } of text.stamps) {
        for (const dy of [-0.5, 0, 0.5]) {
            points.push([x - side / 2, y + dy * side], [x + side / 2, y + dy * side]);
        }
    }
    const block = new Uint8Array(size * size);
    for (let row = 0; row < size; row++) {
        const xs = points.filter(([, y]) => Math.abs(y - row - 0.5) < 1.8).map(([x]) => x);
        if (xs.length === 0) continue;
        const from = Math.max(0, Math.floor(Math.min(...xs) - 1));
        const to = Math.min(size, Math.ceil(Math.max(...xs) + 1));
        block.fill(1, row * size + from, row * size + to);
    }
    for (const row of text.waves) block.fill(0, row * size, (row + 1) * size);
    return block;
}

const EXTRA_ROOM = 45;

interface Draft {
    code: OpenCode;
    page: Page;
    text: Writing;
    ink: InkMap;
    block: Uint8Array;
    random: Random;
    cost: number;
    scans: boolean;
    /** Whether it breaks a word that a larger code has room for, though splitting is off. */
    breaks: boolean;
}

/** Letters on the smallest code are fitted to its squares, which differ by mask. */
const batchesOf = (version: number, masks: number[]) =>
    version === 1 ? masks.map(mask => [mask]) : [masks];

/** One draft for each of `masks`: see `batchesOf`. `opened` is a code for all masks. */
function drafts(
    opened: OpenCode,
    options: DoodleOptions,
    version: number,
    area: Area,
    masks: number[],
    variant: number
): Draft[] {
    const random = randomFrom(options.seed * 31 + version + variant * 7919);
    const code = opened.clone();
    const words = wordsOf(applyCase(options.text, options.letterCase, random));
    const text =
        (options.layout === 'fill' &&
            writeFilling(pageFor(code, options, area), words, options, random)) ||
        writeText(
            pageFor(code, options, area),
            words,
            // These only belong to the other layout.
            options.layout === 'fill' ? { ...options, textSize: 100, underline: false } : options,
            random
        );
    text.stamps = text.stamps.map(stamp => steady(stamp, options.reliability, random));
    const page = pageFor(code, options);
    const { size } = code;
    let misfit = 0;
    if (size === SMALLEST_SIZE) {
        const known = Int8Array.from(opened.value, (bits, module) =>
            opened.isFree(module) || opened.types[module] === 3
                ? -1
                : (bits >>> (masks[0] ?? 0)) & 1
        );
        const fitted = fitLetters(groupStrokes(text.strokes), known, page, text.cap);
        text.strokes = fitted.letters.flat();
        misfit = fitted.cost;
    }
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
            // Ahead of the letters, which can bend.
            wanted.push({ module, want: Number(ink > 0.5), weight: 3 + Math.abs(ink - 0.5) });
        }
    }
    wanted.sort((a, b) => b.weight - a.weight);
    const settled = opened.value.filter((_, module) => !opened.isFree(module));
    const scale =
        text.filled === undefined ? Math.min(0.16, text.cap / size) : text.filled * FILLED;
    const costs = masks.map(mask => {
        // Those that follow from the link and its error correction: the dark ones need a mark.
        const fixed = settled.reduce((sum, bits) => sum + ((bits >>> mask) & 1) * 2, 0);
        return (
            text.dropped.length * DROPPED -
            scale * 500 +
            0.4 * fixed +
            (options.layout === 'fill' ? size * ROW : 0) +
            misfit * MISFIT
        );
    });
    // Letters that fill the page run into the link's squares, and can only bend so far.
    const clash = text.filled === undefined ? 1 : 1.8;
    for (const { module, want, weight } of wanted) {
        const wants = want ? 2 ** MASK_COUNT - 1 : 0;
        if (page.blocked[module] || code.set(module, wants)) continue;
        const wrong = (code.value[module] ?? 0) ^ wants;
        for (const [i, mask] of masks.entries()) {
            if ((wrong >>> mask) & 1) {
                costs[i] = (costs[i] ?? 0) + weight * (want ? 0.8 : 1) * clash;
            }
        }
    }
    // Whatever can't be chosen among the words may need a mark there.
    const block = blockOf(text, size);
    const open = block.reduce(
        (sum, within, module) => sum + Number(within && code.isFree(module)),
        0
    );
    const clutter = Math.max(0, open - code.choices) * CLUTTER;
    // What was typed for the gaps needs free squares too, so a larger code may be neater.
    const extras = options.symbolAmount > 0 ? wordsOf(options.typedSymbols).length : 0;
    const spare = code.value.reduce((sum, _, module) => sum + Number(code.isFree(module)), 0);
    const cramped = Math.max(0, Math.min(extras, 4) * EXTRA_ROOM - spare) * 0.5;
    const breaks =
        !(options.layout === 'fill' && options.splitWords) &&
        text.filled === undefined &&
        words.some(
            word =>
                pageForWord(word, page.pen) > size &&
                versionForWord(word, options) <= MAX_WORD_VERSION
        );
    return masks.map((mask, i) => {
        const masked = code.withMask(mask);
        const correction = correctionFor(text.stamps, masked, options.reliability);
        const scans = correction <= MOST_RISK;
        let cost = (costs[i] ?? 0) + clutter + cramped;
        if (!scans) cost += correction * UNREADABLE;
        if (breaks) cost += DROPPED;
        return {
            code: masked,
            page,
            // Finishing a draft adds to its text.
            text: { ...text, strokes: [...text.strokes] },
            ink,
            block,
            random: random.fork(),
            cost,
            scans,
            breaks
        };
    });
}

interface Drawing {
    strokes: Point[][];
    stamps: Stamp[];
}

const SYMBOL_SIZES = [6.5, 5.5, 4.8];

function placeSymbol(name: SymbolName, { x, y, scale, angle }: Placement): Drawing {
    const [cos, sin] = [Math.cos(angle) * scale, Math.sin(angle) * scale];
    const middle = CAP / 2;
    const move = ([px, py]: Point): Point => {
        const [dx, dy] = [px - middle, py - middle];
        return [x + middle * scale + dx * cos - dy * sin, y + middle * scale + dx * sin + dy * cos];
    };
    return {
        strokes: symbolStrokes(name).map(stroke => stroke.map(point => move(point))),
        stamps: []
    };
}

/** Returns how many squares it took, 0 when it fits nowhere. */
function addDrawing(
    from: Draft,
    taken: Uint8Array,
    given: Set<number>,
    {
        cap,
        room,
        misfit,
        reliability,
        make
    }: {
        cap: number;
        room: number;
        misfit: number;
        reliability: number;
        make: (at: Placement) => Drawing;
    }
): number {
    const { page, random, code } = from;
    const { size } = page;
    const reserve = from.block.reduce(
        (sum, within, module) => sum + Number(within && !taken[module] && code.isFree(module)),
        0
    );
    let best: { drawing: Drawing; cells: { module: number; dark: boolean }[] } | null = null;
    let least = Infinity;
    const inked = new InkMap(size);
    const near = page.outside + 0.3;
    for (let attempt = 0; attempt < 200; attempt++) {
        const drawing = make({
            x: random() * size,
            y: 0.5 + random() * (size - cap),
            scale: (cap * (0.95 + random() * 0.15)) / CAP,
            angle: spread(random) * 0.15
        });
        const points = [
            ...drawing.strokes.flat(),
            ...drawing.stamps.flatMap(stamp => stampOutlines(stamp).flat())
        ];
        if (points.some(([x, y]) => x < 0.4 || y < 0.4 || x > size - 0.4 || y > size - 0.4)) {
            continue;
        }
        // Most land on something, which the squares they pass through usually show. The margin is
        // for `InkMap`, which rounds distances to 32 bits.
        const isHit = drawing.strokes.some(stroke =>
            stroke.some(([x, y]) => {
                const [mx, my] = [Math.floor(x), Math.floor(y)];
                const module = my * size + mx;
                if (!taken[module] && !page.blocked[module]) return false;
                return (mx + 0.5 - x) ** 2 + (my + 0.5 - y) ** 2 < (near - 0.01) ** 2;
            })
        );
        if (isHit) continue;
        const [left, top, right, bottom] = boxOf(points);
        const stamped = new Map(
            placeStamps(drawing.stamps, size, reliability).map(({ module, ink }) => [module, ink])
        );
        const cells: { module: number; dark: boolean }[] = [];
        let cost = 0;
        inked.clear();
        for (const stroke of drawing.strokes) for (const [x, y] of stroke) inked.add(x, y);
        // No ink reaches farther than this from the points.
        const [first, last] = [Math.max(0, Math.floor(left - 2)), Math.min(size, right + 2)];
        for (let my = Math.max(0, Math.floor(top - 2)); my < Math.min(size, bottom + 2); my++) {
            for (let mx = first; mx < last; mx++) {
                const module = my * size + mx;
                const distance = inked.distance[module] ?? Infinity;
                const [x, y] = [mx + 0.5, my + 0.5];
                // Everything within its box is kept clear, so no dots end up in a heart.
                const within = x > left && x < right && y > top && y < bottom;
                const ink = stamped.get(module);
                if (distance > near && !within && ink === undefined) continue;
                const dark = distance < 0.45 || (ink ?? 0) > 0.5;
                cells.push({ module, dark });
                if (taken[module] || page.blocked[module]) cost = Infinity;
                else if (given.has(module)) cost += 0.05;
                else if (code.isFree(module)) cost += 0.05;
                else if ((code.value[module] === 1) !== dark) cost++;
                // One that would need a mark of its own otherwise.
                else if (dark) cost -= 0.3;
            }
        }
        if (cost === Infinity) continue;
        const chosen = cells.filter(({ module }) => code.isFree(module)).length;
        if (chosen > code.choices - reserve) continue;
        if (cells.length > 0 && cells.length <= room && cost / cells.length < least) {
            [best, least] = [{ drawing, cells }, cost / cells.length];
        }
    }
    if (!best || least > misfit) return 0;
    const trial = code.clone();
    for (const { module, dark } of best.cells.toSorted((a, b) => Number(b.dark) - Number(a.dark))) {
        trial.set(module, Number(dark));
    }
    const stamps = [...from.text.stamps, ...best.drawing.stamps];
    if (best.drawing.stamps.length > 0 && correctionFor(stamps, trial, reliability) > MOST_RISK) {
        return 0;
    }
    from.code = trial;
    for (const { module } of best.cells) taken[module] = 1;
    from.text.strokes.push(...best.drawing.strokes);
    from.text.stamps = stamps;
    return best.cells.length;
}

function* addSymbols(
    from: Draft,
    names: SymbolName[],
    taken: Uint8Array,
    given: Set<number>,
    { area, reliability }: { area: number; reliability: number }
): Generator<undefined, void> {
    const order = names
        .map(name => ({ name, order: from.random() }))
        .toSorted((a, b) => a.order - b.order);
    let room = area;
    for (const cap of SYMBOL_SIZES) {
        let misses = 0;
        for (let i = 0; order.length > 0 && misses < 3; i++) {
            if (room <= 0) return;
            yield;
            const next = order.shift();
            if (!next) break;
            const took = addDrawing(from, taken, given, {
                cap,
                room,
                misfit: 0.09,
                reliability,
                make: at => placeSymbol(next.name, at)
            });
            room -= took;
            if (took === 0) {
                misses++;
                order.unshift(next);
                order.push(...order.splice(0, 1));
            } else order.push(next);
        }
    }
}

/**
 * Decides the squares that are still free: light ones, other than under a letter. That settles
 * the rest of the code too, so this looks for what leaves the least to draw.
 */
function* lighten(
    start: OpenCode,
    at: (module: number) => { within: boolean; isWave: boolean; dark: boolean },
    random: Random
): Generator<undefined, OpenCode> {
    const modules = [...start.value.keys()];
    const free = modules.filter(module => start.isFree(module));
    const cost = Float32Array.from(modules, module => {
        const { within, isWave, dark } = at(module);
        if (dark) return -4;
        return within ? 3 : isWave ? 0.3 : 1;
    });
    let best = start;
    let least = Infinity;
    for (let i = 0; i < SETTLINGS; i++) {
        yield;
        const code = start.clone();
        const order = free
            .map(module => ({
                module,
                order: random() * (0.5 + i * 0.3) - Math.abs(cost[module] ?? 0)
            }))
            .toSorted((a, b) => a.order - b.order);
        const total = code.settle(
            cost,
            order.map(({ module }) => module)
        );
        if (total < least) [best, least] = [code, total];
    }
    return best;
}

/**
 * Codewords to leave wrong if need be, as many as error correction may be used for. Those of
 * the link can't be chosen, so half their squares would need a mark, all along one side.
 */
function giveUp(
    code: OpenCode,
    needsWork: (module: number, isDark: boolean) => boolean,
    slack: number
): Set<number> {
    const budget = Math.floor(code.repairable * slack);
    const dark = new Map<number, number[]>();
    code.codeword.forEach((codeword, module) => {
        if (codeword < 0 || code.isFree(module)) return;
        const modules = dark.get(codeword) ?? [];
        dark.set(codeword, modules);
        if (needsWork(module, code.value[module] === 1)) modules.push(module);
    });
    const spent = new Map<number, number>();
    const chosen = new Set<number>();
    for (const [codeword, modules] of [...dark].toSorted((a, b) => b[1].length - a[1].length)) {
        const block = code.codewordBlock[codeword] ?? 0;
        const soFar = spent.get(block) ?? 0;
        if (soFar >= budget || modules.length < 3) continue;
        spent.set(block, soFar + 1);
        chosen.add(codeword);
    }
    return new Set(
        [...code.codeword.keys()].filter(module => chosen.has(code.codeword[module] ?? -1))
    );
}

function slackOf(text: Writing, options: DoodleOptions): number {
    // Emoji need all of it for their own mistakes.
    const hasEmoji =
        text.stamps.length > 0 ||
        charsOf(options.typedSymbols).some(char => isEmoji(char) && getArt(char));
    return hasEmoji ? 0 : Math.min(0.3, 1.2 * (1 - options.reliability / 100));
}

function givenIn({ code, page, text, ink }: Draft, options: DoodleOptions): Set<number> {
    const isStamped = new Set(
        placeStamps(text.stamps, page.size, options.reliability).map(({ module }) => module)
    );
    return giveUp(
        code,
        (module, isDark) => {
            const distance = ink.distance[module] ?? Infinity;
            // A letter that has to bend is worse than a mark of its own.
            return isDark
                ? distance > page.inside && !isStamped.has(module)
                : distance < page.outside;
        },
        slackOf(text, options)
    );
}

export function bentLetters(letters: Point[][][], bent: Point[][], height: number): number[] {
    let index = 0;
    return letters.map(letter => {
        const moves = letter.flatMap(stroke => {
            const after = bent[index++] ?? [];
            return stroke.map(([x, y], i): Point => [
                (after[i]?.[0] ?? x) - x,
                (after[i]?.[1] ?? y) - y
            ]);
        });
        // Moving as a whole does no harm.
        const mean = (axis: 0 | 1) =>
            moves.reduce((sum, move) => sum + move[axis], 0) / Math.max(1, moves.length);
        const [mx, my] = [mean(0), mean(1)];
        const square = moves.reduce((sum, [x, y]) => sum + (x - mx) ** 2 + (y - my) ** 2, 0);
        return Math.sqrt(square / Math.max(1, moves.length)) / height;
    });
}

const holesIn = (ink: InkMap, code: OpenCode, page: Page, ignored: Set<number>) =>
    code.value.reduce(
        (sum, dark, module) =>
            sum +
            Number(
                !dark &&
                    !page.blocked[module] &&
                    !ignored.has(module) &&
                    code.types[module] !== 3 &&
                    (ink.distance[module] ?? Infinity) < clearOf(page.pen)
            ),
        0
    );

function bentCost(from: Draft, options: DoodleOptions): number {
    const { code, page, text } = from;
    const letters = nudgeLetters(groupStrokes(text.strokes), code, page);
    // Those still free will suit the letters.
    const ignored = givenIn(from, options);
    code.value.forEach((_, module) => {
        if (code.isFree(module)) ignored.add(module);
    });
    const bent = bend(letters.flat(), code, page, ignored);
    const ink = InkMap.of(bent, page.size);
    const holes = holesIn(ink, code, page, ignored);
    return bentLetters(letters, bent, text.cap).reduce(
        (sum, share) => sum + Math.max(0, share - BENT_FINE) ** 2 * BENT_COST,
        holes * HOLE
    );
}

function* finish(
    from: Draft,
    options: DoodleOptions,
    version: number
): Generator<undefined, Doodle> {
    const { text, ink, random } = from;
    let { page } = from;
    const { size } = page;
    const { types } = from.code;
    const near = page.pen / 2 + 0.42;
    const taken = Uint8Array.from(types, (type, module) =>
        Number(type === 2 || type === 4 || (ink.distance[module] ?? 9) < near)
    );
    for (const { module } of placeStamps(text.stamps, size, options.reliability)) taken[module] = 1;
    const open = taken.filter(value => value === 0).length;

    const typed = wordsOf(options.typedSymbols);
    const chars = typed.flatMap(word => charsOf(word)).filter(char => isEmoji(char));
    const arts = [...new Set(chars)].flatMap(char => getArt(char) ?? []);
    const symbols = options.symbols.flatMap(name => symbolArt(name) ?? []);
    const amount = options.symbolAmount / 100;
    const slack = slackOf(text, options);
    const given = givenIn(from, options);
    const dropped = [...text.dropped];
    const small = typed.filter(word => !charsOf(word).every(char => isEmoji(char)));
    for (const word of small) {
        yield;
        const took = addDrawing(from, taken, given, {
            cap: 4,
            room: Infinity,
            misfit: 0.3,
            reliability: options.reliability,
            make: at => {
                const drawing = placeWord(word, page.pen, at);
                const stamps = drawing.stamps.map(stamp =>
                    steady(stamp, options.reliability, random)
                );
                return { ...drawing, stamps };
            }
        });
        if (took === 0) dropped.push(word);
    }
    const area = open * amount * (arts.length > 0 && symbols.length > 0 ? 0.5 : 1);
    const stamps = yield* fitStamps(from.code, { emoji: arts, symbols }, taken, {
        given,
        area,
        written: text.stamps,
        reliability: options.reliability,
        replaceDots: options.leftovers !== 'dots',
        // Squiggles do better at what smaller ones would cover.
        smallest: options.leftovers === 'squiggles' ? 2.9 : 0,
        random
    });
    from.code = stamps.code;
    yield* addSymbols(from, options.symbols, taken, given, {
        area,
        reliability: options.reliability
    });
    const code = yield* lighten(
        from.code,
        module => {
            const distance = ink.distance[module] ?? Infinity;
            const dark = distance < (page.inside + page.outside) / 2;
            const isWave = text.waves.includes(Math.floor(module / size));
            return { within: from.block[module] === 1, isWave, dark };
        },
        random
    );
    const filled = yield* stamps.fill(code);

    const letters = nudgeLetters(groupStrokes(text.strokes), code, page).flat();
    let lines = bend(letters, code, page, given);
    // A thick pen can't pass between two light squares at all.
    while (page.pen > PASSING && holesIn(InkMap.of(lines, size), code, page, given) > 0) {
        page = { ...page, ...reachOf(Math.max(PASSING, page.pen - 0.05), options.reliability) };
        lines = bend(letters, code, page, given);
    }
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
        if (stamped.has(module) && distance > page.pen / 2 + 0.06) {
            // Dots and gaps would spoil an emoji, so what it gets wrong is left to error correction.
            continue;
        }
        // Scanners get by without the timing squares, and a row of them gives a QR code away.
        if (types[module] === 3) continue;
        if (code.value[module] === 1) {
            if (distance > page.pen / 2 - 0.08 && ink <= DARK) bare.add(module);
        } else if (distance < clearOf(page.pen) || ink >= LIGHT) smudged.add(module);
    }
    const used = spendCorrection(code, { bare, smudged, given }, slack);
    const tiny = tinyStamps([...arts, ...symbols], options.reliability);
    const dots: Point[] = [];
    // Beside other ink there's only room for a dot.
    const isCrowded = (module: number) =>
        (written.distance[module] ?? 9) < page.pen / 2 + 0.42 || stamped.has(module);
    const loose =
        options.leftovers === 'squiggles' ? [...bare].filter(module => !isCrowded(module)) : [];
    const waved = waves(
        loose,
        text.waves,
        size,
        module => isCrowded(module) || types[module] === 2 || types[module] === 4
    );
    const joined = squiggles(
        loose.filter(module => !waved.covered.has(module)),
        size,
        random
    );
    const alone = new Set(joined.single);
    for (const module of bare) {
        const middle: Point = [(module % size) + 0.5, Math.floor(module / size) + 0.5];
        const crowded = isCrowded(module);
        if (options.leftovers === 'squiggles' && !crowded && !alone.has(module)) continue;
        const small =
            options.leftovers === 'dots' || (options.leftovers === 'both' && random() < 0.5)
                ? null
                : tinyStamp(tiny, middle, random);
        if (small && !crowded) drawn.push(small);
        else dots.push(middle);
    }
    if (amount > 0 && arts.length > 0 && !drawn.some(({ art }) => arts.includes(art))) {
        dropped.push(...arts.map(({ char }) => char));
    }
    return {
        size,
        version,
        pen: page.pen,
        lines,
        squiggles: [...waved.strokes, ...joined.strokes],
        stamps: drawn,
        dots,
        gaps: [...smudged].map((module): Point => [
            (module % size) + 0.5,
            Math.floor(module / size) + 0.5
        ]),
        squares: squaresOf(code),
        modules: [...code.value].flatMap((value, module) =>
            types[module] === 2 || types[module] === 4
                ? []
                : {
                      middle: [(module % size) + 0.5, Math.floor(module / size) + 0.5],
                      dark: value === 1
                  }
        ),
        used,
        dropped
    };
}

/**
 * Leaves the messiest codewords wrong, as far as error correction may be used: their squares
 * need no mark or gap. Returns the largest share of any block's correction used.
 */
function spendCorrection(
    code: OpenCode,
    { bare, smudged, given }: Record<'bare' | 'smudged' | 'given', Set<number>>,
    slack: number
): number {
    const wrong = new Map<number, number[]>();
    const givenWords = new Set([...given].map(module => code.codeword[module] ?? -1));
    for (const module of [...bare, ...smudged]) {
        const codeword = code.codeword[module] ?? -1;
        if (codeword < 0) continue;
        const modules = wrong.get(codeword);
        if (modules) modules.push(module);
        else wrong.set(codeword, [module]);
    }
    // Those given up already come first: stamps may have changed squares that aren't listed.
    for (const module of given) {
        const codeword = code.codeword[module] ?? -1;
        if (!wrong.has(codeword)) wrong.set(codeword, []);
    }
    const cost = (modules: number[], codeword: number) =>
        givenWords.has(codeword)
            ? Infinity
            : modules.length + modules.filter(m => smudged.has(m)).length;
    const budget = Math.floor(code.repairable * slack);
    const spent = new Map<number, number>();
    for (const { codeword, modules } of [...wrong]
        .map(([codeword, modules]) => ({ codeword, modules, cost: cost(modules, codeword) }))
        .toSorted((a, b) => (a.cost === b.cost ? 0 : b.cost - a.cost))) {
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

/** Breaking a word looks better than a code larger than this for its sake. */
const MAX_WORD_VERSION = 12;

const versionForWord = (word: string, { layout, pen }: Pick<DoodleOptions, 'layout' | 'pen'>) =>
    Math.ceil((pageForWord(word, pen, layout) - 17) / 4);

/** The smallest version that every word fits in whole, leaving out those too long for any. */
function versionForWords({ text, layout, letterCase, pen }: DoodleOptions): number {
    // Mixed letters may all turn out as capitals.
    const written = letterCase === 'mixed' ? 'upper' : letterCase;
    const versions = wordsOf(applyCase(text, written, Math.random)).map(word =>
        versionForWord(word, { layout, pen })
    );
    return Math.max(1, ...versions.filter(version => version <= MAX_WORD_VERSION));
}

/** A generator, so the page can respond or give up in between. */
export function* doodles(link: string, options: DoodleOptions): Generator<undefined, Doodle> {
    const hasEmoji =
        isEmoji(options.text) || (options.symbolAmount > 0 && isEmoji(options.typedSymbols));
    const smallest = smallestVersion(link, options.ecc);
    if (smallest === null) throw new Error('This link is too long to handwrite');
    let versions = [Math.max(options.version, smallest)];
    if (options.version === 0) {
        // One size up at least, or there are no free squares to draw with.
        const least = Math.max(
            options.layout === 'fill' ? 2 : 3,
            smallest + 1,
            options.layout === 'fill' && options.splitWords ? 1 : versionForWords(options),
            hasEmoji ? 4 : 1
        );
        const first = Math.min(MAX_DOODLE_VERSION, least);
        const last = Math.min(MAX_DOODLE_VERSION, Math.max(6, smallest + 3, first + 1));
        versions = Array.from({ length: last - first + 1 }, (_, i) => first + i);
    }

    // Text kept together grows with the code, and so would what its emoji get wrong.
    let shrink = 1;
    let tried: { version: number; opened: OpenCode; area: Area; from: Draft }[] = [];
    const codes = new Map<number, OpenCode>();
    const attempt = (
        version: number,
        opened: OpenCode,
        area: Area,
        masks: number[],
        variant = 0
    ) => {
        const sized = { ...options, textSize: options.textSize * shrink };
        for (const from of drafts(opened, sized, version, area, masks, variant)) {
            // Words that only fit without the inset would be broken for it.
            if (variant > 0 && from.text.filled === undefined) continue;
            tried.push({ version, opened, area, from });
        }
    };
    const neatest = () => tried.toSorted((a, b) => a.from.cost - b.from.cost);
    // A chosen size only gives way for whole words, or if no mask suits the emoji.
    const allMasks = Array.from({ length: MASK_COUNT }, (_, i) => i);
    const masks = allMasks
        .slice(0, options.version > 0 && hasEmoji ? MASK_COUNT : 1)
        .map(i => (options.seed + i) % MASK_COUNT);
    let isPossible = false;
    for (;;) {
        for (const version of versions) {
            let opened = codes.get(version);
            if (!opened) {
                opened = new OpenCode(link, version, options.ecc);
                codes.set(version, opened);
                yield;
            }
            for (const area of options.layout === 'fill' ? [WHOLE] : AREAS) {
                for (const batch of batchesOf(version, masks)) {
                    attempt(version, opened, area, batch);
                    yield;
                }
            }
        }
        const largest = Math.max(...versions);
        const whole = tried.filter(({ from }) => from.text.dropped.length === 0 && !from.breaks);
        // Too many words for a chosen size are left out instead.
        isPossible ||= whole.length > 0;
        const isFull = !isPossible && options.version > 0 && !tried.at(-1)?.from.breaks;
        const fits = (isFull ? tried : whole).some(({ from }) => from.scans);
        const canShrink = options.layout === 'block' && isPossible && shrink > 0.5;
        if (fits || (largest >= MAX_DOODLE_VERSION && !canShrink)) break;
        // Each holds a whole code, and these are only in case nothing better turns up.
        tried = neatest().slice(0, 2);
        if (canShrink) shrink *= 0.75;
        else versions = [Math.min(MAX_DOODLE_VERSION, largest + (options.version > 0 ? 1 : 2))];
    }
    const places = neatest().filter(
        ({ version, area }, i, all) =>
            all.findIndex(other => other.version === version && other.area === area) === i
    );
    for (const { version, opened, area, from } of places.slice(
        0,
        Math.max(...versions) > 8 ? 1 : 2
    )) {
        const insets = version === 1 ? SMALLEST_INSETS : INSETS;
        for (
            let variant = 0;
            variant < (from.text.filled === undefined ? 1 : insets.length);
            variant++
        ) {
            if (variant === 0 && masks.length > 1) continue;
            const others = variant > 0 ? allMasks : allMasks.filter(i => !masks.includes(i));
            const inset = { ...area, right: area.right + (insets[variant] ?? 0) };
            for (const batch of batchesOf(version, others)) {
                attempt(version, opened, inset, batch, variant);
                yield;
            }
        }
    }
    const neat = neatest();
    const measured: { attempted: (typeof tried)[number]; cost: number }[] = [];
    const isFilled = neat[0]?.from.text.filled !== undefined;
    for (const attempted of neat.slice(0, isFilled ? BENT_TRIED : 1)) {
        // Bending only adds to the cost, so neither this one nor any after it can be finished.
        const last = measured.map(({ cost }) => cost).toSorted((a, b) => a - b)[FINISHED - 1];
        if (last !== undefined && attempted.from.cost >= last) break;
        const cost = attempted.from.cost + bentCost(attempted.from, options);
        measured.push({ attempted, cost });
        yield;
    }
    tried = [];
    let best: Doodle | null = null;
    for (const { attempted } of measured.toSorted((a, b) => a.cost - b.cost).slice(0, FINISHED)) {
        const { from, version } = attempted;
        // Another would do away with a hole at the cost of a word, or of scanning.
        if (best && (!from.scans || from.text.dropped.length > best.dropped.length)) continue;
        const doodle = yield* finish(from, options, version);
        if (
            !best ||
            (doodle.gaps.length < best.gaps.length && doodle.dropped.length <= best.dropped.length)
        ) {
            best = doodle;
        }
        if (best.gaps.length === 0) break;
    }
    if (!best) throw new Error('Could not draw this');
    return best;
}

const round = (value: number) => String(Math.round(value * 100) / 100);

/** SVG in the same units as uqr's: 10 per module. `marks` fades the ink and shows what scanners read. */
export function doodleSvg(
    doodle: Doodle,
    look: { border: number; color: string; background: string; marks?: boolean }
): string {
    const total = (doodle.size + look.border * 2) * 10;
    const px = (value: number) => round((value + look.border) * 10);
    const rect = (x: number, y: number, side: number, corner: number, fill: string) =>
        `<rect x="${px(x)}" y="${px(y)}" width="${side * 10}" height="${side * 10}" rx="${corner}" fill="${fill}"/>`;
    const path = (outlines: Point[][], end = '') =>
        outlines
            .map(points => `M${points.map(([x, y]) => `${px(x)} ${px(y)}`).join('L')}${end}`)
            .join('');
    const pen = (strokes: Point[][], width: number) =>
        `<path d="${path(strokes)}" fill="none" stroke="${look.color}" stroke-width="${round(width * 10)}" stroke-linecap="round" stroke-linejoin="round"/>`;
    const circles = (middles: Point[], radius: number, fill: string) =>
        middles.map(
            ([x, y]) => `<circle cx="${px(x)}" cy="${px(y)}" r="${radius * 10}" fill="${fill}"/>`
        );
    const marks = (dark: boolean) => {
        const corners = doodle.modules
            .filter(module => module.dark === dark)
            .map(
                ({ middle: [x, y] }) =>
                    `M${px(x - MARK / 2)} ${px(y - MARK / 2)}h${MARK * 10}v${MARK * 10}h-${MARK * 10}z`
            );
        return `<path d="${corners.join('')}" fill="${dark ? look.color : look.background}" stroke="${MARK_COLOR}" stroke-width="0.6"/>`;
    };
    const parts = [
        `<rect width="${total}" height="${total}" fill="${look.background}"/>`,
        ...doodle.squares.flatMap(({ x, y, size }) => [
            rect(x, y, size, 7, look.color),
            rect(x + 1, y + 1, size - 2, 5, look.background),
            rect(x + 2, y + 2, size - 4, size > 5 ? 5 : 3, look.color)
        ]),
        `<g opacity="${look.marks ? 0.35 : 1}">`,
        ...doodle.stamps.map(
            stamp =>
                `<path d="${path(stampOutlines(stamp), 'Z')}" fill="${look.color}" fill-rule="evenodd"/>`
        ),
        pen(doodle.squiggles, squiggleWidth(doodle.pen)),
        pen(doodle.lines, doodle.pen),
        ...circles(doodle.gaps, GAP, look.background),
        ...circles(doodle.dots, DOT, look.color),
        '</g>',
        ...(look.marks ? [marks(false), marks(true)] : [])
    ];
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}">${parts.join('')}</svg>`;
}
