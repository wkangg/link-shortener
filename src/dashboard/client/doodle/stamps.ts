import { type Art, DARK, inkAt, LIGHT, type Stamp } from './art.ts';
import { pick, type Random, randomFrom } from './layout.ts';
import type { OpenCode } from './matrix.ts';
import type { Point } from './trace.ts';

interface Cell {
    dx: number;
    dy: number;
    ink: number;
}

/** An emoji at one size, turn and offset within a square, to try all over the page. */
interface Template {
    stamp: Stamp;
    cells: Cell[];
    /** Share of the cells that could be read either way. */
    unclear: number;
}

// Sizes in modules. The first ones may use up free squares; the rest have to match the code.
const LARGE = [7.6, 6.6, 5.6, 4.8];
const MATCHED = [6.4, 5.4, 4.6, 3.9, 3.3, 2.9, 2.6, 2.3, 2, 1.8, 1.6];
/** Below this, an emoji's details are too fine to print, and its outer shape works better. */
const SOLID_BELOW = 2.2;
/** Ways to size, turn and shift each emoji that are looked at, and how many get tried. */
const VARIANTS = 16;
const TRIED = 5;
const FREE = 2;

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

/** Shifts a stamp a little, to where the fewest squares could be read either way. */
export function steady(stamp: Stamp, reliability: number, random: Random): Stamp {
    let best = stamp;
    let least = Infinity;
    for (let i = 0; i < VARIANTS * 2; i++) {
        const tried = {
            ...stamp,
            x: stamp.x + (random() - 0.5) * 0.9,
            y: stamp.y + (random() - 0.5) * 0.9,
            size: stamp.size * (0.92 + random() * 0.1),
            turn: stamp.turn + (random() - 0.5) * 0.3
        };
        const unclear = cellsOf(tried, reliability).filter(
            ({ ink }) => ink >= LIGHT && ink <= DARK
        ).length;
        if (unclear < least) [best, least] = [tried, unclear];
    }
    return best;
}

/** Symbols that can cover just one square, each placed so it does that best at 0.5,0.5. */
export function tinyStamps(arts: Art[], reliability: number): Stamp[] {
    return arts.flatMap(art => {
        let best: Stamp | null = null;
        let most = DARK;
        for (const size of [1.1, 1.25]) {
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
    const turn = (random() - 0.5) * 0.3;
    return { ...stamp, x: stamp.x + x - 0.5, y: stamp.y + y - 0.5, turn };
}

const templates = new WeakMap<Art, Map<string, Template[]>>();

/** The ways to draw an emoji with the fewest squares that could be read either way. */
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
                size: side * (0.93 + random() * 0.14),
                turn: (random() - 0.5) * 0.5
            };
            const cells = cellsOf(stamp, reliability);
            const unclear = cells.filter(({ ink }) => ink >= LIGHT && ink <= DARK).length;
            return { stamp, cells, unclear: unclear / cells.length };
        })
            .toSorted((a, b) => a.unclear - b.unclear)
            .slice(0, TRIED);
        known.set(key, best);
    }
    return best;
}

interface Found {
    template: Template;
    x: number;
    y: number;
    score: number;
}

/**
 * Covers the squares around the words with emoji. Large ones come first and use up free bits
 * of the returned `code`. Call `fill` once no bits are free, for the ones that happen to match.
 */
export function* fitStamps(
    start: OpenCode,
    arts: Art[],
    taken: Uint8Array,
    { area, reliability, random }: { area: number; reliability: number; random: Random }
): Generator<undefined, { code: OpenCode; fill: () => Generator<undefined, Stamp[]> }> {
    const { size } = start;
    const stamps: Stamp[] = [];
    const uses = new Map<Art, number>();
    let code = start;
    let room = area;

    /** Places a template matches, best first. `misses` is how many squares may be wrong. */
    const search = (tries: Template[], misses: (cells: number) => number): Found[] => {
        const state = code.value.map((value, module) => (code.isFree(module) ? FREE : value));
        const found: Found[] = [];
        for (const template of tries) {
            const { cells, stamp } = template;
            const allowed = misses(cells.length);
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
                        else if (value === 1) {
                            dark++;
                            if (ink <= DARK) wrong += ink < LIGHT ? 1 : 0.6;
                        } else if (ink >= LIGHT) wrong += ink > DARK ? 1 : 0.6;
                        if (wrong > allowed) break;
                    }
                    if (wrong > allowed) continue;
                    const score =
                        (dark + spare * 0.35 + cells.length * 0.12 - wrong * 2) *
                        (1 - template.unclear) *
                        luck;
                    if (dark > 0 || spare > 0) found.push({ template, x, y, score });
                }
            }
        }
        return found.toSorted((a, b) => b.score - a.score);
    };

    const put = ({ template: { stamp, cells }, x, y }: Found) => {
        stamps.push({ ...stamp, x: stamp.x + x, y: stamp.y + y });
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
        const tries = arts.flatMap(art => templatesOf(art, side, reliability));
        for (let turn = 0; turn < 2; turn++) {
            yield;
            const found = search(tries, cells => cells * 0.05);
            let best: { trial: OpenCode; wrong: number; place: Found } | null = null;
            const affordable = found.filter(({ template }) => template.cells.length <= room);
            for (const place of affordable.slice(0, size > 45 ? 6 : 16)) {
                const claimed = claim(place);
                if (claimed.wrong > place.template.cells.length * 0.05) continue;
                if (!best || claimed.wrong < best.wrong) best = { ...claimed, place };
                if (best.wrong === 0) break;
            }
            if (!best) continue;
            code = best.trial;
            put(best.place);
        }
    }

    // Few to choose from have to repeat, but not all in a row.
    const repeats = Math.ceil(16 / arts.length);
    const fill = function* (): Generator<undefined, Stamp[]> {
        for (const side of MATCHED) {
            yield;
            const tries = arts.flatMap(art => templatesOf(art, side, reliability));
            const counts = new Map<Art, number>();
            for (const place of search(tries, () => 0)) {
                const { cells, stamp } = place.template;
                const count = counts.get(stamp.art) ?? 0;
                if (count >= repeats) continue;
                if (cells.length > room) continue;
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
