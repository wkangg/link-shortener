// HOT PATH. One prepared statement, compiled once.
import type { Database } from 'bun:sqlite';

import type { CachedLink } from './cache.ts';

interface Row {
    id: number;
    url: string;
    redirect_type: number;
    expires_at: number | null;
    track_device: number;
    track_mode: string;
    blank_page: number;
    kind: string;
    email_image: number;
}

export type LinkLookup = (slug: string) => CachedLink | null;

export function createLinkLookup(db: Database): LinkLookup {
    const stmt = db.query<Row, [string]>(
        'SELECT id, url, redirect_type, expires_at, track_device, track_mode, blank_page, kind, email_image FROM links WHERE slug = ? COLLATE NOCASE AND archived = 0'
    );
    return slug => {
        const row = stmt.get(slug);
        return row
            ? {
                  id: row.id,
                  url: row.url,
                  status: row.redirect_type,
                  expiresAt: row.expires_at,
                  track: row.track_device === 1,
                  complete: row.track_mode === 'complete',
                  blank: row.blank_page === 1,
                  pixel: row.kind === 'pixel',
                  emailImage: row.email_image === 1
              }
            : null;
    };
}
