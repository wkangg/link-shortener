import { isCompact } from './matrix.ts';

/**
 * The link to draw: in capitals when that opens the same page, as those take a third less
 * space, which leaves more of the code to draw in. `+` stands for `?qr`, since `?` would undo that.
 */
export function drawnLink(shortUrl: string, slug: string): string {
    const compact = `${shortUrl}+`.toUpperCase();
    // Hosts and slugs ignore case, but a path in front of the slug might not.
    const isPlain = URL.parse(shortUrl)?.pathname === `/${slug}`;
    return isPlain && isCompact(compact) ? compact : `${shortUrl}?qr`;
}
