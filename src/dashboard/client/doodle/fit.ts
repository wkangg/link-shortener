import type { Page } from './page.ts';
import type { Point } from './trace.ts';

/** What a letter may be drawn as, next to how it's written: where, how large, how slanted. */
const SHIFTS_X = [0, -0.3, 0.3, -0.6, 0.6, -0.9, 0.9];
const SHIFTS_Y = [0, -0.25, 0.25, -0.5, 0.5];
/** Letters this tall may move that far, in modules. Smaller ones less, or lines fall apart. */
const FREE_HEIGHT = 3;
/** Distance between the points a letter is judged by. */
const SPACING = 0.3;
const WIDTHS = [1, 0.75, 1.25, 1.5];
const HEIGHTS = [1, 0.85, 1.2];
const SLANTS = [0, -0.25, 0.25];
/** Cells of the grid that keeps letters apart, per module. */
const FINE = 4;
/** How far ink may reach into the quiet zone, in modules. */
const OVERHANG = 0.3;

interface Shape {
    cost: number;
    make: (point: Point) => Point;
}

/** Fewer points along a stroke, always with its ends. */
function thinned(stroke: Point[]): Point[] {
    let [lx, ly] = [Infinity, Infinity];
    return stroke.filter(([x, y], i) => {
        if (i < stroke.length - 1 && Math.hypot(x - lx, y - ly) < SPACING) return false;
        [lx, ly] = [x, y];
        return true;
    });
}

/**
 * Finds a place and shape for each letter that suits the squares already decided, as someone
 * drawing over a printed code would. `known` has 1 for dark, 0 for light and -1 for either.
 */
export function fitLetters(
    letters: Point[][][],
    known: Int8Array,
    { size, pen, inside, outside, blocked }: Page,
    height: number
): { letters: Point[][][]; cost: number } {
    const side = size * FINE;
    const taken = new Uint8Array(side * side);
    const apart = Math.ceil((pen + 0.22) * FINE);
    const mark = (points: Point[], by: number) => {
        const cells = new Set<number>();
        for (const [x, y] of points) {
            const [cx, cy] = [Math.floor(x * FINE), Math.floor(y * FINE)];
            for (let dy = -apart; dy <= apart; dy++) {
                for (let dx = -apart; dx <= apart; dx++) {
                    if (dx * dx + dy * dy > apart * apart) continue;
                    const [px, py] = [cx + dx, cy + dy];
                    if (px >= 0 && py >= 0 && px < side && py < side) cells.add(py * side + px);
                }
            }
        }
        for (const cell of cells) taken[cell] = (taken[cell] ?? 0) + by;
    };
    const near = new Float32Array(size * size);
    const costOf = (points: Point[], limit: number, start: number): number => {
        let cost = start;
        const seen: number[] = [];
        for (const [x, y] of points) {
            const over = Math.max(-x, -y, x - size, y - size) + pen / 2 - OVERHANG;
            if (over > 0) cost += over;
            const cell = Math.floor(y * FINE) * side + Math.floor(x * FINE);
            if (taken[cell]) cost += 0.9;
            const [mx, my] = [Math.floor(x), Math.floor(y)];
            for (let ny = my - 1; ny <= my + 1; ny++) {
                for (let nx = mx - 1; nx <= mx + 1; nx++) {
                    if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
                    const module = ny * size + nx;
                    const square = (nx + 0.5 - x) ** 2 + (ny + 0.5 - y) ** 2;
                    const distance = Math.sqrt(square);
                    if (distance > 1) continue;
                    // Stored as closeness, so that 0 is "not near".
                    if (!near[module]) seen.push(module);
                    near[module] = Math.max(near[module] ?? 0, 1.001 - distance);
                }
            }
            if (cost > limit) break;
        }
        for (const module of seen) {
            const distance = 1.001 - (near[module] ?? 0);
            near[module] = 0;
            if (blocked[module]) {
                cost += Math.max(0, pen / 2 + 0.55 - distance) * 4;
            } else if (known[module] === 0) {
                cost += Math.max(0, outside - distance) * 5;
            } else if (known[module] === 1) {
                // Covered is good; just missed leaves no room for a mark of its own.
                cost += distance <= inside + 0.1 ? -0.6 : distance < 0.8 ? 0.5 : 0;
            }
        }
        return cost;
    };

    const placed = letters.map(letter => letter.flatMap(stroke => thinned(stroke)));
    for (const points of placed) mark(points, 1);
    const result = [...letters];
    const costs = letters.map(() => 0);
    const freedom = Math.min(1, height / FREE_HEIGHT);
    for (let round = 0; round < 2; round++) {
        for (const [index, letter] of letters.entries()) {
            const all = letter.flat();
            const [xs, ys] = [all.map(([x]) => x), all.map(([, y]) => y)];
            const middle = (Math.min(...xs) + Math.max(...xs)) / 2;
            const [top, bottom] = [Math.min(...ys), Math.max(...ys)];
            const center = (top + bottom) / 2;
            const sampled = letter.flatMap(stroke => thinned(stroke));
            mark(placed[index] ?? [], -1);
            let best: Shape | null = null;
            for (const tall of HEIGHTS) {
                for (const width of WIDTHS) {
                    for (const slant of SLANTS) {
                        const shape =
                            Math.abs(width - 1) * 0.5 +
                            Math.abs(tall - 1) * 0.8 +
                            Math.abs(slant) * 0.8;
                        for (const down of SHIFTS_Y) {
                            for (const across of SHIFTS_X) {
                                const [dx, dy] = [across * freedom, down * freedom];
                                const make = ([x, y]: Point): Point => [
                                    middle + (x - middle) * width - (y - center) * slant + dx,
                                    center + (y - center) * tall + dy
                                ];
                                const limit = best?.cost ?? Infinity;
                                const start = shape + Math.abs(dx) * 0.25 + Math.abs(dy) * 0.25;
                                const cost = costOf(
                                    sampled.map(point => make(point)),
                                    limit + 6,
                                    start
                                );
                                if (cost < limit) best = { cost, make };
                            }
                        }
                    }
                }
            }
            if (best) {
                costs[index] = best.cost;
                const { make } = best;
                result[index] = letter.map(stroke => stroke.map(point => make(point)));
                placed[index] = sampled.map(point => make(point));
            }
            mark(placed[index] ?? [], 1);
        }
    }
    return { letters: result, cost: costs.reduce((sum, cost) => sum + Math.max(0, cost), 0) };
}
