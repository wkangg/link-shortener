import { smooth } from './glyphs.ts';
import type { Random } from './layout.ts';
import type { Point } from './trace.ts';

const STEPS = [-1, 0, 1].flatMap(dy => [-1, 0, 1].map(dx => ({ dx, dy })));
/** Longer ones look like a maze. */
const LONGEST = 7;

/**
 * Joins squares that touch into short strokes, which looks calmer than a mark on each.
 * Returns the strokes, and the squares that touch no other.
 */
export function squiggles(
    squares: Iterable<number>,
    size: number,
    random: Random
): { strokes: Point[][]; single: number[] } {
    const left = new Set(squares);
    const next = (from: number) =>
        STEPS.map(({ dx, dy }) => ({ dx, dy, module: from + dy * size + dx })).filter(
            ({ dx, module }) =>
                module !== from && left.has(module) && (module % size) - (from % size) === dx
        );
    const strokes: Point[][] = [];
    const single: number[] = [];
    while (left.size > 0) {
        // From an end, so that fewer are left over on their own.
        const [start = 0] = [...left]
            .map(module => ({ module, order: next(module).length + random() * 0.5 }))
            .toSorted((a, b) => a.order - b.order)
            .map(({ module }) => module);
        left.delete(start);
        const path = [start];
        let heading = { dx: 0, dy: 0 };
        while (path.length < LONGEST) {
            const [step] = next(path.at(-1) ?? start)
                // Turning back on itself would make a blot.
                .filter(({ dx, dy }) => dx * heading.dx + dy * heading.dy >= 0)
                .map(option => ({
                    ...option,
                    order: next(option.module).length + (option.dx && option.dy ? 0.5 : 0)
                }))
                .toSorted((a, b) => a.order - b.order);
            if (!step) break;
            left.delete(step.module);
            path.push(step.module);
            heading = step;
        }
        if (path.length === 1) single.push(start);
        else strokes.push(strokeThrough(path, size));
    }
    return { strokes, single };
}

/** Light squares in a row that a wave goes around. More, and it stops. */
const DODGED = 2;

/**
 * Joins the dark squares along some rows into waves, which swerve around the light ones between
 * them. Returns those and the squares they cover.
 */
export function waves(
    squares: number[],
    rows: number[],
    size: number,
    isCrowded: (module: number) => boolean
): { strokes: Point[][]; covered: Set<number> } {
    const dark = new Set(squares);
    const covered = new Set<number>();
    const strokes: Point[][] = [];
    for (const row of rows) {
        const isClear = (x: number, y: number) => y >= 0 && y < size && !isCrowded(y * size + x);
        let points: Point[] = [];
        let held: number[] = [];
        let last = -1;
        let side = 1;
        const end = () => {
            if (held.length > 1) {
                strokes.push(smooth(points, [], 0.2));
                for (const module of held) covered.add(module);
            }
            [points, held] = [[], []];
        };
        for (let x = 0; x < size; x++) {
            const module = row * size + x;
            if (!dark.has(module)) continue;
            if (held.length > 0 && x - last > 1) {
                const between = Array.from({ length: x - last - 1 }, (_, i) => last + 1 + i);
                const way = [side, -side].find(to =>
                    between.every(at => isClear(at, row) && isClear(at, row + to))
                );
                if (way === undefined || between.length > DODGED) end();
                else {
                    for (const at of between) points.push([at + 0.5, row + 0.5 + way * 0.5]);
                    side = -way;
                }
            }
            points.push([x + 0.5, row + 0.5]);
            held.push(module);
            last = x;
        }
        end();
    }
    return { strokes, covered };
}

function strokeThrough(path: number[], size: number): Point[] {
    const middles = path.map((module): Point => [
        (module % size) + 0.5,
        Math.floor(module / size) + 0.5
    ]);
    // Cuts corners, but barely: any more, and long links stop scanning.
    const eased = middles.map((point, i): Point => {
        const [before, after] = [middles[i - 1], middles[i + 1]];
        if (!before || !after) return point;
        const ease = (axis: 0 | 1) => (before[axis] + 8 * point[axis] + after[axis]) / 10;
        return [ease(0), ease(1)];
    });
    return smooth(eased, [], 0.2);
}
