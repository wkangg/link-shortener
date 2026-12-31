import { isInside, type Point, simplify } from './trace.ts';

/** Drawn filled in at any size: the font only outlines them. */
const FILLED = /[❤♥♡🖤🤍🤎💙💚💛🧡💜🩷🩵🩶⭐🌟✨⚡☁🌙🎵]/u;

const GRID = 64;

interface Shape {
    outlines: Point[][];
    grid: Uint8Array;
}

/** An emoji, centered on 0,0 with its longer side 1. */
export interface Art {
    char: string;
    full: Shape;
    solid: Shape;
}

function shapeOf(outlines: Point[][]): Shape {
    const grid = new Uint8Array(GRID * GRID);
    for (let y = 0; y < GRID; y++) {
        // Even-odd like `isInside`, but a row at a time: each edge flips all that's left of it.
        const middle = (y + 0.5) / GRID - 0.5;
        for (const outline of outlines) {
            let [px, py] = outline.at(-1) ?? [0, 0];
            for (const [qx, qy] of outline) {
                if (qy > middle !== py > middle) {
                    const edge = ((px - qx) * (middle - qy)) / (py - qy) + qx;
                    for (let x = 0; x < GRID && (x + 0.5) / GRID - 0.5 < edge; x++) {
                        grid[y * GRID + x] = (grid[y * GRID + x] ?? 0) ^ 1;
                    }
                }
                [px, py] = [qx, qy];
            }
        }
    }
    return { outlines, grid };
}

const range = (values: number[]) => {
    const [low, high] = [Math.min(...values), Math.max(...values)];
    return { middle: (low + high) / 2, length: high - low };
};

export function artOf(char: string, outlines: Point[][]): Art | null {
    const points = outlines.flat();
    if (points.length === 0) return null;
    const [wide, tall] = [range(points.map(([x]) => x)), range(points.map(([, y]) => y))];
    const scale = 1 / Math.max(wide.length, tall.length);
    const sized = outlines.map(outline =>
        simplify(
            outline.map(([x, y]): Point => [(x - wide.middle) * scale, (y - tall.middle) * scale]),
            0.002
        )
    );
    const outer = sized.filter(
        outline => !sized.some(other => other !== outline && isInside(outline[0] ?? [9, 9], other))
    );
    const solid = shapeOf(outer);
    return { char, full: FILLED.test(char) ? solid : shapeOf(sized), solid };
}

/** Emoji looked for so far, null for those the font doesn't have. */
const known = new Map<string, Art | null>();

/** Without what the drawing can't show: skin tone, and the mark that asks for color. */
export const plain = (char: string) => char.replaceAll(/\p{Emoji_Modifier}|\uFE0F/gu, '');

export const keepArt = (char: string, art: Art | null) => known.set(plain(char), art);
export const getArt = (char: string) => known.get(plain(char));

/** Where and how an emoji is drawn: its middle, longer side in modules, and turn in radians. */
export interface Stamp {
    art: Art;
    solid: boolean;
    x: number;
    y: number;
    size: number;
    turn: number;
}

// Where in a square to look for ink. Scanners go by its middle more than by its edges.
const SPOTS = [-0.4, -0.27, -0.13, 0, 0.13, 0.27, 0.4].flatMap((dy, _, steps) =>
    steps.map(dx => ({ dx, dy, weight: Math.exp(-(dx * dx + dy * dy) / 0.045) }))
);
const TOTAL = SPOTS.reduce((sum, { weight }) => sum + weight, 0);
const SPOT_X = Float64Array.from(SPOTS, ({ dx }) => dx);
const SPOT_Y = Float64Array.from(SPOTS, ({ dy }) => dy);
const SPOT_INK = Float64Array.from(SPOTS, ({ weight }) => weight / TOTAL);
/** Ink above DARK reads as dark and below LIGHT as light; between, it could be either. */
export const DARK = 0.72;
export const LIGHT = 0.25;

/**
 * How dark a module comes out, 0 to 1, and whether the emoji, holes included, reaches into it
 * at all. One that blur could turn from dark to light or back is in between; the higher
 * `reliability` (0 to 100), the less blur that takes.
 */
export function inkAt(
    { art, solid, x, y, size, turn }: Stamp,
    mx: number,
    my: number,
    reliability: number
): { ink: number; touches: boolean } {
    const [cos, sin] = [Math.cos(turn) / size, Math.sin(turn) / size];
    const outer = art.solid.grid;
    const { grid } = solid ? art.solid : art.full;
    let [ink, covered] = [0, 0];
    let touches = false;
    for (let i = 0; i < SPOT_INK.length; i++) {
        const px = mx + 0.5 + (SPOT_X[i] ?? 0) - x;
        const py = my + 0.5 + (SPOT_Y[i] ?? 0) - y;
        const gx = Math.floor((px * cos + py * sin + 0.5) * GRID);
        const gy = Math.floor((py * cos - px * sin + 0.5) * GRID);
        if (gx < 0 || gy < 0 || gx >= GRID || gy >= GRID) continue;
        const at = gy * GRID + gx;
        touches ||= outer[at] === 1;
        if (!grid[at]) continue;
        ink += SPOT_INK[i] ?? 0;
        covered += 1 / SPOTS.length;
    }
    if (ink > DARK && covered < reliability * 0.01) ink = DARK;
    if (ink < LIGHT && covered > 0.75 - reliability * 0.005) ink = LIGHT;
    return { ink, touches };
}

/** The outlines to draw, in modules. Fill them even-odd. */
export function stampOutlines({ art, solid, x, y, size, turn }: Stamp): Point[][] {
    const [cos, sin] = [Math.cos(turn) * size, Math.sin(turn) * size];
    return (solid ? art.solid : art.full).outlines
        .map(outline => simplify(outline, 0.015 / size))
        .filter(outline => outline.length > 2)
        .map(outline =>
            outline.map(([px, py]): Point => [x + px * cos - py * sin, y + px * sin + py * cos])
        );
}
