import { CAP, charsOf, isEmoji, widthOfWord } from './glyphs.ts';
import { capOf, letterGap, type Page, widestRun } from './page.ts';

interface Line {
    /** Which letters are on it. */
    from: number;
    to: number;
    /** Top of the capitals. */
    y: number;
    left: number;
    room: number;
    cap: number;
    /** Width of the words with ordinary letters and spaces. */
    width: number;
}

/** Widest that letters are stretched to fill a line. */
export const MAX_STRETCH = 1.25;
/** What breaking a word has to win back, in squares filled. */
const SPLIT_COST = 8;

export interface FilledLine extends Omit<Line, 'from' | 'to'> {
    words: string[];
}

interface Plan {
    score: number;
    line?: Line;
    next?: Plan;
    rows: number;
}

/** Whether any letter has a tail below the line, accented or not. */
export const hangs = (text: string) => /[gjpqy,;Q]/.test(text.normalize('NFD'));
/** Whether any capital has an accent, which goes above the line. */
export const rises = (text: string) => /\p{Lu}\p{M}/u.test(text.normalize('NFD'));
/** How far up those accents reach, in capitals. */
export const RISE = 0.3;
/** How far down those reach, in capitals. */
export const TAIL = 1.38;

/**
 * Fits words to the whole page, each line as large as its words allow. Lines are a whole number
 * of rows tall with a row left free below each, where a wave can cover what's dark.
 * Null when they don't all fit.
 */
export function fillPage(
    page: Page,
    words: string[],
    { smallest, tallest, split }: { smallest: number; tallest: number; split: boolean }
): { lines: FilledLine[]; score: number } | null {
    const { size, pen } = page;
    const letters = words.flatMap((word, index) =>
        charsOf(word)
            .map(char => ({ char, index, width: widthOfWord(char, 0) }))
            .filter(({ width }) => width > 0)
    );
    if (letters.length === 0) return null;
    const count = letters.length;
    const startsWord = (at: number) => letters[at]?.index !== letters[at - 1]?.index;
    // A line can end here: between words, or with two letters or more on both sides.
    const canEnd = (at: number) =>
        at === count ||
        startsWord(at) ||
        (split && [at - 1, at + 1].every(near => near < count && !startsWord(near)));
    const depth = letters.some(({ char }) => isEmoji(char)) ? 1.09 : 1;

    const runs = new Map<number, [number, number]>();
    const runAt = (top: number, rows: number) => {
        const key = top * 100 + rows;
        let run = runs.get(key);
        if (!run) {
            run = widestRun(page, top, Math.min(size, top + rows * depth));
            runs.set(key, run);
        }
        return run;
    };

    const plans = new Map<number, Plan | null>();
    const plan = (from: number, top: number): Plan | null => {
        if (from === count) return { score: 0, rows: top - 1 };
        const key = from * 1000 + top;
        const known = plans.get(key);
        if (known !== undefined) return known;
        let best: Plan | null = null;
        const consider = (option: Plan) => {
            if (!best || option.score > best.score) best = option;
        };
        // Below what's in the way, such as a corner square.
        const lower = top + 1 < size ? plan(from, top + 1) : null;
        if (lower) consider({ ...lower });
        for (let rows = smallest; rows <= tallest && top + rows * depth <= size; rows++) {
            let [start, end] = runAt(top, rows);
            let left = start + 0.5;
            let room = end - 0.5 - left;
            const cap = capOf(rows, pen);
            const scale = cap / CAP;
            let width = 0;
            for (let to = from + 1; to <= count; to++) {
                const letter = letters[to - 1];
                if (!letter) break;
                width += letter.width * scale;
                if (to - 1 > from) {
                    width += letterGap(pen, scale) * scale;
                    if (startsWord(to - 1)) width += 2.4 * scale;
                }
                const above = rises(letter.char) ? Math.ceil(cap * RISE) : 0;
                const below = hangs(letter.char) ? Math.ceil(rows * (TAIL - 1)) : 0;
                if (above > 0 || below > 0) {
                    if (top < above || (below > 0 && top + pen + cap * TAIL > size)) break;
                    // A tail that touches a corner square can keep the code from being found.
                    const [low, high] = runAt(top - above, above + rows + below);
                    [start, end] = [Math.max(start, low), Math.min(end, high)];
                    left = start + 0.5;
                    room = end - 0.5 - left;
                }
                if (width > room) break;
                if (!canEnd(to)) continue;
                const rest = plan(to, top + rows + 1);
                if (!rest) continue;
                const filled = Math.min(room, width * MAX_STRETCH) * rows;
                const broken = to < count && !startsWord(to) ? SPLIT_COST : 0;
                consider({
                    score: filled - broken + rest.score,
                    line: { from, to, y: top + pen / 2, left, room, cap, width },
                    next: rest,
                    rows: rest.rows
                });
            }
        }
        plans.set(key, best);
        return best;
    };

    const found = plan(0, 0);
    if (!found) return null;
    const lines: FilledLine[] = [];
    for (let step: Plan | undefined = found; step; step = step.next) {
        if (!step.line) continue;
        const { from, to, ...line } = step.line;
        const pieces = new Map<number, string>();
        for (const { char, index } of letters.slice(from, to)) {
            pieces.set(index, (pieces.get(index) ?? '') + char);
        }
        lines.push({ ...line, words: [...pieces.values()] });
    }
    return { lines, score: found.score / (size * size) };
}
