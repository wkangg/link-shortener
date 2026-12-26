// HOT PATH. Bounded in-memory cache of slug -> link, plus a short-lived cache of
// slugs that don't exist (so scanners can't hammer SQLite). Keys are lowercase
// slugs, since slugs match case-insensitively.

export interface CachedLink {
    id: number;
    url: string;
    status: number;
    expiresAt: number | null;
    /** Serve the device-signals page instead of a bare redirect. */
    track: boolean;
    /** That page finishes probing before forwarding (track_mode = 'complete'). */
    complete: boolean;
    /** That page shows nothing (blank_page). */
    blank: boolean;
    /** A pixel (kind = 'pixel'): no redirect, only the script tag and email image. */
    pixel: boolean;
    /** A pixel's email image records views. */
    emailImage: boolean;
}

const MISS_TTL_MS = 60_000;

class CacheMap<V> extends Map<string, V> {
    #oldest?: MapIterator<string>;
    #deletes = 0;

    evictOldest(): void {
        // Continue past deleted entries instead of scanning them again on every eviction.
        this.#oldest ??= this.keys();
        const oldest = this.#oldest.next();
        if (!oldest.done) this.delete(oldest.value);
    }

    override delete(key: string): boolean {
        if (!super.delete(key)) return false;
        // A dormant iterator can retain old backing stores during LRU hits or invalidations.
        if (this.#oldest && ++this.#deletes === 1024) {
            this.#oldest = undefined;
            this.#deletes = 0;
        }
        return true;
    }

    override clear(): void {
        this.#oldest = undefined;
        this.#deletes = 0;
        super.clear();
    }
}

export class LinkCache {
    readonly #hits = new CacheMap<CachedLink>();
    readonly #misses = new CacheMap<number>();
    readonly #maxHits: number;
    readonly #maxMisses: number;
    #newest?: string;

    constructor(maxHits = 50_000, maxMisses = 10_000) {
        this.#maxHits = maxHits;
        this.#maxMisses = maxMisses;
    }

    /** The link, `null` if recently confirmed missing, or `undefined` if unknown. */
    get(slug: string, now: number): CachedLink | null | undefined {
        const hit = this.#hits.get(slug);
        if (hit) {
            // Repeated visits to the same link are already in LRU order.
            if (slug === this.#newest) return hit;
            // Re-insert to mark as most recently used (Map keeps insertion order).
            this.#hits.delete(slug);
            this.#hits.set(slug, hit);
            this.#newest = slug;
            return hit;
        }
        const missUntil = this.#misses.get(slug);
        if (missUntil === undefined) return undefined;
        if (missUntil > now) return null;
        this.#misses.delete(slug);
        return undefined;
    }

    set(slug: string, link: CachedLink | null, now: number): void {
        if (link) {
            this.#misses.delete(slug);
            this.#hits.delete(slug);
            this.#hits.set(slug, link);
            this.#newest = slug;
            if (this.#hits.size > this.#maxHits) this.#hits.evictOldest();
        } else {
            this.#misses.set(slug, now + MISS_TTL_MS);
            if (this.#misses.size > this.#maxMisses) this.#misses.evictOldest();
        }
    }

    /** Forget a slug. Called by the dashboard after any write that touches it. */
    invalidate(slug: string): void {
        const key = slug.toLowerCase();
        this.#hits.delete(key);
        this.#misses.delete(key);
    }

    clear(): void {
        this.#hits.clear();
        this.#misses.clear();
        this.#newest = undefined;
    }

    get size(): number {
        return this.#hits.size;
    }
}
