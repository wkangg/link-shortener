import { describe, expect, test } from 'bun:test';

import { loadConfig } from '../src/config.ts';

const dev = (env: Record<string, string>) => loadConfig({ NODE_ENV: 'development', ...env });

describe('loadConfig', () => {
    test('NODE_ENV defaults to production, so Access is required', () => {
        expect(() => loadConfig({})).toThrow(/required in production/);
    });

    test('development defaults', () => {
        const c = dev({});
        expect(c.env).toBe('development');
        expect(c.shortPort).toBe(3000);
        expect(c.dashPort).toBe(3001);
        expect(c.shortOrigin).toBe('http://localhost:3000');
        expect(c.dashOrigin).toBe('http://localhost:3001');
        expect(c.dbPath).toBe('./data/links.db');
        expect(c.cfAccess).toBeNull();
        expect(c.abuseIpdb).toBeNull();
        expect(c.abuseMinScore).toBe(25);
        expect(c.statsWorkers).toBeNull();
    });

    test('stats worker count', () => {
        expect(dev({ STATS_WORKERS: '1' }).statsWorkers).toBe(1);
        expect(() => dev({ STATS_WORKERS: '0' })).toThrow();
        expect(() => dev({ STATS_WORKERS: 'two' })).toThrow();
    });

    test('AbuseIPDB settings', () => {
        expect(
            dev({
                ABUSEIPDB_API_KEY: 'k',
                ABUSEIPDB_MIN_SCORE: '50',
                ABUSEIPDB_DAILY_LIMIT: '5000'
            })
        ).toMatchObject({ abuseIpdb: { apiKey: 'k', dailyLimit: 5000 }, abuseMinScore: 50 });
        expect(dev({ ABUSEIPDB_API_KEY: '' }).abuseIpdb).toBeNull();
        expect(() => dev({ ABUSEIPDB_MIN_SCORE: '0' })).toThrow();
        expect(() => dev({ ABUSEIPDB_MIN_SCORE: '101' })).toThrow();
    });

    test('production uses the configured domains', () => {
        const c = dev({
            NODE_ENV: 'production',
            SHORT_ORIGIN: 'https://s.example',
            DASH_ORIGIN: 'https://dash.example',
            CF_ACCESS_TEAM_DOMAIN: 'me.cloudflareaccess.com',
            CF_ACCESS_AUD: 'aud'
        });
        expect(c.isProd).toBe(true);
        expect(c.shortOrigin).toBe('https://s.example');
        expect(c.dashOrigin).toBe('https://dash.example');
    });

    test('the dashboard must be at the root and have its own origin in production', () => {
        const production = {
            NODE_ENV: 'production',
            SHORT_ORIGIN: 'https://s.example/short/',
            DASH_ORIGIN: 'https://DASH.example:443/',
            CF_ACCESS_TEAM_DOMAIN: 'me.cloudflareaccess.com',
            CF_ACCESS_AUD: 'aud'
        };
        expect(dev(production)).toMatchObject({
            shortOrigin: 'https://s.example/short',
            dashOrigin: 'https://dash.example'
        });
        for (const SHORT_ORIGIN of ['https://dash.example', 'https://dash.example/short']) {
            expect(() => dev({ ...production, SHORT_ORIGIN })).toThrow(/SHORT_ORIGIN.*DASH_ORIGIN/);
        }
        expect(() => dev({ DASH_ORIGIN: 'https://dash.example/admin/' })).toThrow(/DASH_ORIGIN/);
    });

    test('production requires its domains and Cloudflare Access', () => {
        expect(() => dev({ NODE_ENV: 'production' })).toThrow(/ORIGIN.*required/);
        expect(() =>
            dev({
                NODE_ENV: 'production',
                SHORT_ORIGIN: 'https://s.example',
                DASH_ORIGIN: 'https://dash.example'
            })
        ).toThrow(/CF_ACCESS.*required/);
    });

    test('visitor salt: explicit, or random per process', () => {
        expect(dev({ VISITOR_SALT: 'a-long-enough-secret' }).visitorSalt).toBe(
            'a-long-enough-secret'
        );
        expect(dev({}).visitorSalt).not.toBe(dev({}).visitorSalt);
        expect(() => dev({ VISITOR_SALT: 'short' })).toThrow(/VISITOR_SALT/);
    });

    test('explicit origins win and lose their trailing slash', () => {
        const c = dev({
            SHORT_ORIGIN: 'https://s.example/',
            DASH_ORIGIN: 'https://D.example:443/'
        });
        expect(c.shortOrigin).toBe('https://s.example');
        expect(c.dashOrigin).toBe('https://d.example');
    });

    test('preserves the path prefix of a public URL base', () => {
        expect(dev({ SHORT_ORIGIN: 'https://s.example/short/' }).shortOrigin).toBe(
            'https://s.example/short'
        );
        expect(dev({ SHORT_ORIGIN: 'https://s.example//short//' }).shortOrigin).toBe(
            'https://s.example/short'
        );
        expect(dev({ SHORT_ORIGIN: 'https://s.example?x=1#y' }).shortOrigin).toBe(
            'https://s.example'
        );
    });

    test('empty strings count as unset', () => {
        expect(dev({ SHORT_PORT: '', DB_PATH: '' }).shortPort).toBe(3000);
        expect(dev({ SHORT_PORT: ' ' }).shortPort).toBe(3000);
        expect(dev({ DB_PATH: ' ' }).dbPath).toBe('./data/links.db');
        expect(dev({ DB_PATH: ' new/links.db' }).dbPath).toBe('new/links.db');
    });

    test('rejects bad values', () => {
        expect(() => dev({ SHORT_PORT: 'nope' })).toThrow(/SHORT_PORT/);
        expect(() => dev({ DASH_ORIGIN: 'ftp://x' })).toThrow(/DASH_ORIGIN/);
        expect(() => dev({ SHORT_PORT: '4000', DASH_PORT: '4000' })).toThrow(/must differ/);
        expect(() => dev({ CF_ACCESS_AUD: 'abc' })).toThrow(/CF_ACCESS/);
    });

    test('Cloudflare Access config', () => {
        const c = dev({
            CF_ACCESS_TEAM_DOMAIN: 'me.cloudflareaccess.com',
            CF_ACCESS_AUD: 'aud'
        });
        expect(c.cfAccess).toEqual({ teamDomain: 'me.cloudflareaccess.com', aud: 'aud' });
        const pasted = dev({
            CF_ACCESS_TEAM_DOMAIN: 'https://me.cloudflareaccess.com/',
            CF_ACCESS_AUD: 'aud'
        });
        expect(pasted.cfAccess).toEqual(c.cfAccess);
    });
});
