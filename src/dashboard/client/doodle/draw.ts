import { CAP, type Point, smooth, type Stroke, symbolStrokes, wordGlyph } from './glyphs.ts';
import {
    applyCase,
    COMFORTABLE_CAP,
    type DoodleOptions,
    fitCap,
    letterGap,
    type Mark,
    type Page,
    pick,
    place,
    type Random,
    randomFrom,
    spread,
    wordsOf,
    writeText
} from './layout.ts';
import { MAX_DOODLE_VERSION, OpenCode, smallestVersion } from './matrix.ts';

interface Line {
    points: Stroke;
    width: number;
}

export interface Doodle {
    size: number;
    version: number;
    lines: Line[];
    /** Where ink has to be rubbed out for a square to read as light. */
    gaps: Point[];
    /** Top left corners of the finder and alignment squares, with their sizes. */
    squares: { x: number; y: number; size: number }[];
    /** Largest share of any block's error correction the drawing uses, 0 to 1. */
    used: number;
    /** Words there was no room for. */
    dropped: string[];
    /** Lower is neater. */
    score: number;
}

// How far a module's middle is from the nearest pen line, in modules: up to INKED it should
// be dark, from CLEAR it should be light, and in between the line can bend either way.
const INKED = 0.16;
const CLEAR = 0.5;
/** How close to the middle of a dark module a bent line should pass. */
const INSIDE = 0.05;

const REACH = 1.6;
/** Farther than this, a dark square gets its own mark instead of bending a letter. */
const PULL = 0.6;
const MASK_COUNT = 8;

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

/** Distance from each module's middle to the nearest pen point, Infinity past REACH. */
class InkMap {
    readonly distance: Float32Array;
    readonly nearest: Int32Array;

    constructor(readonly size: number) {
        this.distance = new Float32Array(size * size).fill(Infinity);
        this.nearest = new Int32Array(size * size).fill(-1);
    }

    add(x: number, y: number, id = -1) {
        eachNear(x, y, this.size, REACH, (module, distance) => {
            if (distance >= (this.distance[module] ?? 0)) return;
            this.distance[module] = distance;
            this.nearest[module] = id;
        });
    }

    addStrokes(strokes: Stroke[]) {
        for (const stroke of strokes) for (const [x, y] of stroke) this.add(x, y);
    }
}

const boxOf = (stroke: Stroke) => {
    const [xs, ys] = [stroke.map(([x]) => x), stroke.map(([, y]) => y)];
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] as const;
};

