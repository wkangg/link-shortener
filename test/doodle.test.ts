import { describe, expect, test } from 'bun:test';

import jsQR from 'jsqr';
import { encode } from 'uqr';

import { type Doodle, doodles, doodleSvg } from '../src/dashboard/client/doodle/draw.ts';
import { undrawable } from '../src/dashboard/client/doodle/glyphs.ts';
import type { DoodleOptions } from '../src/dashboard/client/doodle/layout.ts';
import { type Ecc, OpenCode } from '../src/dashboard/client/doodle/matrix.ts';
import { DEFAULT_DOODLE } from '../src/dashboard/client/doodle/saved.ts';

const LINK = 'https://example.com/hello?qr';

function draw(options: Partial<DoodleOptions> = {}, link = LINK): Doodle {
    const doodle = [...doodles(link, { ...DEFAULT_DOODLE, ...options })].at(-1);
    if (!doodle) throw new Error('Nothing drawn');
    return doodle;
}

const BORDER = 4;

/** A black and white bitmap of a code, quiet zone included, for a real decoder to read. */
class Bitmap {
    private readonly side: number;
    private readonly pixels: Uint8ClampedArray;

    constructor(
        size: number,
        private readonly scale: number
    ) {
        this.side = (size + BORDER * 2) * scale;
        this.pixels = new Uint8ClampedArray(this.side ** 2 * 4).fill(255);
    }

    /** Fills the pixels whose middles are within `reach` of a point, all in modules. */
    fill(
        x: number,
        y: number,
        reach: number,
        { dark = true, round = false }: { dark?: boolean; round?: boolean } = {}
    ) {
        const { side, scale, pixels } = this;
        const [cx, cy, r] = [(x + BORDER) * scale, (y + BORDER) * scale, reach * scale];
        for (let py = Math.floor(cy - r); py <= cy + r; py++) {
            for (let px = Math.floor(cx - r); px <= cx + r; px++) {
                const [dx, dy] = [Math.abs(px + 0.5 - cx), Math.abs(py + 0.5 - cy)];
                if ((round ? Math.hypot(dx, dy) : Math.max(dx, dy)) >= r) continue;
                pixels.fill(dark ? 0 : 255, (py * side + px) * 4, (py * side + px) * 4 + 3);
            }
        }
    }

    decode(): string | undefined {
        return jsQR(this.pixels, this.side, this.side)?.data;
    }
}

function read(doodle: Doodle): string | undefined {
    const bitmap = new Bitmap(doodle.size, 8);
    for (const { x, y, size } of doodle.squares) {
        const middle = size / 2;
        bitmap.fill(x + middle, y + middle, middle);
        bitmap.fill(x + middle, y + middle, middle - 1, { dark: false });
        bitmap.fill(x + middle, y + middle, middle - 2);
    }
    for (const { points, width } of doodle.lines) {
        points.forEach(([x, y], i) => {
            const [nx, ny] = points[i + 1] ?? [x, y];
            for (let t = 0; t < 1; t += 0.2) {
                bitmap.fill(x + (nx - x) * t, y + (ny - y) * t, width / 2, { round: true });
            }
        });
    }
    for (const [x, y] of doodle.gaps) bitmap.fill(x, y, 0.28, { dark: false, round: true });
    return bitmap.decode();
}

/** Counts drawn letters: an l is one stroke, and only star marks use a thinner pen. */
function countLetters(options: Partial<DoodleOptions>): number {
    const quiet = { underline: false, symbolAmount: 0, marks: ['star' as const] };
    const { lines } = draw({ ...quiet, ...options });
    return lines.filter(({ width }) => width === DEFAULT_DOODLE.pen).length;
}

