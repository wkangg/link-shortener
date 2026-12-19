import { ROOT_SLUG, SLUG_RE } from './slug.ts';
import type { Link, LinkKind } from './types.ts';

// The root link has an empty slug. Use a segment outside the valid slug alphabet.
const ROOT_SEGMENT = '~';

export function linkPath({ kind, slug }: Pick<Link, 'kind' | 'slug'>): string {
    return `/${kind === 'pixel' ? 'pixels' : 'links'}/${slug || ROOT_SEGMENT}`;
}

export function matchLinkPath(path: string): { kind: LinkKind; slug: string } | null {
    const match = /^\/(links|pixels)\/([^/]+)$/.exec(path);
    const slug = match?.[2];
    if (!slug) return null;
    const kind = match[1] === 'pixels' ? 'pixel' : 'link';
    if (kind === 'link' && slug === ROOT_SEGMENT) return { kind, slug: ROOT_SLUG };
    return SLUG_RE.test(slug) ? { kind, slug } : null;
}
