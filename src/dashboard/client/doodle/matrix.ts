import { encode } from 'uqr';

export type Ecc = 'L' | 'M' | 'Q' | 'H';

export const MAX_DOODLE_VERSION = 20;

// ISO/IEC 18004 table 9, by version from 1: check bytes per block, then blocks.
const CHECK_BYTES: Record<Ecc, number[]> = {
    L: [7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28],
    M: [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26],
    Q: [13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30],
    H: [17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28]
};
const BLOCKS: Record<Ecc, number[]> = {
    L: [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8],
    M: [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16],
    Q: [1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20],
    H: [1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25]
};

const MASKS: ((x: number, y: number) => boolean)[] = [
    (x, y) => (x + y) % 2 === 0,
    (_, y) => y % 2 === 0,
    x => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
];

function multiply(a: number, b: number): number {
    let product = 0;
    for (let i = 7; i >= 0; i--) {
        product = (product << 1) ^ ((product >>> 7) * 0x11d);
        product ^= ((b >>> i) & 1) * a;
    }
    return product;
}

/** The Reed-Solomon generator polynomial, without its leading 1. */
function generator(degree: number): number[] {
    const result = Array.from({ length: degree }, (_, i): number => (i === degree - 1 ? 1 : 0));
    let root = 1;
    for (let i = 0; i < degree; i++) {
        for (let j = 0; j < degree; j++) {
            result[j] = multiply(result[j] ?? 0, root) ^ (result[j + 1] ?? 0);
        }
        root = multiply(root, 2);
    }
    return result;
}

/** Bits a scanner reads: byte mode, length, the text, then the terminator that ends it. */
function messageBits(text: string, version: number): number[] {
    const bytes = new TextEncoder().encode(text);
    const bits: number[] = [];
    const push = (value: number, length: number) => {
        for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
    };
    push(4, 4);
    push(bytes.length, version < 10 ? 8 : 16);
    for (const byte of bytes) push(byte, 8);
    push(0, 4);
    return bits;
}

interface Block {
    /** Module index of each row. */
    modules: number[];
    /** One row per module: which free bits it's the XOR of. */
    rows: Uint32Array;
    words: number;
}

/**
 * A QR code whose padding is still undecided. Scanners stop at the terminator, so every bit
 * after it is free, and each module is the XOR of some free bits. `set` uses one up to make
 * a module dark or light, until every module left follows from the ones already set.
 */
export class OpenCode {
    readonly size: number;
    /** 1 is dark. Final only once `isFree` is false. */
    readonly value: Uint8Array;
    /** uqr's module types: 0 is data, 2 a finder (separator included), 4 an alignment square. */
    readonly types: Uint8Array;
    /** Codeword of each module, or -1 outside the data. */
    readonly codeword: Int16Array;
    readonly codewordBlock: number[] = [];
    /** Wrong codewords a scanner can repair in each block. */
    readonly repairable: number;
    private readonly blocks: Block[] = [];
    private readonly rowOf: Int32Array;

    constructor(text: string, version: number, ecc: Ecc, mask: number) {
        const base = encode(' ', {
            ecc,
            minVersion: version,
            maxVersion: version,
            boostEcc: false,
            maskPattern: mask,
            border: 0
        });
        const size = base.size;
        this.size = size;
        this.value = Uint8Array.from(base.data.flat(), Number);
        this.types = Uint8Array.from(base.types.flat());
        this.codeword = new Int16Array(size * size).fill(-1);
        this.rowOf = new Int32Array(size * size).fill(-1);

        const invert = MASKS[mask];
        if (!invert) throw new RangeError('No such mask');
        const path = this.dataPath();
        const total = path.length >>> 3;
        const checkBytes = CHECK_BYTES[ecc][version - 1] ?? 0;
        const blockCount = BLOCKS[ecc][version - 1] ?? 1;
        this.repairable = checkBytes >>> 1;
        const shortData = Math.floor(total / blockCount) - checkBytes;
        const firstLong = blockCount - (total % blockCount);
        const message = messageBits(text, version);
        // Leaves out the terminator: it may be cut short when the data fills the code.
        if (message.length - 4 > (total - checkBytes * blockCount) * 8) {
            throw new RangeError('The link is too long for this code size');
        }

        // Codewords in the order they're drawn: byte 0 of every block, byte 1, and so on.
        const order: { block: number; byte: number }[] = [];
        for (let byte = 0; byte <= shortData; byte++) {
            for (let block = 0; block < blockCount; block++) {
                if (byte < shortData || block >= firstLong) order.push({ block, byte });
            }
        }
        for (let check = 0; check < checkBytes; check++) {
            for (let block = 0; block < blockCount; block++) {
                order.push({ block, byte: shortData + (block >= firstLong ? 1 : 0) + check });
            }
        }

        const divisor = generator(checkBytes);
        let offset = 0;
        for (let b = 0; b < blockCount; b++) {
            const dataBytes = shortData + (b >= firstLong ? 1 : 0);
            this.addBlock(b, dataBytes, message.slice(offset, offset + dataBytes * 8), divisor, {
                path,
                order,
                invert
            });
            offset += dataBytes * 8;
        }
        // The few modules after the last codeword are zeros before masking.
        for (const module of path.slice(total * 8)) {
            this.value[module] = Number(invert(module % size, Math.floor(module / size)));
        }
    }

