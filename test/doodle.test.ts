import { describe, expect, test } from 'bun:test';

import jsQR from 'jsqr';
import { encode } from 'uqr';

import { artOf, inkAt, keepArt, stampOutlines } from '../src/dashboard/client/doodle/art.ts';
import {
    bentLetters,
    type Doodle,
    doodles,
    doodleSvg,
    squiggleWidth
} from '../src/dashboard/client/doodle/draw.ts';
import { fitLetters } from '../src/dashboard/client/doodle/fit.ts';
import { isEmoji, SYMBOL_NAMES, undrawable } from '../src/dashboard/client/doodle/glyphs.ts';
import type { DoodleOptions } from '../src/dashboard/client/doodle/layout.ts';
import { drawnLink } from '../src/dashboard/client/doodle/link.ts';
import { type Ecc, OpenCode } from '../src/dashboard/client/doodle/matrix.ts';
import { DEFAULT_DOODLE } from '../src/dashboard/client/doodle/saved.ts';
import { waves } from '../src/dashboard/client/doodle/squiggles.ts';
import { isInside, outlines, type Point } from '../src/dashboard/client/doodle/trace.ts';

const LINK = 'https://example.com/hello?qr';

const ring = (radius: number, corners = 40) =>
    Array.from({ length: corners }, (_, i): Point => {
        const angle = (i * 2 * Math.PI) / corners;
        return [radius * Math.sin(angle), -radius * Math.cos(angle)];
    });
// The font needs a browser, so these stand in for its emoji: disks, rings and polygons.
['⭐', '🍕', '🔥', '🐱', '🍎', '❤'].forEach((char, i) => {
    const outer = ring(10, [40, 3, 4, 6][i % 4]);
    keepArt(char, artOf(char, i % 3 === 0 ? [outer, ring(6)] : [outer]));
});

function draw(options: Partial<DoodleOptions> = {}, link = LINK): Doodle {
    const steps = doodles(link, { ...DEFAULT_DOODLE, ...options });
    for (;;) {
        const step = steps.next();
        if (step.done) return step.value;
    }
}

