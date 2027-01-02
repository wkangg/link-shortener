import { describe, expect, test } from 'bun:test';

import { LinkRepo, SlugTakenError } from '../src/dashboard/links.ts';
import { StaleEditError } from '../src/dashboard/revision.ts';
import { linkSchemas } from '../src/dashboard/schemas.ts';
import { openDatabase } from '../src/db/client.ts';

function setup() {
    const db = openDatabase(':memory:');
    const invalidated: string[] = [];
    const repo = new LinkRepo(db, { invalidate: slug => invalidated.push(slug) }, () => 1000);
    return { db, repo, invalidated };
}

describe('LinkRepo', () => {
    test('create with a random slug', () => {
        const { repo } = setup();
        const link = repo.create({ url: 'https://example.com' });
        expect(link.slug).toMatch(/^[\da-z]{6}$/);
        expect(link).toMatchObject({ redirectType: 302, title: null, tags: [], archived: false });
    });

    test('custom slugs must be unique, ignoring case; the slug keeps its casing', () => {
        const { repo } = setup();
        const link = repo.create({ url: 'https://a.com', slug: 'GitHub' });
        expect(link.slug).toBe('GitHub');
        expect(() => repo.create({ url: 'https://b.com', slug: 'GitHub' })).toThrow(SlugTakenError);
        expect(() => repo.create({ url: 'https://b.com', slug: 'github' })).toThrow(SlugTakenError);
        const other = repo.create({ url: 'https://b.com', slug: 'other' });
        expect(() => repo.update(other.id, { slug: 'GITHUB' })).toThrow(SlugTakenError);
        expect(repo.getBySlug('GITHUB')?.id).toBe(link.id);
        expect(repo.update(link.id, { slug: 'github' })?.slug).toBe('github');
    });

    test('update changes fields, tags and invalidates old and new slugs', () => {
        const { repo, invalidated } = setup();
        const link = repo.create({ url: 'https://a.com', slug: 'old', tags: ['x'] });
        const updated = repo.update(link.id, {
            slug: 'new',
            url: 'https://b.com',
            tags: ['y', 'z'],
            redirectType: 301
        });
        expect(updated).toMatchObject({
            slug: 'new',
            url: 'https://b.com',
            tags: ['y', 'z'],
            redirectType: 301
        });
        expect(invalidated).toEqual(expect.arrayContaining(['old', 'new']));
        expect(repo.update(999, { title: 'x' })).toBeNull();
    });

    test('two edits in one millisecond cannot use the same revision', () => {
        const { repo, invalidated } = setup();
        const link = repo.create({ url: 'https://a.com', slug: 'start' });
        const saved = repo.update(link.id, { slug: 'moved', tags: ['new'] }, link.updatedAt);
        expect(saved?.updatedAt).toBeGreaterThan(link.updatedAt);
        expect(() => repo.update(link.id, { slug: 'stale', tags: [] }, link.updatedAt)).toThrow(
            StaleEditError
        );
        expect(repo.get(link.id)).toEqual(saved);
        expect(invalidated).toEqual(['start', 'start', 'moved']);
    });

    test('pixels are links of their own kind, listed apart from short links', () => {
        const { repo } = setup();
        const link = repo.create({ url: 'https://a.com' });
        const site = repo.create({ kind: 'pixel', title: 'Blog', slug: 'blog' });
        expect(link.kind).toBe('link');
        expect(site).toMatchObject({
            kind: 'pixel',
            slug: 'blog',
            title: 'Blog',
            url: '',
            emailImage: false
        });
        expect(repo.update(site.id, { emailImage: true })?.emailImage).toBe(true);
        expect(repo.list({ q: 'has:image' }).links.map(l => l.id)).toEqual([site.id]);
        expect(repo.list({ q: '-has:image' }).links.map(l => l.id)).toEqual([link.id]);
        expect(repo.list({ kind: 'pixel' }).links.map(l => l.id)).toEqual([site.id]);
        expect(repo.list({ kind: 'link' }).links.map(l => l.id)).toEqual([link.id]);
        for (const q of ['id:blog', 'slug:blog', 'label:=blog', 'title:=Blog']) {
            expect(repo.list({ q }).links.map(l => l.id)).toEqual([site.id]);
        }
        expect(repo.list().total).toBe(2);
        // The script's path has no room for the root link's empty slug.
        expect(() => repo.create({ kind: 'pixel', title: 'X', slug: '' })).toThrow();
        expect(() => repo.update(site.id, { slug: '' })).toThrow();
    });

    test('a pixel needs a label and has no address; a short link needs a destination', () => {
        const { repo } = setup();
        expect(() => repo.create({ url: 'https://a.com', emailImage: true })).toThrow();
        const pixel = repo.create({ kind: 'pixel', title: 'Newsletter', slug: 'news' });
        expect(repo.update(pixel.id, { title: 'News' })?.title).toBe('News');
        expect(() => repo.update(pixel.id, { title: null })).toThrow();
        expect(() => repo.update(pixel.id, { title: ' ' })).toThrow();
        expect(() => repo.update(pixel.id, { url: 'https://a.com' })).toThrow();
        const link = repo.create({ url: 'https://a.com' });
        expect(() => repo.update(link.id, { url: '' })).toThrow();
        expect(() => repo.update(link.id, { emailImage: true })).toThrow();
        expect(() => repo.update(link.id, { url: '  ' })).toThrow();
    });

    test('delete removes the link, its tags and its clicks', () => {
        const { db, repo } = setup();
        const link = repo.create({ url: 'https://a.com', tags: ['t'] });
        db.query('INSERT INTO clicks (link_id, ts) VALUES (?, 1)').run(link.id);
        expect(repo.delete(link.id)).toBe(true);
        expect(repo.get(link.id)).toBeNull();
        expect(db.query('SELECT COUNT(*) AS n FROM clicks').get()).toEqual({ n: 0 });
        expect(repo.allTags()).toEqual([]);
        expect(repo.delete(link.id)).toBe(false);
    });

    test('list: search, tags, archived, sort by clicks, sparkline', () => {
        const { db, repo } = setup();
        const a = repo.create({ url: 'https://alpha.com', slug: 'a', tags: ['work'] });
        const b = repo.create({ url: 'https://beta.com', slug: 'b', title: 'Beta 100%' });
        const c = repo.create({ url: 'https://gamma.com', slug: 'c' });
        repo.update(c.id, { archived: true });
        const insert = db.query('INSERT INTO clicks (link_id, ts, visitor_hash) VALUES (?, ?, ?)');
        insert.run(b.id, 500, 'v1');
        insert.run(b.id, 900, 'v1');

        expect(repo.list().links.map(l => l.slug)).toEqual(['b', 'a']);
        expect(repo.list({ archived: true }).links.map(l => l.slug)).toEqual(['c']);
        expect(repo.list({ q: 'alpha' }).links.map(l => l.slug)).toEqual(['a']);
        expect(repo.list({ q: '100%' }).links.map(l => l.slug)).toEqual(['b']);
        expect(repo.list({ tag: 'work' }).links.map(l => l.slug)).toEqual(['a']);

        const bySort = repo.list({ sort: 'clicks' });
        expect(bySort.links[0]).toMatchObject({ slug: 'b', clicks: 2, visitors: 1 });
        expect(bySort.links[0]?.spark.at(-1)).toBe(2);
        expect(bySort.total).toBe(2);
        expect(repo.allTags()).toEqual([{ tag: 'work', count: 1 }]);
        expect(a.tags).toEqual(['work']);

        repo.create({ kind: 'pixel', title: 'Blog', tags: ['work', 'site'] });
        repo.update(c.id, { tags: ['old'] });
        const tags = (opts: Parameters<typeof repo.allTags>[0]) =>
            repo.allTags(opts).map(t => `${t.tag} ${t.count}`);
        expect(tags({})).toEqual(['work 2', 'old 1', 'site 1']);
        expect(tags({ kind: 'link', archived: false })).toEqual(['work 1']);
        expect(tags({ kind: 'link', archived: true })).toEqual(['old 1']);
        expect(tags({ kind: 'pixel' })).toEqual(['site 1', 'work 1']);
    });

    test('list counts only the clicks analytics shows by default', () => {
        const { db, repo } = setup();
        const link = repo.create({ url: 'https://a.com' });
        const insert = db.query(
            `INSERT INTO clicks (link_id, ts, visitor_hash, is_bot, scraper, is_datacenter, vpn, abuse_score)
             VALUES (?, 900, ?, ?, ?, ?, ?, ?)`
        );
        insert.run(link.id, 'person', 0, null, 0, null, null);
        insert.run(link.id, 'bot', 1, null, 0, null, null);
        insert.run(link.id, 'scraper', 0, 'No user agent', 0, null, null);
        insert.run(link.id, 'datacenter', 0, null, 1, null, null);
        insert.run(link.id, 'abusive', 0, null, 0, null, 80);

        const only = () => repo.list().links[0];
        expect(only()).toMatchObject({ clicks: 1, visitors: 1 });
        expect(only()?.spark.reduce((a, b) => a + b)).toBe(1);

        // A VPN on a hosting network is still a person.
        insert.run(link.id, 'vpn', 0, null, 1, 'Tor', null);
        expect(only()).toMatchObject({ clicks: 2, visitors: 2 });
        expect(only()?.spark.reduce((a, b) => a + b)).toBe(2);
    });
});