    /** A copy to try something on. */
    clone(): OpenCode {
        const copy = Object.create(OpenCode.prototype) as {
            -readonly [K in keyof OpenCode]: OpenCode[K];
        };
        Object.assign(copy, this, {
            value: new Uint8Array(this.value),
            blocks: this.blocks.map(block => ({ ...block, rows: new Uint32Array(block.rows) }))
        });
        return copy as OpenCode;
    }

    isFree(module: number): boolean {
        const row = this.rowOf[module] ?? -1;
        const block = this.blockOf(module);
        if (row < 0 || !block) return false;
        const { rows, words } = block;
        for (let w = row * words; w < (row + 1) * words; w++) if (rows[w]) return true;
        return false;
    }

    /** Makes a module dark (1) or light (0) if it's still free. Returns whether it is that now. */
    set(module: number, want: number): boolean {
        const block = this.blockOf(module);
        if (!block || !this.isFree(module)) return this.value[module] === want;
        const { modules, rows, words } = block;
        const start = (this.rowOf[module] ?? 0) * words;
        const pivot = rows.slice(start, start + words);
        const word = pivot.findIndex(bits => bits !== 0);
        const lead = pivot[word] ?? 0;
        const bit = lead & -lead;
        const flip = (this.value[module] ?? 0) ^ want;
        modules.forEach((other, r) => {
            if (!((rows[r * words + word] ?? 0) & bit)) return;
            for (let w = word; w < words; w++) {
                rows[r * words + w] = (rows[r * words + w] ?? 0) ^ (pivot[w] ?? 0);
            }
            this.value[other] = (this.value[other] ?? 0) ^ flip;
        });
        return true;
    }

    private blockOf(module: number): Block | undefined {
        return this.blocks[this.codewordBlock[this.codeword[module] ?? -1] ?? -1];
    }

    /** Data modules in the zigzag order their bits are drawn in. */
    private dataPath(): number[] {
        const { size } = this;
        const path: number[] = [];
        for (let right = size - 1; right >= 1; right -= 2) {
            if (right === 6) right = 5;
            for (let step = 0; step < size; step++) {
                const y = ((right + 1) & 2) === 0 ? size - 1 - step : step;
                for (const x of [right, right - 1]) {
                    if (!this.types[y * size + x]) path.push(y * size + x);
                }
            }
        }
        return path;
    }

    private addBlock(
        block: number,
        dataBytes: number,
        known: number[],
        divisor: number[],
        layout: {
            path: number[];
            order: { block: number; byte: number }[];
            invert: (x: number, y: number) => boolean;
        }
    ) {
        const { size } = this;
        const words = Math.ceil((dataBytes * 8) / 32);
        const byteRow = new Int32Array(dataBytes + divisor.length).fill(-1);
        const modules: number[] = [];
        layout.order.forEach((entry, codeword) => {
            if (entry.block !== block) return;
            this.codewordBlock[codeword] = block;
            byteRow[entry.byte] = modules.length;
            for (const module of layout.path.slice(codeword * 8, codeword * 8 + 8)) {
                this.codeword[module] = codeword;
                this.rowOf[module] = modules.length;
                this.value[module] = Number(
                    layout.invert(module % size, Math.floor(module / size))
                );
                modules.push(module);
            }
        });
        const rows = new Uint32Array(modules.length * words);

        // Adds data bit `bit` to a row: as itself while free, or as its value when known.
        const add = (row: number, bit: number) => {
            const module = modules[row] ?? 0;
            const word = row * words + (bit >>> 5);
            if (bit >= known.length) rows[word] = (rows[word] ?? 0) ^ (1 << (bit & 31));
            else this.value[module] = (this.value[module] ?? 0) ^ (known[bit] ?? 0);
        };
        // What x^n leaves over the generator, from the last data byte back to the first.
        let remainder = divisor;
        for (let byte = dataBytes - 1; byte >= 0; byte--) {
            for (let i = 0; i < 8; i++) {
                const bit = byte * 8 + i;
                add((byteRow[byte] ?? 0) + i, bit);
                remainder.forEach((factor, check) => {
                    const product = multiply(factor, 0x80 >>> i);
                    for (let j = 0; j < 8; j++) {
                        if (product & (0x80 >>> j)) add((byteRow[dataBytes + check] ?? 0) + j, bit);
                    }
                });
            }
            const [lead = 0, ...rest] = remainder;
            remainder = divisor.map((factor, i) => multiply(factor, lead) ^ (rest[i] ?? 0));
        }
        this.blocks.push({ modules, rows, words });
    }
}

/** The smallest version that holds the text, or null when even the largest doesn't. */
export function smallestVersion(text: string, ecc: Ecc): number | null {
    try {
        return encode(text, { ecc, boostEcc: false, maxVersion: MAX_DOODLE_VERSION }).version;
    } catch {
        return null;
    }
}
