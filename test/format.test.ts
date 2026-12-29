import { describe, expect, test } from 'bun:test';

import { formatBytes, isExpired, plural } from '../src/dashboard/client/format.ts';

describe('isExpired', () => {
    test('compares the expiry with now, as the redirect does', () => {
        const now = 1_700_000_000_000;
        expect(isExpired(null, now)).toBe(false);
        expect(isExpired(now + 1, now)).toBe(false);
        expect(isExpired(now, now)).toBe(true);
        expect(isExpired(now - 1, now)).toBe(true);
    });
});

test('plural', () => {
    expect(plural(1, 'click')).toBe('1 click');
    expect(plural(0, 'click')).toBe('0 clicks');
});

test.each([
    [1023, '1023 B'],
    [1024, '1.0 KB'],
    [1023 * 1024, '1023 KB'],
    [1024 ** 2 - 1, '1.0 MB']
])('formatBytes(%i)', (bytes, text) => expect(formatBytes(bytes)).toBe(text));
