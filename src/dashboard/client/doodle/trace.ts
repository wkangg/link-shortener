export type Point = [x: number, y: number];

export interface Picture {
    width: number;
    height: number;
    /** 0 to 255 for each pixel, 255 being ink. */
    ink: Uint8Array;
}

const EDGE = 127.5;

/** How far a point is from the line between two others. */
function offLine([x, y]: Point, [ax, ay]: Point, [bx, by]: Point): number {
    const [dx, dy] = [bx - ax, by - ay];
    const length = dx * dx + dy * dy;
    const t = length > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / length)) : 0;
    return Math.hypot(x - ax - t * dx, y - ay - t * dy);
}

/** Drops points that are within `tolerance` of a straight line between those kept. */
export function simplify(points: Point[], tolerance: number): Point[] {
    const keep = new Set([0, points.length - 1]);
    const spans: [number, number][] = [[0, points.length - 1]];
    for (let span = spans.pop(); span; span = spans.pop()) {
        const [from, to] = span;
        const [start, end] = [points[from], points[to]];
        if (!start || !end) continue;
        let [farthest, most] = [-1, tolerance];
        for (let i = from + 1; i < to; i++) {
            const away = offLine(points[i] ?? start, start, end);
            if (away > most) [farthest, most] = [i, away];
        }
        if (farthest < 0) continue;
        keep.add(farthest);
        spans.push([from, farthest], [farthest, to]);
    }
    return points.filter((_, i) => keep.has(i));
}

/** Closed outlines around the ink and around the holes in it, by marching squares. */
export function outlines({ width, height, ink }: Picture): Point[][] {
    const at = (x: number, y: number) =>
        x < 0 || y < 0 || x >= width || y >= height ? 0 : (ink[y * width + x] ?? 0);
    // Each crossing of a grid line, named by that line, and the crossing after it.
    const next = new Map<number, number>();
    const where = new Map<number, Point>();
    const row = (width + 2) * 2;
    const across = (x: number, y: number) => {
        const [a, b] = [at(x, y), at(x + 1, y)];
        const key = (y + 1) * row + (x + 1) * 2;
        where.set(key, [x + 0.5 + (EDGE - a) / (b - a), y + 0.5]);
        return key;
    };
    const down = (x: number, y: number) => {
        const [a, b] = [at(x, y), at(x, y + 1)];
        const key = (y + 1) * row + (x + 1) * 2 + 1;
        where.set(key, [x + 0.5, y + 0.5 + (EDGE - a) / (b - a)]);
        return key;
    };
    for (let y = -1; y < height; y++) {
        for (let x = -1; x < width; x++) {
            const corners = [at(x, y), at(x + 1, y), at(x + 1, y + 1), at(x, y + 1)];
            const inked = corners.map(value => value > EDGE);
            const sides = [
                () => across(x, y),
                () => down(x + 1, y),
                () => across(x, y + 1),
                () => down(x, y)
            ];
            // Going round the cell, the outline comes in where ink starts and leaves where it
            // ends. Taking the next end keeps two inked corners that only touch apart.
            for (let i = 0; i < 4; i++) {
                if (inked[i] || !inked[(i + 1) % 4]) continue;
                let end = (i + 1) % 4;
                while (inked[(end + 1) % 4]) end = (end + 1) % 4;
                const [from, to] = [sides[i]?.(), sides[end]?.()];
                if (from !== undefined && to !== undefined) next.set(from, to);
            }
        }
    }
    const found: Point[][] = [];
    for (let start = next.keys().next().value; start !== undefined;) {
        const outline: Point[] = [];
        for (let key: number | undefined = start; key !== undefined;) {
            const point = where.get(key);
            if (point) outline.push(point);
            const after = next.get(key);
            next.delete(key);
            key = after;
        }
        found.push(outline);
        start = next.keys().next().value;
    }
    return found;
}

/** Whether a point is inside a closed outline. */
export function isInside([x, y]: Point, outline: Point[]): boolean {
    let inside = false;
    let [px, py] = outline.at(-1) ?? [0, 0];
    for (const [qx, qy] of outline) {
        if (qy > y !== py > y && x < ((px - qx) * (y - qy)) / (py - qy) + qx) inside = !inside;
        [px, py] = [qx, qy];
    }
    return inside;
}
