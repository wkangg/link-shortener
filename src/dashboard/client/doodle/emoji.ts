import fontUrl from '@fontsource-variable/noto-emoji/files/noto-emoji-emoji-wght-normal.woff2';

import { type Art, artOf, getArt, keepArt, plain } from './art.ts';
import { charsOf, isEmoji } from './glyphs.ts';
import { outlines } from './trace.ts';

const FAMILY = 'Noto Emoji Variable';
/** Pixels each emoji is traced at. */
const SIDE = 160;
const FONT_SIZE = 120;

let font: Promise<FontFace> | null = null;

/** About 1 MB, so it loads only once emoji are needed. */
async function loadFont(): Promise<void> {
    font ??= new FontFace(FAMILY, `url(${fontUrl}) format('woff2')`, { weight: '300 700' }).load();
    try {
        document.fonts.add(await font);
    } catch (error) {
        // Tries again with the next drawing.
        font = null;
        throw error;
    }
}

function trace(ctx: CanvasRenderingContext2D, char: string): Art | null {
    ctx.clearRect(0, 0, SIDE, SIDE);
    ctx.fillText(char, SIDE / 2, SIDE / 2);
    const { data } = ctx.getImageData(0, 0, SIDE, SIDE);
    const ink = new Uint8Array(SIDE * SIDE);
    for (let i = 0; i < ink.length; i++) {
        const [red = 0, green = 0, blue = 0, alpha = 0] = data.subarray(i * 4, i * 4 + 4);
        // This font is black, so color means the system's emoji font stood in for it.
        if (alpha > 200 && red + green + blue > 60) return null;
        ink[i] = alpha;
    }
    return artOf(char, outlines({ width: SIDE, height: SIDE, ink }));
}

/**
 * Gets the emoji in `text` ready to draw. One the font lacks is reported by `undrawable`.
 * Returns whether the font loaded, if it was needed.
 */
export async function loadEmoji(text: string): Promise<boolean> {
    const chars = charsOf(text).filter(char => isEmoji(char) && getArt(char) === undefined);
    if (chars.length === 0) return true;
    const canvas = document.createElement('canvas');
    canvas.width = SIDE;
    canvas.height = SIDE;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    try {
        await loadFont();
    } catch {
        return false;
    }
    if (!ctx) return false;
    ctx.font = `500 ${FONT_SIZE}px "${FAMILY}"`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const char of new Set(chars)) keepArt(char, trace(ctx, plain(char)));
    return true;
}