const BORDER = 4;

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

    fillInside(shapes: Point[][]) {
        const { side, scale, pixels } = this;
        const [xs, ys] = [shapes.flat().map(([x]) => x), shapes.flat().map(([, y]) => y)];
        const first = (values: number[]) => Math.floor((Math.min(...values) + BORDER) * scale);
        const last = (values: number[]) => (Math.max(...values) + BORDER) * scale;
        for (let py = first(ys); py <= last(ys); py++) {
            for (let px = first(xs); px <= last(xs); px++) {
                const at: Point = [(px + 0.5) / scale - BORDER, (py + 0.5) / scale - BORDER];
                if (shapes.filter(shape => isInside(at, shape)).length % 2 === 0) continue;
                pixels.fill(0, (py * side + px) * 4, (py * side + px) * 4 + 3);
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
    for (const stamp of doodle.stamps) bitmap.fillInside(stampOutlines(stamp));
    const strokes = [
        ...doodle.lines.map(points => ({ points, width: doodle.pen })),
        ...doodle.squiggles.map(points => ({ points, width: squiggleWidth(doodle.pen) }))
    ];
    for (const { points, width } of strokes) {
        points.forEach(([x, y], i) => {
            const [nx, ny] = points[i + 1] ?? [x, y];
            for (let t = 0; t < 1; t += 0.2) {
                bitmap.fill(x + (nx - x) * t, y + (ny - y) * t, width / 2, { round: true });
            }
        });
    }
    for (const [x, y] of doodle.gaps) bitmap.fill(x, y, 0.26, { dark: false, round: true });
    for (const [x, y] of doodle.dots) bitmap.fill(x, y, 0.36, { round: true });
    return bitmap.decode();
}

function countLetters(options: Partial<DoodleOptions>): number {
    return draw({ symbolAmount: 0, ...options }).lines.length;
}

const drawn = (options: Partial<DoodleOptions>) =>
    new Set(draw(options).stamps.map(({ art }) => art.char));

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

    test('settles on far fewer dark squares than light, and still reads', () => {
        const code = new OpenCode('https://a.co/b', 4, 'L', 0);
        const free = [...code.value.keys()].filter(module => code.isFree(module));
        const plain = code.clone();
        for (const module of free) plain.set(module, 0);
        code.settle(new Float32Array(code.value.length).fill(1), free);
        const dark = ({ value }: OpenCode) => free.filter(module => value[module]).length;
        expect(dark(code)).toBeLessThan(dark(plain) * 0.8);
        expect(free.some(module => code.isFree(module))).toBe(false);
        const bitmap = new Bitmap(code.size, 4);
        code.value.forEach((value, i) => {
            if (value) bitmap.fill((i % code.size) + 0.5, Math.floor(i / code.size) + 0.5, 0.5);
        });
        expect(bitmap.decode()).toBe('https://a.co/b');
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

describe('link in a handwritten QR code', () => {
    test.each([
        ['https://a.co/Hello-1', 'Hello-1', 'HTTPS://A.CO/HELLO-1+'],
        ['http://localhost:3200/', '', 'HTTP://LOCALHOST:3200/+'],
        // There's no compact underscore, and a path may tell capitals apart.
        ['https://a.co/my_link', 'my_link', 'https://a.co/my_link?qr'],
        ['https://a.co/go/hi', 'hi', 'https://a.co/go/hi?qr']
    ])('is in capitals if it can be: %s', (shortUrl, slug, link) => {
        expect(drawnLink(shortUrl, slug)).toBe(link);
    });
});

describe('handwritten QR code', () => {
    test.each<[string, Partial<DoodleOptions>]>([
        ['the defaults', {}],
        ['no words or symbols', { text: '', symbols: [] }],
        ['only symbols', { text: '', symbolAmount: 100 }],
        ['as many symbols as fit', { symbols: SYMBOL_NAMES, symbolAmount: 100 }],
        ['a single symbol', { symbols: ['heart'] }],
        ['plain dots', { symbols: [], leftovers: 'dots' }],
        ['emoji in the gaps', { typedSymbols: '🍕 🔥 :3' }],
        ['small drawings', { leftovers: 'drawings' }],
        ['small drawings and dots only', { symbolAmount: 0, leftovers: 'both' }],
        ['the thinnest pen, neatest letters', { pen: 0.5, reliability: 0 }],
        ['the thickest pen', { pen: 1, messiness: 100, underline: true }],
        ['high error correction', { ecc: 'H' }],
        [
            'small mixed-case text',
            { layout: 'block', textSize: 40, letterCase: 'mixed', version: 9 }
        ],
        ['one very long word', { text: 'supercalifragilisticexpialidocious' }]
    ])('scans with %s', (_, options) => {
        expect(read(draw(options))).toBe(LINK);
    });

    test.each([1, 2, 6])('scans with a long link, drawing %i', seed => {
        const link = `https://example.com/${'long-slug-'.repeat(20)}?qr`;
        expect(read(draw({ seed }, link))).toBe(link);
    });

    test.each(['Hi! You should check out my epic website', 'scan me!', 'PIZZA 🍕'])(
        'scans when "%s" fills the code, whole words or split',
        text => {
            const link = 'HTTPS://A.CO/+';
            for (const splitWords of [false, true]) {
                const doodle = draw({ text, splitWords }, link);
                expect(doodle.dropped).toEqual([]);
                expect(read(doodle)).toBe(link);
            }
        }
    );

    test.each(['scan me!', 'come say hi', 'Hi! You should scan this code'])(
        'fits "%s" on the smallest code, which still scans',
        text => {
            const link = 'HTTPS://WKA.NG/+';
            const doodle = draw({ text, version: 1 }, link);
            expect(doodle.size).toBe(21);
            expect(doodle.dropped).toEqual([]);
            expect(read(doodle)).toBe(link);
        }
    );

    test('takes a larger code when the link is too long for the smallest', () => {
        const doodle = draw({ text: 'hi', version: 1 });
        expect(doodle.size).toBeGreaterThan(21);
        expect(read(doodle)).toBe(LINK);
    });

    test.each<[string, Partial<DoodleOptions>]>([
        ['among the words', { text: 'scan me! 🍕', version: 1 }],
        ['in a small word', { text: 'scan me!', typedSymbols: 'hi❤️', seed: 2 }],
        ['that are many', { text: '🍕 🔥 🐱 🍎 ⭐ 🍕 🔥 🐱 🍎 ⭐' }]
    ])('leaves scanners enough error correction for emoji %s', (_, options) => {
        const link = 'HTTPS://WKA.NG/+';
        expect(read(draw(options, link))).toBe(link);
    });

    test.each<[string, Partial<DoodleOptions>]>([
        ['the default pen', {}],
        ['the thickest pen', { pen: 1 }],
        ['no extra room for scanning', { reliability: 0 }],
        ['capitals', { letterCase: 'upper' }]
    ])('cuts no holes in letters with %s', (_, options) => {
        for (const seed of [1, 2]) {
            const doodle = draw({ ...options, seed }, 'HTTPS://WKA.NG/PROJECT+');
            expect(doodle.gaps).toEqual([]);
            expect(read(doodle)).toBe('HTTPS://WKA.NG/PROJECT+');
        }
    });

    test('keeps every word when text is made smaller', () => {
        const words = { text: 'Visit my store', layout: 'block', symbolAmount: 0 } as const;
        for (const textSize of [90, 100]) {
            expect(countLetters({ ...words, textSize })).toBeGreaterThan(10);
        }
    });

    test('fills the code from edge to edge, unless words are kept together', () => {
        const text = 'Hi! You should check out my epic website';
        const share = (layout: DoodleOptions['layout']) => {
            const { lines, size } = draw({ text, layout, symbolAmount: 0 });
            const xs = lines.flat().map(([x]) => x);
            return (Math.max(...xs) - Math.min(...xs)) / size;
        };
        expect(share('fill')).toBeGreaterThan(0.9);
        expect(share('block')).toBeLessThan(0.75);
    });

    test('splitting a long word gives a smaller code', () => {
        const [whole, split] = [false, true].map(splitWords =>
            draw({ text: 'congratulations', splitWords })
        );
        expect(split?.size).toBeLessThan(whole?.size ?? 0);
        expect(split?.dropped).toEqual([]);
    });

    test('joins leftover squares into squiggles, for far fewer small drawings', () => {
        const [joined, apart] = [draw(), draw({ leftovers: 'drawings' })];
        expect(joined.squiggles.length).toBeGreaterThan(10);
        expect(apart.squiggles).toEqual([]);
        expect(joined.stamps.length).toBeLessThan(apart.stamps.length / 2);
    });

    test('refuses a link too long for the largest code', () => {
        expect(() => draw({}, `https://example.com/${'x'.repeat(2000)}`)).toThrow('too long');
    });

    test('uses only the chosen symbols, and no emoji but those typed', () => {
        keepArt('🦆', artOf('🦆', [ring(5)]));
        expect([...drawn({})].filter(char => isEmoji(char))).toEqual([]);
        // A small code may have no room for both.
        const used = drawn({ symbols: ['star', 'heart'], typedSymbols: '🦆' });
        expect(used.has('🦆')).toBe(true);
        expect(used.size).toBeGreaterThan(1);
        expect([...used].filter(char => !['star', 'heart', '🦆'].includes(char))).toEqual([]);
        expect(drawn({ leftovers: 'dots', symbolAmount: 0 }).size).toBe(0);
    });

    test('covers leftover squares with drawings, not dots', () => {
        for (const seed of [1, 2, 3]) expect(draw({ seed }).dots.length).toBeLessThan(10);
        expect(draw({ leftovers: 'dots' }).dots.length).toBeGreaterThan(50);
    });

    test('leaves emoji free of dots and gaps', () => {
        const { stamps, dots, gaps } = draw({ text: 'hello 🍕 🔥 🐱', typedSymbols: '🍎' });
        const emoji = stamps.filter(({ art }) => isEmoji(art.char));
        expect(emoji.length).toBeGreaterThan(3);
        for (const { x, y, size } of emoji) {
            for (const [px, py] of [...dots, ...gaps]) {
                expect(Math.hypot(px - x, py - y)).toBeGreaterThan(size * 0.4);
            }
        }
    });

    test('puts emoji among the words, each once', () => {
        const words = { text: 'pizza 🍕🔥 hi', symbols: [], leftovers: 'dots' as const };
        const doodle = draw(words);
        expect(doodle.stamps.map(({ art }) => art.char)).toEqual(['🍕', '🔥']);
        expect(read(doodle)).toBe(LINK);
    });

    test('keeps emoji off the quiet zone', () => {
        for (const seed of [1, 2, 3]) {
            const { stamps, size } = draw({ text: '🍕 🔥 ⭐ 🐱 🍎', messiness: 0, seed });
            const points = stamps.flatMap(stamp =>
                stampOutlines(stamp).flatMap(outline => outline.flat())
            );
            expect(Math.min(...points)).toBeGreaterThan(-0.5);
            expect(Math.max(...points)).toBeLessThan(size + 0.5);
        }
    });

    test('draws the same thing for the same seed', () => {
        expect(draw({ seed: 5 })).toEqual(draw({ seed: 5 }));
        expect(draw({ seed: 5 })).not.toEqual(draw({ seed: 6 }));
    });

    test('writes each word once', () => {
        expect(countLetters({ text: 'l' })).toBe(1);
        expect(countLetters({ text: 'l l l' })).toBe(3);
    });

    test.each(['lll.lll', 'lllllllllllllllllllll', 'congratulations!'])(
        'keeps %s on one line',
        text => {
            const { lines } = draw({ text, symbolAmount: 0, messiness: 0 });
            const middles = lines.map(
                line => line.reduce((sum, [, y]) => sum + y, 0) / line.length
            );
            expect(Math.max(...middles) - Math.min(...middles)).toBeLessThan(6);
        }
    );

    test('draws more large symbols when asked for more', () => {
        const large = [0, 20, 100].map(
            symbolAmount => draw({ text: '', leftovers: 'dots', symbolAmount }).lines.length
        );
        expect(large[0]).toBe(0);
        expect(large[1]).toBeGreaterThan(0);
        expect(large[2]).toBeGreaterThan(large[1] ?? 0);
    });

    test('writes typed words small, once each', () => {
        const words = { text: '', symbols: [], typedSymbols: 'l l', symbolAmount: 50 };
        expect(countLetters(words)).toBe(2);
    });

    test('says which words had no room', () => {
        const text = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
        const { dropped } = draw({ text, version: 4 });
        expect(dropped.length).toBeGreaterThan(0);
        expect(text.endsWith(dropped.join(' '))).toBe(true);
    });

    test('knows which characters it can write', () => {
        expect(undrawable('Héllo, Señor Über! 100% ^^ :3')).toEqual([]);
        expect(undrawable('hi 漢 漢')).toEqual(['漢']);
    });

    test('knows which emoji the font has, once it has looked', () => {
        expect(undrawable('👋🏽')).toEqual([]);
        keepArt('👋', null);
        expect(undrawable('👋🏽 ❤️')).toEqual(['👋🏽']);
        // Skin tones look the same in one color.
        keepArt('👋', artOf('👋', [ring(5)]));
        expect(undrawable('👋🏽')).toEqual([]);
    });

    test('puts the colors in the SVG', () => {
        const svg = doodleSvg(draw(), { border: 2, color: '#112233', background: '#ffeedd' });
        expect(svg).toContain('stroke="#112233"');
        expect(svg).toContain('fill="#ffeedd"');
        expect(svg).not.toContain('NaN');
    });

    test('marks the squares scanners read, only when asked', () => {
        const doodle = draw();
        const bitmap = new Bitmap(doodle.size, 8);
        for (const { x, y, size } of doodle.squares) {
            const middle = size / 2;
            bitmap.fill(x + middle, y + middle, middle);
            bitmap.fill(x + middle, y + middle, middle - 1, { dark: false });
            bitmap.fill(x + middle, y + middle, middle - 2);
        }
        for (const { middle, dark } of doodle.modules) if (dark) bitmap.fill(...middle, 0.5);
        expect(bitmap.decode()).toBe(LINK);

        const look = { border: 2, color: '#112233', background: '#ffeedd' };
        const marks = doodleSvg(doodle, { ...look, marks: true }).match(/h3v3h-3z/g);
        expect(marks).toHaveLength(doodle.modules.length);
        expect(doodleSvg(doodle, look)).not.toContain('h3v3h-3z');
    });
});

const paint = (isInk: (x: number, y: number) => boolean) => ({
    width: 60,
    height: 60,
    ink: Uint8Array.from({ length: 3600 }, (_, i) => (isInk(i % 60, Math.floor(i / 60)) ? 255 : 0))
});
const fromMiddle = (x: number, y: number) => Math.hypot(x - 29.5, y - 29.5);

describe('bent letters', () => {
    const letter: Point[][] = [
        [
            [0, 0],
            [0, 4]
        ],
        [
            [0, 2],
            [2, 2]
        ]
    ];
    const moved = (by: (point: Point) => Point) =>
        letter.map(stroke => stroke.map(point => by(point)));

    test('count from how far their parts move apart, not from moving as a whole', () => {
        const whole = moved(([x, y]) => [x + 0.4, y - 0.3]);
        expect(bentLetters([letter], whole, 4)[0]).toBeCloseTo(0);
        const warped = moved(([x, y]) => [x + (y > 2 ? 0.5 : -0.5), y]);
        expect(bentLetters([letter], warped, 4)[0]).toBeGreaterThan(0.1);
    });

    test('are told apart', () => {
        const bent = [...letter, ...moved(([x, y]) => [x + y / 4, y])];
        const [first, second] = bentLetters([letter, letter], bent, 4);
        expect(first).toBe(0);
        expect(second).toBeGreaterThan(0.05);
    });
});

const upright = (x: number): Point[] => Array.from({ length: 13 }, (_, i): Point => [x, 9 + i / 4]);

describe('fitted letters', () => {
    const size = 21;
    const page = {
        size,
        pen: 0.45,
        inside: 0.05,
        outside: 0.5,
        blocked: new Uint8Array(size * size)
    };

    test('move off light squares and onto dark ones', () => {
        const known = new Int8Array(size * size).fill(-1);
        for (const y of [9, 10, 11]) {
            known[y * size + 10] = 0;
            known[y * size + 11] = 1;
        }
        const { letters } = fitLetters([[upright(10.6)]], known, page, 3);
        for (const [x] of letters.flat().flat()) expect(Math.abs(x - 11.5)).toBeLessThan(0.35);
    });

    test('stay where they are when nothing is decided', () => {
        const known = new Int8Array(size * size).fill(-1);
        expect(fitLetters([[upright(10)]], known, page, 3)).toEqual({
            letters: [[upright(10)]],
            cost: 0
        });
    });
});

describe('waves', () => {
    const row = 5;
    const at = (...xs: number[]) => xs.map(x => row * 20 + x);

    test('swerve around one or two light squares, and stop at more', () => {
        const { strokes, covered } = waves(at(1, 3, 6, 10), [row], 20, () => false);
        expect(strokes).toHaveLength(1);
        expect([...covered]).toEqual(at(1, 3, 6));
        for (const light of [2, 4, 5]) {
            const nearest = Math.min(
                ...(strokes[0] ?? []).map(([x, y]) => Math.hypot(x - light - 0.5, y - row - 0.5))
            );
            expect(nearest).toBeGreaterThan(0.35);
        }
    });

    test('do not cross what is already drawn', () => {
        const { strokes } = waves(at(1, 3), [row], 20, module => module % 20 === 2);
        expect(strokes).toEqual([]);
    });
});

describe('emoji outlines', () => {
    test('follow both edges of a ring', () => {
        const found = outlines(paint((x, y) => Math.abs(fromMiddle(x, y) - 15) < 5));
        const radii = found.map(points => points.map(([x, y]) => Math.hypot(x - 30, y - 30)));
        expect(found).toHaveLength(2);
        for (const [i, radius] of [20, 10].entries()) {
            for (const r of radii[i] ?? []) expect(Math.abs(r - radius)).toBeLessThan(1);
        }
    });

    test('close where ink runs off the picture, and are none on a blank one', () => {
        expect(outlines(paint((x, y) => x < 10 && y < 10))).toHaveLength(1);
        expect(outlines(paint(() => false))).toEqual([]);
        expect(artOf('x', [])).toBeNull();
    });

    test('are white in their holes at full size, and filled when solid', () => {
        const art = artOf('🔘', [ring(10), ring(5)]);
        if (!art) throw new Error('No art');
        const stamp = { art, x: 5.5, y: 5.5, size: 10, turn: 0 };
        const ink = (solid: boolean, x: number) => inkAt({ ...stamp, solid }, x, 5, 60);
        expect(ink(false, 5)).toEqual({ ink: 0, touches: true });
        expect(ink(false, 1).ink).toBeCloseTo(1);
        expect(ink(true, 5).ink).toBeCloseTo(1);
        expect(ink(true, 12)).toEqual({ ink: 0, touches: false });
    });
});