/** Groups consecutive strokes whose boxes overlap: the parts of one letter. */
function groupStrokes(strokes: Stroke[]): Stroke[][] {
    const groups: Stroke[][] = [];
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

interface Candidate {
    strokes: Stroke[];
    map: { module: number; distance: number }[];
    score: number;
}

function distances(
    strokes: Stroke[],
    size: number,
    reach = REACH
): { module: number; distance: number }[] {
    const nearest = new Map<number, number>();
    for (const stroke of strokes) {
        for (const [x, y] of stroke) {
            eachNear(x, y, size, reach, (module, distance) => {
                if (distance < (nearest.get(module) ?? Infinity)) nearest.set(module, distance);
            });
        }
    }
    return [...nearest].map(([module, distance]) => ({ module, distance }));
}

/** Moves each letter or symbol a little, to where it needs the least bending. */
function nudgeLetters(letters: Stroke[][], code: OpenCode, page: Page): Stroke[][] {
    return letters.map(letter => {
        let best = letter;
        let least = Infinity;
        for (let dy = -0.45; dy < 0.5; dy += 0.15) {
            for (let dx = -0.45; dx < 0.5; dx += 0.15) {
                const moved = letter.map(stroke => stroke.map(([x, y]): Point => [x + dx, y + dy]));
                let cost = Math.hypot(dx, dy) * 0.12;
                for (const { module, distance } of distances(moved, page.size, 0.9)) {
                    if (page.blocked[module] && distance < 0.6) cost += 1;
                    else if (code.value[module] === 0)
                        cost += Math.max(0, page.outside - distance) ** 2;
                    else cost += Math.min(PULL, Math.max(0, distance - INSIDE)) ** 2;
                }
                if (cost < least) [best, least] = [moved, cost];
            }
        }
        return best;
    });
}

/** Uses up free bits so the squares under some ink are dark and those just beside it light. */
function claim(code: OpenCode, map: { module: number; distance: number }[]) {
    const byDistance = map.toSorted((a, b) => a.distance - b.distance);
    for (const { module, distance } of byDistance) {
        if (distance <= INKED) code.set(module, 1);
        else if (distance >= CLEAR && distance <= 1.2) code.set(module, 0);
    }
}

/** Finds the spot, among random ones, where a word or symbol agrees best with fixed squares. */
function fitExtra(
    code: OpenCode,
    page: Page,
    taken: Float32Array,
    make: () => { strokes: Stroke[]; width: number; cap: number } | null,
    random: Random
): Candidate | null {
    let best: Candidate | null = null;
    for (let attempt = 0; attempt < 70; attempt++) {
        const glyph = make();
        if (!glyph) return best;
        const scale = glyph.cap / CAP;
        const [w, h] = [glyph.width * scale, glyph.cap];
        if (w > page.size - 1) continue;
        const x = 0.3 + random() * (page.size - 0.6 - w);
        const y = 0.3 + random() * (page.size - 0.6 - h);
        // A cheap look at the middle before measuring all of it.
        const middle = Math.floor(y + h / 2) * page.size + Math.floor(x + w / 2);
        if (page.blocked[middle] || (taken[middle] ?? 0) < 1.2) continue;
        const strokes = place(glyph.strokes, {
            x,
            y,
            scale,
            angle: spread(random) * 0.12,
            width: glyph.width
        });
        if (
            strokes.some(s =>
                s.some(
                    ([px, py]) =>
                        px < 0.2 || py < 0.2 || px > page.size - 0.2 || py > page.size - 0.2
                )
            )
        )
            continue;
        const map = distances(strokes, page.size);
        if (
            map.some(
                ({ module, distance }) =>
                    (distance < 0.75 && page.blocked[module]) ||
                    (distance < 0.9 && (taken[module] ?? 0) < 0.9)
            )
        ) {
            continue;
        }
        let score = Math.sqrt(map.length) * 0.4;
        for (const { module, distance } of map) {
            if (distance > 1.2 || page.blocked[module] || code.isFree(module)) continue;
            const dark = code.value[module] === 1;
            if (distance <= INKED) score += dark ? 1 : -1.5;
            else if (distance < CLEAR) score += dark ? 0.4 : 0;
            else if (distance >= CLEAR && dark) score -= 0.5;
        }
        // Snug against other ink beats floating in the middle of a gap.
        score +=
            map.filter(({ module, distance }) => distance > 1 && (taken[module] ?? 9) < 1.2)
                .length * 0.06;
        if (!best || score > best.score) best = { strokes, map, score };
    }
    return best;
}

function addExtras(
    code: OpenCode,
    page: Page,
    ink: InkMap,
    options: DoodleOptions,
    random: Random
): { strokes: Stroke[]; dropped: string[] } {
    // Each is written once, so they're taken off as they're placed.
    const words = wordsOf(options.extraText);
    const typed = wordsOf(options.typedSymbols);
    const symbolCount = options.symbols.length + typed.length;
    const open = () => {
        let count = 0;
        ink.distance.forEach((distance, module) => {
            if (distance > 1.1 && !page.blocked[module]) count++;
        });
        return count;
    };
    const space = open();
    // The two amounts share the space when together they ask for more than all of it.
    const asked = Math.max(
        100,
        (words.length > 0 ? options.extraAmount : 0) + options.symbolAmount
    );
    const targets = {
        word: words.length > 0 ? (space * options.extraAmount) / asked : 0,
        symbol: symbolCount > 0 ? (space * options.symbolAmount) / asked : 0
    };
    const filled = { word: 0, symbol: 0 };
    const strokes: Stroke[] = [];

    const makeWord = (cap: number) => {
        const word = words[0];
        if (word === undefined) return null;
        const size = cap * (0.9 + random() * 0.25);
        return {
            ...wordGlyph(
                applyCase(word, options.letterCase, random),
                letterGap(page.pen, size / CAP)
            ),
            cap: size
        };
    };
    const makeSymbol = (cap: number) => {
        const index = Math.floor(random() * symbolCount);
        const name = options.symbols[index];
        const size = cap * (0.85 + random() * 0.4);
        if (name) return { strokes: symbolStrokes(name), width: CAP, cap: size };
        const text = typed[index - options.symbols.length];
        return text === undefined
            ? null
            : { ...wordGlyph(text, letterGap(page.pen, size / CAP)), cap: size };
    };

    // From large to small, so big gaps get big drawings and the last ones just fit.
    for (const cap of [6.5, 5.5, 4.8, 4.2]) {
        let misses = 0;
        // Enough tries for most words to have a turn at each size, without a long list being slow.
        while (misses < Math.min(12, 5 + words.length)) {
            const left = {
                word: 1 - filled.word / Math.max(1, targets.word),
                symbol: 1 - filled.symbol / Math.max(1, targets.symbol)
            };
            const kind =
                targets.symbol > 0 && (left.symbol > left.word || targets.word === 0)
                    ? 'symbol'
                    : 'word';
            if (targets[kind] === 0 || left[kind] <= 0) break;
            const found = fitExtra(
                code,
                page,
                ink.distance,
                () => (kind === 'word' ? makeWord(cap) : makeSymbol(cap)),
                random
            );
            if (kind === 'word') {
                // One that doesn't fit goes to the back of the line, to try again smaller.
                const word = words.shift();
                if (!found && word !== undefined) words.push(word);
                if (words.length === 0) targets.word = 0;
            }
            if (!found) {
                misses++;
                continue;
            }
            const before = open();
            claim(code, found.map);
            ink.addStrokes(found.strokes);
            strokes.push(...found.strokes);
            filled[kind] += before - open();
        }
    }
    // Words left out because the room set for them ran out were left out on purpose.
    return { strokes, dropped: filled.word < targets.word ? words : [] };
}

/** Fixes every square still undecided, starting with those the ink cares about most. */
function settle(code: OpenCode, ink: InkMap, outside: number, random: Random) {
    // Here, bending the line onto the middle of a module takes as much as bending it away.
    const even = (INSIDE + outside) / 2;
    const rest: { module: number; want: number; weight: number }[] = [];
    ink.distance.forEach((distance, module) => {
        if (!code.isFree(module)) return;
        const near = distance < CLEAR;
        rest.push({
            module,
            want: distance < even ? 1 : 0,
            weight: near
                ? Math.abs(distance - even) * 2
                : (distance < 1.2 ? 0.6 : 0.3) + random() * 0.05
        });
    });
    rest.sort((a, b) => b.weight - a.weight);
    for (const { module, want } of rest) code.set(module, want);
}

/** Bends the strokes through dark squares and around light ones, keeping them smooth. */
function bend(
    strokes: Stroke[],
    code: OpenCode,
    outside: number
): { strokes: Stroke[]; strain: number } {
    const { size } = code;
    const home = strokes.flat();
    const n = home.length;
    let move = new Float32Array(n * 2);
    const at = (i: number, axis: 0 | 1) => (home[i]?.[axis] ?? 0) + (move[i * 2 + axis] ?? 0);
    const nudge = (i: number, dx: number, dy: number) => {
        move[i * 2] = (move[i * 2] ?? 0) + dx;
        move[i * 2 + 1] = (move[i * 2 + 1] ?? 0) + dy;
    };
    const starts = new Set<number>();
    const strokeAt = new Int32Array(n);
    let index = 0;
    strokes.forEach((stroke, s) => {
        starts.add(index);
        strokeAt.fill(s, index, index + stroke.length);
        index += stroke.length;
    });

    for (let round = 0; round < 45; round++) {
        // Neighbours share each push, which keeps a bend round instead of a spike.
        const next = new Float32Array(move);
        for (let i = 0; i < n; i++) {
            const before = starts.has(i) ? i : i - 1;
            const after = i + 1 < n && !starts.has(i + 1) ? i + 1 : i;
            for (const axis of [0, 1]) {
                const mean =
                    ((move[before * 2 + axis] ?? 0) +
                        (move[i * 2 + axis] ?? 0) +
                        (move[after * 2 + axis] ?? 0)) /
                    3;
                next[i * 2 + axis] = mean * 0.985;
            }
        }
        move = next;

        const ink = new InkMap(size);
        for (let i = 0; i < n; i++) ink.add(at(i, 0), at(i, 1), i);
        for (let module = 0; module < size * size; module++) {
            const distance = ink.distance[module] ?? Infinity;
            const i = ink.nearest[module] ?? -1;
            if (i < 0 || code.value[module] !== 1 || code.types[module] === 2) continue;
            if (distance <= INSIDE || distance > PULL) continue;
            const pull = ((distance - INSIDE) / distance) * 0.8;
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
            const [mx, my] = [Math.floor(x), Math.floor(y)];
            if (mx < 0 || my < 0 || mx >= size || my >= size) continue;
            if (code.value[my * size + mx] === 1) continue;
            const [dx, dy] = [x - mx - 0.5, y - my - 0.5];
            const distance = Math.max(0.01, Math.hypot(dx, dy));
            if (distance >= outside) continue;
            const push = ((outside - distance) / distance) * 0.7;
            nudge(i, dx * push, dy * push);
        }
    }

    let strain = 0;
    for (const amount of move) strain += amount ** 2;
    index = 0;
    const bent = strokes.map(stroke =>
        stroke.map((): Point => {
            const i = index++;
            return [at(i, 0), at(i, 1)];
        })
    );
    return { strokes: bent, strain };
}

function markLines(module: number, mark: Mark, page: Page, random: Random): Line[] {
    const cx = (module % page.size) + 0.5;
    const cy = Math.floor(module / page.size) + 0.5;
    const ray = (angle: number, from: number, to: number, width = page.pen): Line => ({
        width,
        points: [
            [cx + Math.cos(angle) * from, cy + Math.sin(angle) * from],
            [cx + Math.cos(angle) * to, cy + Math.sin(angle) * to]
        ]
    });
    const tilt = random() * Math.PI;
    switch (mark) {
        case 'line':
        case 'dash':
            return [ray(tilt, -0.3, 0.3)];
        case 'dot':
            return [ray(tilt, -0.03, 0.03, page.pen * 1.5)];
        case 'plus':
        case 'cross': {
            const turn = (mark === 'cross' ? Math.PI / 4 : 0) + spread(random) * 0.2;
            return [0, 1].map(i => ray(turn + (i * Math.PI) / 2, -0.42, 0.42, page.pen * 0.75));
        }
        case 'star':
            return [0, 1, 2].map(i => ray(tilt + (i * Math.PI) / 3, -0.42, 0.42, page.pen * 0.6));
        case 'heart':
            return symbolStrokes('heart').map(stroke => ({
                width: page.pen * 0.75,
                points: stroke.map(([x, y]): Point => [
                    cx + (x - 4) * 0.085,
                    cy + (y - 3.8) * 0.085
                ])
            }));
    }
}

/** Covers dark squares that have no ink, joining neighbours into one line when allowed to. */
function addMarks(bare: Set<number>, marks: readonly Mark[], page: Page, random: Random): Line[] {
    const kinds: readonly Mark[] = marks.length > 0 ? marks : ['dot'];
    const single = kinds.filter(mark => mark !== 'line');
    const lines: Line[] = [];
    const left = new Set(bare);
    if (kinds.includes('line')) {
        for (const start of bare) {
            if (!left.has(start)) continue;
            const chain = [start];
            for (let from = start; chain.length < 5;) {
                const [x, y] = [from % page.size, Math.floor(from / page.size)];
                const near = [-1, 0, 1]
                    .flatMap(dy => [-1, 0, 1].map(dx => [x + dx, y + dy] as const))
                    .filter(
                        ([nx, ny]) => nx >= 0 && nx < page.size && left.has(ny * page.size + nx)
                    )
                    .map(([nx, ny]) => ny * page.size + nx)
                    .filter(module => !chain.includes(module));
                const to = pick(near, random);
                if (to === undefined) break;
                chain.push(to);
                from = to;
            }
            if (chain.length < 2) continue;
            for (const module of chain) left.delete(module);
            const points = chain.map((module): Point => [
                (module % page.size) + 0.5,
                Math.floor(module / page.size) + 0.5
            ]);
            lines.push({ width: page.pen, points: smooth(points, [], 0.25) });
        }
    }
    for (const module of left) {
        lines.push(...markLines(module, pick(single, random) ?? 'line', page, random));
    }
    return lines;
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

function pageFor(code: OpenCode, options: DoodleOptions): Page {
    const { pen, reliability } = options;
    // Timing dots (3) run through the drawing; format and version bits (1) sit by the finders.
    return {
        size: code.size,
        pen,
        outside: pen / 2 + 0.16 + reliability * 0.002,
        blocked: code.types.map(type => Number(type !== 0 && type !== 3))
    };
}

/** The version to draw at, or null when the link is too long for any. */
function doodleVersion(link: string, options: DoodleOptions): number | null {
    const smallest = smallestVersion(link, options.ecc);
    if (smallest === null) return null;
    if (options.version > 0) return Math.max(options.version, smallest);
    const words = wordsOf(options.text);
    // Two sizes up leaves about half the squares free to choose. Six is the largest with a
    // single alignment square in the way.
    for (let version = Math.max(6, smallest + 2); version < MAX_DOODLE_VERSION; version++) {
        const page = pageFor(new OpenCode(link, version, options.ecc, 0), options);
        const cap = fitCap(page, words, options.underline);
        if (words.length === 0 || (cap !== null && cap >= COMFORTABLE_CAP)) return version;
    }
    return MAX_DOODLE_VERSION;
}

/** Draws one doodle. `mask` picks one of the 8 ways the same link can be encoded. */
function drawDoodle(link: string, options: DoodleOptions, version: number, mask: number): Doodle {
    const random = randomFrom(options.seed * 31 + mask);
    const code = new OpenCode(link, version, options.ecc, mask);
    const page = pageFor(code, options);
    const { size } = page;

    const words = wordsOf(options.text).map(word => applyCase(word, options.letterCase, random));
    const text = writeText(page, words, options, random);
    const ink = new InkMap(size);
    ink.addStrokes(text.strokes);
    claim(code, distances(text.strokes, size));
    const extras = addExtras(code, page, ink, options, random);
    settle(code, ink, page.outside, random);
    const letters = nudgeLetters(groupStrokes([...text.strokes, ...extras.strokes]), code, page);
    const { strokes: bent, strain } = bend(letters.flat(), code, page.outside);

    const final = new InkMap(size);
    final.addStrokes(bent);
    const bare = new Set<number>();
    const smudged = new Set<number>();
    for (let module = 0; module < size * size; module++) {
        const type = code.types[module];
        if (type === 2 || type === 4) continue;
        const distance = final.distance[module] ?? Infinity;
        if (code.value[module] === 1 && distance > options.pen / 2 - 0.08) bare.add(module);
        if (code.value[module] === 0 && distance < options.pen / 2 + 0.06) smudged.add(module);
    }
    const used = spendCorrection(code, bare, smudged, 0.4 * (1 - options.reliability / 100));
    const marks = addMarks(bare, options.marks, page, random);
    return {
        size,
        version,
        lines: [...bent.map(points => ({ points, width: options.pen })), ...marks],
        gaps: [...smudged].map((module): Point => [
            (module % size) + 0.5,
            Math.floor(module / size) + 0.5
        ]),
        squares: squaresOf(code),
        used,
        dropped: [...text.dropped, ...extras.dropped],
        score: marks.length + smudged.size * 2 + strain * 0.5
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
 * Draws with every mask in turn, yielding the neatest so far. It's a generator so the page
 * can respond, or give up, between tries.
 */
export function* doodles(link: string, options: DoodleOptions): Generator<Doodle> {
    const version = doodleVersion(link, options);
    if (version === null) throw new Error('This link is too long to handwrite');
    let best: Doodle | null = null;
    for (let mask = 0; mask < MASK_COUNT; mask++) {
        const doodle = drawDoodle(link, options, version, mask);
        if (!best || doodle.score < best.score) best = doodle;
        yield best;
    }
}

const round = (value: number) => String(Math.round(value * 100) / 100);

/** SVG in the same units as uqr's: 10 per module. */
export function doodleSvg(
    doodle: Doodle,
    look: { border: number; color: string; background: string }
): string {
    const total = (doodle.size + look.border * 2) * 10;
    const px = (value: number) => round((value + look.border) * 10);
    const rect = (x: number, y: number, side: number, fill: string) =>
        `<rect x="${px(x)}" y="${px(y)}" width="${side * 10}" height="${side * 10}" fill="${fill}"/>`;
    const parts = [
        `<rect width="${total}" height="${total}" fill="${look.background}"/>`,
        ...doodle.squares.flatMap(({ x, y, size }) => [
            rect(x, y, size, look.color),
            rect(x + 1, y + 1, size - 2, look.background),
            rect(x + 2, y + 2, size - 4, look.color)
        ])
    ];
    const byWidth = Map.groupBy(doodle.lines, line => line.width);
    for (const [width, lines] of byWidth) {
        const path = lines
            .map(({ points }) => `M${points.map(([x, y]) => `${px(x)} ${px(y)}`).join('L')}`)
            .join('');
        parts.push(
            `<path d="${path}" fill="none" stroke="${look.color}" stroke-width="${round(width * 10)}" stroke-linecap="round" stroke-linejoin="round"/>`
        );
    }
    for (const [x, y] of doodle.gaps) {
        parts.push(`<circle cx="${px(x)}" cy="${px(y)}" r="2.8" fill="${look.background}"/>`);
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}">${parts.join('')}</svg>`;
}
