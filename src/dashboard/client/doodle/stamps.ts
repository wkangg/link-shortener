import { type Art, artOf, DARK, inkAt, LIGHT, type Stamp } from './art.ts';
import { CAP, isEmoji, type SymbolName, symbolStrokes } from './glyphs.ts';
import { pick, type Random, randomFrom } from './layout.ts';
import type { OpenCode } from './matrix.ts';
import { outlines, type Point } from './trace.ts';

/** Pixels each symbol is traced at. */
const SIDE = 100;
const UNIT = SIDE / (CAP + 4);
/** Half the pen's width, in the units symbols are drawn in: thick enough to print small. */
const HALF_PEN = 0.8;
/** Drawn filled in, which covers dark squares best. The rest would be blots. */
const FILLED = new Set<SymbolName>([
    'heart',
    'star',
    'sparkle',
    'moon',
    'bolt',
    'cloud',
    'diamond',
    'crown'
]);
/** Still clear when only one square large. */
const TINY = new Set<string>([...FILLED, 'cat', 'house', 'flower']);

const symbolArts = new Map<SymbolName, Art | null>();

/** A symbol as art, to stamp small instead of drawing it with the pen. */
export function symbolArt(name: SymbolName): Art | null {
    let art = symbolArts.get(name);
    if (art !== undefined) return art;
    const ink = new Uint8Array(SIDE * SIDE);
    for (const [px, py] of symbolStrokes(name).flat()) {
        const [cx, cy, reach] = [(px + 2) * UNIT, (py + 2) * UNIT, HALF_PEN * UNIT];
        for (let y = Math.max(0, Math.floor(cy - reach)); y < Math.min(SIDE, cy + reach); y++) {
            for (let x = Math.max(0, Math.floor(cx - reach)); x < Math.min(SIDE, cx + reach); x++) {
                if (Math.hypot(x + 0.5 - cx, y + 0.5 - cy) < reach) ink[y * SIDE + x] = 255;
            }
        }
    }
    art = artOf(name, outlines({ width: SIDE, height: SIDE, ink }));
    if (art && FILLED.has(name)) art = { ...art, full: art.solid };
    symbolArts.set(name, art);
    return art;
}

interface Cell {
    dx: number;
    dy: number;
    ink: number;
}

/** An emoji at one size, turn and offset within a square, to try all over the page. */
interface Template {
    stamp: Stamp;
    cells: Cell[];
    /** About how many cells a scanner will get wrong. */
    risk: number;
}

// Sizes in modules. The first ones may use up free squares; the rest have to match the code.
const LARGE = [7.6, 6.6, 5.6, 4.8];
const MATCHED = [6.4, 5.4, 4.6, 3.9, 3.3, 2.9, 2.6, 2.3, 2, 1.8, 1.6];
/** The largest that may replace dots when there's no room for more emoji. */
const SMALL = 3.9;
/** Below this, an emoji's details are too fine to print, and its outer shape works better. */
const SOLID_BELOW = 2.2;
/** Ways to size, turn and shift each emoji that are looked at, and how many get tried. */
const VARIANTS = 90;
const TRIED = 12;
/** Lighter than `LIGHT`: a thin line through a square's middle can fool a scanner, and many small emoji add up. */
const FAINT = 0.15;
const FREE = 2;
const EITHER = 3;

/** How likely a scanner is to get a square wrong that's meant to be what its ink is closest to. */
const riskOf = (ink: number) => (ink >= LIGHT && ink <= DARK ? 0.6 - Math.abs(ink - 0.5) : 0);
const totalRisk = (cells: { ink: number }[]) =>
    cells.reduce((sum, { ink }) => sum + riskOf(ink), 0);

function cellsOf(stamp: Stamp, reliability: number): Cell[] {
    const cells: Cell[] = [];
    // Half the diagonal of a square turned as far as they ever are, and the module's own half.
    const reach = stamp.size * 0.62 + 0.5;
    for (let dy = Math.ceil(stamp.y - 0.5 - reach); dy <= stamp.y - 0.5 + reach; dy++) {
        for (let dx = Math.ceil(stamp.x - 0.5 - reach); dx <= stamp.x - 0.5 + reach; dx++) {
            const { ink, touches } = inkAt(stamp, dx, dy, reliability);
            if (touches || ink > 0) cells.push({ dx, dy, ink });
        }
    }
    // Dark ones first: they rule a place out soonest.
    return cells.toSorted((a, b) => b.ink - a.ink);
}

/** The modules some stamps cover, and how dark each comes out. */
export function placeStamps(
    stamps: Stamp[],
    size: number,
    reliability: number
): { module: number; ink: number }[] {
    return stamps.flatMap(stamp =>
        cellsOf(stamp, reliability)
            .filter(({ dx, dy }) => dx >= 0 && dy >= 0 && dx < size && dy < size)
            .map(({ dx, dy, ink }) => ({ module: dy * size + dx, ink }))
    );
}

