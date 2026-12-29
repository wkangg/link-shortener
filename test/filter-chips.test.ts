import { describe, expect, test } from 'bun:test';

import { mergeChips, type ShownChip } from '../src/dashboard/client/components/FilterChips.tsx';
import { chipKey, searchChips } from '../src/dashboard/client/components/SearchBox.tsx';

const labels = (search: string) => searchChips(search).map(c => c.label);
const shown = (search: string): ShownChip[] =>
    searchChips(search).map(c => ({ ...c, leaving: false }));

describe('searchChips', () => {
    test('a chip per top-level term, each removing only itself', () => {
        const chips = searchChips('link:=/ source:=Direct country:=CA');
        expect(chips.map(c => c.label)).toEqual(['link:=/', 'source:=Direct', 'country:=CA']);
        expect(chips.map(c => c.rest)).toEqual([
            'source:=Direct country:=CA',
            'link:=/ country:=CA',
            'link:=/ source:=Direct'
        ]);
    });

    test('nothing for an empty search', () => {
        expect(searchChips('')).toEqual([]);
        expect(searchChips('   ')).toEqual([]);
    });

    test('quoted values and bracketed groups stay whole', () => {
        expect(labels('os:="Mac OS" (is:bot || is:dc) -(country:=CA country:=US)')).toEqual([
            'os:="Mac OS"',
            '(is:bot || is:dc)',
            '-(country:=CA country:=US)'
        ]);
        expect(labels('ua:"a || b && c" is:qr')).toEqual(['ua:"a || b && c"', 'is:qr']);
    });

    test('a search joined by || or && at the top level is one chip that clears it', () => {
        for (const search of ['is:bot || is:dc', 'country:=CA && os:iOS', 'a b || c']) {
            expect(searchChips(search)).toEqual([
                { key: chipKey(search), label: search, rest: '' }
            ]);
        }
    });

    test('a repeated term gets its own key, and removing one keeps the other', () => {
        const chips = searchChips('is:qr country:=CA is:qr');
        expect(chips.map(c => c.key)).toEqual([
            chipKey('is:qr'),
            chipKey('country:=CA'),
            chipKey('is:qr', 2)
        ]);
        expect(chips[2]?.rest).toBe('is:qr country:=CA');
    });

    test('whitespace between terms is tidied in what is left', () => {
        expect(searchChips('  a   b  ')[0]?.rest).toBe('b');
    });
});

describe('mergeChips', () => {
    test('new chips are added, removed ones stay in place while they leave', () => {
        const before = shown('a b c');
        const after = mergeChips(before, searchChips('a c d'));
        expect(after.map(c => [c.label, c.leaving])).toEqual([
            ['a', false],
            ['b', true],
            ['c', false],
            ['d', false]
        ]);
    });

    test('a chip that comes back while leaving is kept', () => {
        const leaving = mergeChips(shown('a b'), searchChips('a'));
        const back = mergeChips(leaving, searchChips('a b'));
        expect(back.map(c => [c.key, c.leaving])).toEqual([
            [chipKey('a'), false],
            [chipKey('b'), false]
        ]);
    });

    test('a term edited in place keeps its chip', () => {
        const before = shown('a country:=C');
        const after = mergeChips(before, searchChips('a country:=CA'));
        expect(after.map(c => [c.key, c.label, c.leaving])).toEqual([
            [chipKey('a'), 'a', false],
            [chipKey('country:=C'), 'country:=CA', false]
        ]);
        // And keeps it as the edit goes on.
        const later = mergeChips(after, searchChips('a country:=CAN'));
        expect(later.map(c => c.key)).toEqual([chipKey('a'), chipKey('country:=C')]);
    });

    test('a term typed before a chip gets its own key', () => {
        const after = mergeChips(shown('a'), searchChips('x a'));
        expect(after.map(c => c.key)).toEqual([chipKey('x'), chipKey('a')]);
    });

    test('a term edited while another chip leaves keeps its chip', () => {
        const leaving = mergeChips(shown('a b'), searchChips('b'));
        const after = mergeChips(leaving, searchChips('bc'));
        expect(after.map(c => [c.key, c.label, c.leaving])).toEqual([
            [chipKey('a'), 'a', true],
            [chipKey('b'), 'bc', false]
        ]);
    });

    test('the chips left after a removal carry the search without it', () => {
        const after = mergeChips(shown('a b c'), searchChips('a c'));
        expect(after.find(c => c.key === chipKey('c'))?.rest).toBe('a');
    });

    test('splitting an OR-ed search replaces its chip', () => {
        const after = mergeChips(shown('a || b'), searchChips('a b'));
        expect(after.map(c => [c.label, c.leaving])).toEqual([
            ['a', false],
            ['b', false]
        ]);
    });

    test('a term that looks like a numbered repeat never shares a key', () => {
        const chips = searchChips('a a#2 a');
        expect(new Set(chips.map(c => c.key)).size).toBe(3);
        const after = mergeChips(shown('a a#2 a'), searchChips('a a'));
        expect(after.map(c => [c.label, c.leaving])).toEqual([
            ['a', false],
            ['a#2', true],
            ['a', false]
        ]);
    });
});
