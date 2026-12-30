const utf8 = new TextDecoder('utf-8', { fatal: true });
const ASCII_END = 128;
const LATIN1_END = 256;

/**
 * Cloudflare sends visitor-location headers as raw UTF-8, and header values are read one byte per
 * character ("MontrÃ©al"). Anything else is returned unchanged.
 */
export function fixUtf8ReadAsLatin1(value: string): string {
    let high = false;
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code >= LATIN1_END) return value;
        if (code >= ASCII_END) high = true;
    }
    if (!high) return value;
    try {
        return utf8.decode(Uint8Array.from(value, c => c.charCodeAt(0)));
    } catch {
        return value;
    }
}