/** Of the mistakes a block can correct, the share emoji may make. The rest is for the camera's. */
export const MOST_RISK = 0.5;

/** How much of any block's error correction the squares stamps get wrong will need, 1 for all. */
export function correctionFor(stamps: Stamp[], code: OpenCode, reliability: number): number {
    const inks = new Map<number, number>();
    for (const { module, ink } of placeStamps(stamps, code.size, reliability)) {
        inks.set(module, Math.max(ink, inks.get(module) ?? 0));
    }
    // One wrong square spoils its codeword as much as eight do.
    const right = new Map<number, number>();
    for (const [module, ink] of inks) {
        const codeword = code.codeword[module] ?? -1;
        if (codeword < 0) continue;
        const unsure = riskOf(ink);
        const suits = ink > 0.5 === (code.value[module] === 1);
        right.set(codeword, (right.get(codeword) ?? 1) * (suits ? 1 - unsure : unsure));
    }
    const wrong = new Map<number, number>();
    for (const [codeword, chance] of right) {
        const block = code.codewordBlock[codeword] ?? 0;
        wrong.set(block, (wrong.get(block) ?? 0) + 1 - chance);
    }
    return Math.max(0, ...wrong.values()) / code.repairable;
}

/** Symbols that can cover just one square, each placed so it does that best at 0.5,0.5. */
export function tinyStamps(arts: Art[], reliability: number): Stamp[] {
    const clear = arts.filter(({ char }) => TINY.has(char) || isEmoji(char));
    return (clear.length > 0 ? clear : arts).flatMap(art => {
        let best: Stamp | null = null;
        let most = DARK;
        for (const size of [0.95, 1.05]) {
            for (const dy of [0, -0.1, -0.2, 0.1, 0.2]) {
                const stamp = { art, solid: true, x: 0.5, y: 0.5 + dy, size, turn: 0 };
                const { ink } = inkAt(stamp, 0, 0, reliability);
                if (ink > most + 0.05) [best, most] = [stamp, ink];
            }
        }
        return best ?? [];
    });
}

export function tinyStamp(tiny: Stamp[], [x, y]: Point, random: Random): Stamp | null {
    const stamp = pick(tiny, random);
    if (!stamp) return null;
    return { ...stamp, x: stamp.x + x - 0.5, y: stamp.y + y - 0.5 };
}

const templates = new WeakMap<Art, Map<string, Template[]>>();

/** The ways to draw an emoji that a scanner gets the fewest squares wrong of. */
function templatesOf(art: Art, side: number, reliability: number): Template[] {
    const known = templates.get(art) ?? new Map<string, Template[]>();
    templates.set(art, known);
    const key = `${side} ${reliability}`;
    let best = known.get(key);
    if (!best) {
        // The same every time, so a drawing doesn't depend on what was drawn before it.
        const random = randomFrom(Math.round(side * 10));
        best = Array.from({ length: VARIANTS }, () => {
            const stamp = {
                art,
                solid: side < SOLID_BELOW,
                x: random(),
                y: random(),
                size: side * (0.92 + random() * 0.12),
                turn: (random() - 0.5) * 0.5
            };
            const cells = cellsOf(stamp, reliability);
            return { stamp, cells, risk: totalRisk(cells) };
        })
            .toSorted((a, b) => a.risk - b.risk)
            .slice(0, TRIED);
        known.set(key, best);
    }
    return best;
}

/** The closest to `value` that's this far into a square. */
const nearest = (value: number, fraction: number) => Math.round(value - fraction) + fraction;

/** Shifts a stamp a little, to where a scanner gets the fewest squares wrong. */
export function steady(stamp: Stamp, reliability: number, random: Random): Stamp {
    const side = Math.round(stamp.size * 4) / 4;
    const found = pick(templatesOf(stamp.art, side, reliability).slice(0, 2), random)?.stamp;
    if (!found) return stamp;
    return { ...found, x: nearest(stamp.x, found.x), y: nearest(stamp.y, found.y) };
}

interface Found {
    template: Template;
    x: number;
    y: number;
    score: number;
}

const stampAt = ({ template: { stamp }, x, y }: Found): Stamp => ({
    ...stamp,
    x: stamp.x + x,
    y: stamp.y + y
});

/**
 * Covers the squares around the words with emoji. Large ones come first and use up free bits
 * of the returned `code`. Call `fill` with it once no bits are free, for the ones that happen to match.
 */
export function* fitStamps(
    start: OpenCode,
    { emoji, symbols }: { emoji: Art[]; symbols: Art[] },
    taken: Uint8Array,
    {
        given,
        area,
        written,
        reliability,
        replaceDots,
        smallest,
        random
    }: {
        /** Squares that may come out either way. */
        given: Set<number>;
        area: number;
        /** Emoji already on the page, which use up error correction too. */
        written: Stamp[];
        reliability: number;
        /** Whether small ones may go beyond `area`, in place of dots. */
        replaceDots: boolean;
        /** Smallest to use, in modules. */
        smallest: number;
        random: Random;
    }
): Generator<
    undefined,
    { code: OpenCode; fill: (settled: OpenCode) => Generator<undefined, Stamp[]> }