describe('link validation', () => {
    const { create, update } = linkSchemas('s.example');

    test('accepts a full link', () => {
        const parsed = create.parse({
            url: 'https://example.com/x',
            slug: 'my-link',
            title: 'Hi',
            redirectType: 301,
            expiresAt: 1,
            tags: ['Work', 'work', 'side']
        });
        expect(parsed.tags).toEqual(['work', 'side']);
    });

    test('control characters in a URL are encoded', () => {
        expect(create.parse({ url: 'https://x.com/a\u{0}b\u{1F}c' }).url).toBe(
            'https://x.com/a%00b%1Fc'
        );
    });

    test('rejects bad input', () => {
        expect(create.safeParse({ url: 'ftp://x.com' }).success).toBe(false);
        expect(create.safeParse({ url: 'https://s.example/loop' }).success).toBe(false);
        expect(create.safeParse({ url: 'https://s.example./loop' }).success).toBe(false);
        expect(create.safeParse({ url: 'https://x.com', slug: 'a b' }).success).toBe(false);
        expect(create.safeParse({ url: 'https://x.com', redirectType: 200 }).success).toBe(false);
        expect(create.safeParse({ url: 'https://x.com', extra: 1 }).success).toBe(false);
        expect(update.safeParse({ tags: ['bad tag'] }).success).toBe(false);
    });

    test('a pixel takes a label instead of an address', () => {
        expect(create.safeParse({ kind: 'pixel', title: 'Blog' }).success).toBe(true);
        expect(create.safeParse({ kind: 'pixel', title: 'Blog', url: '' }).success).toBe(true);
        expect(create.safeParse({ kind: 'pixel' }).success).toBe(false);
        expect(create.safeParse({ kind: 'pixel', title: '  ' }).success).toBe(false);
        expect(
            create.safeParse({ kind: 'pixel', title: 'Blog', url: 'https://a.com' }).success
        ).toBe(false);
        expect(create.safeParse({}).success).toBe(false);
        expect(create.safeParse({ url: '' }).success).toBe(false);
    });
});