describe('open QR code', () => {
    test.each<[number, Ecc]>([
        [2, 'L'],
        [6, 'M'],
        [7, 'Q'],
        [10, 'H'],
        [14, 'L'],
        [20, 'M']
    ])('reads the same whatever the padding, at version %i-%s', (version, ecc) => {
        for (let mask = 0; mask < 8; mask++) {
            const code = new OpenCode('https://a.co/b', version, ecc, mask);
            const { size } = code;
            for (let i = 0; i < size * size; i++) code.set((i * 7) % (size * size), i % 3 ? 0 : 1);
            expect(code.value.some((_, module) => code.isFree(module))).toBe(false);
            const bitmap = new Bitmap(size, 4);
            code.value.forEach((dark, i) => {
                if (dark) bitmap.fill((i % size) + 0.5, Math.floor(i / size) + 0.5, 0.5);
            });
            expect(bitmap.decode()).toBe('https://a.co/b');
        }
    });

    test('is a code uqr would make when the padding is the usual one', () => {
        const [version, mask, text] = [3, 2, 'https://a.co/b'];
        const usual = encode(text, {
            ecc: 'L',
            boostEcc: false,
            minVersion: version,
            maxVersion: version,
            maskPattern: mask,
            border: 0
        });
        const code = new OpenCode(text, version, 'L', mask);
        const dark = usual.data.flat().map(Number);
        for (const [module, value] of dark.entries()) expect(code.set(module, value)).toBe(true);
        expect([...code.value]).toEqual(dark);
    });
});

describe('handwritten QR code', () => {
    test.each<[string, Partial<DoodleOptions>]>([
        ['the defaults', {}],
        ['no words or symbols', { text: '', symbolAmount: 0, marks: [] }],
        ['only symbols', { text: '', symbolAmount: 100 }],
        ['every mark', { marks: ['line', 'dot', 'dash', 'star', 'heart', 'plus', 'cross'] }],
        ['the thinnest pen, neatest letters', { pen: 0.35, reliability: 0 }],
        ['the thickest pen', { pen: 0.7, messiness: 100 }],
        ['high error correction', { ecc: 'H' }],
        ['small mixed-case text', { textSize: 40, letterCase: 'mixed', version: 9 }],
        ['one very long word', { text: 'supercalifragilisticexpialidocious' }]
    ])('scans with %s', (_, options) => {
        expect(read(draw(options))).toBe(LINK);
    });

    test('scans with a long link', () => {
        const link = `https://example.com/${'long-slug-'.repeat(20)}?qr`;
        expect(read(draw({}, link))).toBe(link);
    });

    test('refuses a link too long for the largest code', () => {
        expect(() => draw({}, `https://example.com/${'x'.repeat(2000)}`)).toThrow('too long');
    });

    test('draws the same thing for the same seed', () => {
        expect(draw({ seed: 5 })).toEqual(draw({ seed: 5 }));
        expect(draw({ seed: 5 })).not.toEqual(draw({ seed: 6 }));
    });

    test('writes each word once', () => {
        expect(countLetters({ text: 'l' })).toBe(1);
        expect(countLetters({ text: 'l l l' })).toBe(3);
    });

    test('fills the gaps with typed symbols, as many as asked for', () => {
        const [none = 0, some = 0, many = 0] = [0, 20, 100].map(symbolAmount =>
            countLetters({ text: '', symbols: [], typedSymbols: 'l', symbolAmount })
        );
        expect(none).toBe(0);
        expect(some).toBeGreaterThan(0);
        expect(many).toBeGreaterThan(some);
    });

    test('says which words had no room', () => {
        const text = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
        const { dropped } = draw({ text, version: 4 });
        expect(dropped.length).toBeGreaterThan(0);
        expect(text.endsWith(dropped.join(' '))).toBe(true);
    });

    test('knows which characters it can write', () => {
        expect(undrawable('Héllo, Señor Über! 100% ^^ :3')).toEqual([]);
        expect(undrawable('hi 漢 👋🏽 漢')).toEqual(['漢', '👋🏽']);
    });

    test('puts the colors in the SVG', () => {
        const svg = doodleSvg(draw(), { border: 2, color: '#112233', background: '#ffeedd' });
        expect(svg).toContain('stroke="#112233"');
        expect(svg).toContain('fill="#ffeedd"');
        expect(svg).not.toContain('NaN');
    });
});
