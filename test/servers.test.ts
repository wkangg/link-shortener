import { afterAll, describe, expect, spyOn, test } from 'bun:test';

import { MAX_SIGNALS_BODY } from '../src/redirect/interstitial.ts';
import { testApp } from './helpers.ts';

const t = testApp();
afterAll(() => t.close());

describe('dashboard server', () => {
    test('/healthz', async () => {
        const res = await t.api('/healthz');
        expect(res.status).toBe(200);
        expect(await res.text()).toBe('ok');
    });

    test('/api/health', async () => {
        const res = await t.api('/api/health');
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true, version: 'test', db: true });
    });

    test('unknown /api routes return JSON 404, not the SPA', async () => {
        const res = await t.api('/api/nope');
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'Not found' });
    });

    test.each(['/', '/links/123', '/settings'])('SPA is served for %s', async path => {
        const res = await t.api(path);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('text/html');
        expect(await res.text()).toContain('<div id="root">');
    });
});

describe('redirect server', () => {
    test('serves the redirect handler; root is 404 with no root link', async () => {
        const res = await t.click('/');
        expect(res.status).toBe(404);
    });

    test.each([
        ['with a length', 'x'.repeat(MAX_SIGNALS_BODY + 1)],
        ['streamed', new Blob(['x'.repeat(MAX_SIGNALS_BODY + 1)]).stream()]
    ] as const)('signals bodies over the limit get 413 (%s)', async (_, body) => {
        const res = await fetch(new URL('/_/signals', t.app.short.url), { method: 'POST', body });
        expect(res.status).toBe(413);
    });
});

describe('background work', () => {
    test('a database error in the reputation backfill doesn’t escape its timer', async () => {
        const intervals = spyOn(globalThis, 'setInterval');
        const logged = spyOn(console, 'error').mockImplementation(() => {});
        const app = testApp({ checkIp: () => new Promise(() => {}) });
        try {
            const backfill = intervals.mock.calls.find(([, ms]) => ms === 6 * 3_600_000)?.[0];
            if (typeof backfill !== 'function') throw new Error('No backfill timer');
            // Every write now fails, as on a full disk or behind a long lock.
            app.db.run('PRAGMA query_only = ON');
            expect(() => backfill()).not.toThrow();
            expect(logged).toHaveBeenCalledTimes(1);
        } finally {
            app.db.run('PRAGMA query_only = OFF');
            intervals.mockRestore();
            logged.mockRestore();
            await app.close();
        }
    });
});
