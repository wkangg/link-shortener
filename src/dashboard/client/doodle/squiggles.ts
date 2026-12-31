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