> {
    const { size } = start;
    const stamps: Stamp[] = [];
    const uses = new Map<Art, number>();
    let code = start;
    let room = area;

    /** Places a template matches with up to `allowed` squares wrong, best first. */
    const search = (tries: Template[], allowed: number, light: number): Found[] => {
        const state = code.value.map((value, module) =>
            given.has(module) ? EITHER : code.isFree(module) ? FREE : value
        );
        const found: Found[] = [];
        for (const template of tries) {
            const { cells, stamp } = template;
            const luck = (0.7 + random() * 0.6) * 0.55 ** (uses.get(stamp.art) ?? 0);
            for (let y = 0; y < size; y++) {
                for (let x = 0; x < size; x++) {
                    let [wrong, dark, spare] = [0, 0, 0];
                    for (const { dx, dy, ink } of cells) {
                        const [mx, my] = [x + dx, y + dy];
                        const module = my * size + mx;
                        if (mx < 0 || my < 0 || mx >= size || my >= size || taken[module]) {
                            wrong = Infinity;
                            break;
                        }
                        const value = state[module];
                        if (value === FREE) spare++;
                        else if (value === EITHER) continue;
                        else if (value === 1) {
                            dark++;
                            if (ink <= DARK) wrong += ink < light ? 1 : 0.6;
                        } else if (ink >= light) wrong += ink > DARK ? 1 : 0.6;
                        if (wrong > allowed) break;
                    }
                    if (wrong > allowed) continue;
                    const score =
                        (dark + spare * 0.35 + cells.length * 0.12 - wrong * 2) *
                        (1 - template.risk / cells.length) *
                        luck;
                    if (dark > 0 || spare > 0) found.push({ template, x, y, score });
                }
            }
        }
        return found.toSorted((a, b) => b.score - a.score);
    };

    const put = (place: Found) => {
        const { x, y } = place;
        const { stamp, cells } = place.template;
        stamps.push(stampAt(place));
        for (const { dx, dy } of cells) taken[(y + dy) * size + x + dx] = 1;
        uses.set(stamp.art, (uses.get(stamp.art) ?? 0) + 1);
        room -= cells.length;
    };

    /** Sets the squares under a symbol, and counts those that turn out the wrong way. */
    const claim = ({ template: { cells }, x, y }: Found) => {
        const trial = code.clone();
        let wrong = 0;
        for (const { dx, dy, ink } of cells.toSorted(
            (a, b) => Math.abs(b.ink - 0.5) - Math.abs(a.ink - 0.5)
        )) {
            if (!trial.set((y + dy) * size + x + dx, Number(ink > 0.5))) wrong++;
        }
        return { trial, wrong };
    };

    for (const side of LARGE) {
        const tries = emoji.flatMap(art => templatesOf(art, side, reliability));
        for (let turn = 0; turn < 2; turn++) {
            yield;
            const found = search(tries, 0.6, LIGHT);
            let best: { trial: OpenCode; wrong: number; place: Found } | null = null;
            const affordable = found.filter(({ template }) => template.cells.length <= room);
            for (const place of affordable.slice(0, size > 45 ? 6 : 16)) {
                const claimed = claim(place);
                if (claimed.wrong > 1) continue;
                const all = [...written, ...stamps, stampAt(place)];
                if (correctionFor(all, claimed.trial, reliability) > MOST_RISK) continue;
                if (!best || claimed.wrong < best.wrong) best = { ...claimed, place };
                if (best.wrong === 0) break;
            }
            if (!best) continue;
            code = best.trial;
            put(best.place);
        }
    }

    const arts = [...emoji, ...symbols];
    // Few to choose from have to repeat, and a large one saves several tiny ones.
    const repeats = Math.ceil(200 / arts.length);
    const fill = function* (settled: OpenCode): Generator<undefined, Stamp[]> {
        code = settled;
        for (const side of MATCHED.filter(value => value >= smallest)) {
            yield;
            const tries = arts.flatMap(art => templatesOf(art, side, reliability));
            const counts = new Map<Art, number>();
            for (const place of search(tries, 0, FAINT)) {
                const { cells, stamp } = place.template;
                const count = counts.get(stamp.art) ?? 0;
                if (count >= repeats) continue;
                if (cells.length > room && !(replaceDots && side <= SMALL)) continue;
                if (cells.some(({ dx, dy }) => taken[(place.y + dy) * size + place.x + dx]))
                    continue;
                // Mostly white ones are pretty, but only the dark squares need covering.
                const dark = cells.filter(({ ink }) => ink > DARK).length;
                if (dark < Math.max(1, cells.length * 0.12)) continue;
                put(place);
                counts.set(stamp.art, count + 1);
            }
        }
        return stamps;
    };
    return { code, fill };
}
