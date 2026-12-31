export interface Page {
    size: number;
    /** How close to the middle of a dark module a line should pass. */
    inside: number;
    /** How far a line should stay from the middle of a light module. */
    outside: number;
    blocked: Uint8Array;
    pen: number;
}

/** The widest run of columns free over some rows. */
export function widestRun(page: Page, top: number, bottom: number): [left: number, right: number] {
    const { size, blocked } = page;
    let best: [number, number] = [0, 0];
    let start = 0;
    for (let x = 0; x <= size; x++) {
        let free = x < size;
        for (let y = Math.max(0, Math.floor(top)); free && y < Math.min(size, bottom); y++) {
            if (blocked[y * size + x]) free = false;
        }
        if (free) continue;
        if (x - start > best[1] - best[0]) best = [start, x];
        start = x + 1;
    }
    return best;
}

export const letterGap = (pen: number, scale: number) => 1 + pen / scale;

/** Height of a capital on a line that takes up some rows. */
export const capOf = (rows: number, pen: number) => rows - 0.15 - pen / 2;
