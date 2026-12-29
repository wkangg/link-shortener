import { describe, expect, test } from 'bun:test';

import { enrichClick, parseSignals } from '../src/analytics/enrich.ts';
import { deriveSource, referrerHost, sourceForHost } from '../src/analytics/source.ts';
import { parseUserAgent } from '../src/analytics/ua.ts';
import { fixUtf8ReadAsLatin1 } from '../src/shared/text.ts';
import type { RawClick } from '../src/shared/types.ts';

const IPHONE =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const CHROME_WIN =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const SLACKBOT = 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)';

const base: RawClick = {
    linkId: 1,
    ts: Date.UTC(2026, 9, 15, 12),
    url: 'https://example.com/',
    ip: '1.2.3.4',
    ua: CHROME_WIN,
    referrer: '',
    country: 'CA',
    region: 'Ontario',
    city: 'Toronto',
    continent: '',
    regionCode: '',
    postalCode: '',
    metroCode: '',
    ray: '',
    asn: '',
    asOrg: '',
    qr: false,
    query: '',
    language: '',
    timezone: '',
    token: null,
    latitude: '',
    longitude: ''
};
const opts = { shortHost: 's.example', salt: 'salt' };

describe('header encoding', () => {
    test('UTF-8 read as Latin-1 is decoded', () => {
        expect(fixUtf8ReadAsLatin1('MontrÃ©al')).toBe('Montréal');
        expect(fixUtf8ReadAsLatin1('QuÃ©bec')).toBe('Québec');
        expect(fixUtf8ReadAsLatin1('SÃ£o Paulo')).toBe('São Paulo');
    });

    test('correct text is left alone', () => {
        for (const s of ['Montréal', 'Toronto', '東京', 'Zürich', '']) {
            expect(fixUtf8ReadAsLatin1(s)).toBe(s);
        }
    });

    test('enrich fixes city and region', () => {
        const row = enrichClick({ ...base, city: 'MontrÃ©al', region: 'QuÃ©bec' }, opts);
        expect(row).toMatchObject({ city: 'Montréal', region: 'Québec' });
    });
});

describe('click history fields', () => {
    test('raw ip and user agent are stored, capped', () => {
        expect(enrichClick(base, opts)).toMatchObject({ ip: '1.2.3.4', user_agent: CHROME_WIN });
        const empty = enrichClick({ ...base, ip: '', ua: 'x'.repeat(2000) }, opts);
        expect(empty.ip).toBeNull();
        expect(empty.user_agent).toHaveLength(512);
    });
});

describe('extra click fields', () => {
    test('language, timezone, bot name and device model', () => {
        const row = enrichClick(
            { ...base, language: 'fr-CA,fr;q=0.9,en;q=0.8', timezone: 'America/Toronto' },
            opts
        );
        expect(row).toMatchObject({
            language: 'fr-CA',
            timezone: 'America/Toronto',
            bot_name: null
        });
        expect(enrichClick({ ...base, language: '*', timezone: '<x>' }, opts)).toMatchObject({
            language: null,
            timezone: null
        });
        expect(enrichClick({ ...base, ua: SLACKBOT }, opts)).toMatchObject({
            is_bot: 1,
            bot_name: 'SlackBot',
            device_model: null
        });
        expect(parseUserAgent('curl/8.4.0').botName).toBe('curl');
        expect(
            parseUserAgent('Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)')
        ).toMatchObject({ isBot: true, botName: 'Discordbot' });
        expect(
            parseUserAgent(
                'visionheight.com/scan Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/126.0.0.0 Safari/537.36'
            )
        ).toMatchObject({ isBot: true, botName: 'visionheight.com' });
        expect(
            parseUserAgent(
                'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36'
            ).model
        ).toBe('Pixel 8');
        // Instagram's and Facebook's in-app browsers.
        expect(
            parseUserAgent(
                'Mozilla/5.0 (Linux; Android 14; SM-S918B Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0 Mobile Safari/537.36'
            ).model
        ).toBe('SM-S918B');
        expect(
            parseUserAgent('Mozilla/5.0 (Android 14; Mobile; rv:120.0) Gecko/120.0 Firefox/120.0')
                .model
        ).toBeNull();
    });

    test('edge coordinates are range-checked', () => {
        expect(
            enrichClick({ ...base, latitude: '43.6532', longitude: '-79.3832' }, opts)
        ).toMatchObject({ latitude: 43.6532, longitude: -79.3832 });
        expect(enrichClick({ ...base, latitude: '91', longitude: 'abc' }, opts)).toMatchObject({
            latitude: null,
            longitude: null
        });
        expect(enrichClick(base, opts)).toMatchObject({ latitude: null, longitude: null });
    });

    test('device signals are validated field by field', () => {
        expect(
            parseSignals(
                JSON.stringify({
                    t: 'tok',
                    screen: '1920x1080@1.25',
                    orientation: 'landscape-primary',
                    battery: 87,
                    charging: true,
                    connection: 'wifi',
                    gpu: 'ANGLE (NVIDIA GeForce RTX 4070)',
                    incognito: false,
                    adBlocker: true,
                    timezone: 'Europe/Paris',
                    language: 'en-GB',
                    memory: 8,
                    cores: 12,
                    platform: 'Windows 11',
                    touch: 10,
                    webdriver: false,
                    browserVersion: 'Chromium 130.0.6723.92, Google Chrome 130.0.6723.92',
                    display: '1920x1032x24',
                    codecs: '50505000052222002222',
                    fonts: '0110101',
                    settings: '100100000',
                    darkMode: false
                })
            )
        ).toEqual({
            screen: '1920x1080@1.25',
            orientation: 'landscape-primary',
            battery: 87,
            charging: 1,
            connection: 'wifi',
            gpu: 'ANGLE (NVIDIA GeForce RTX 4070)',
            incognito: 0,
            ad_blocker: 1,
            memory: 8,
            cpu_cores: 12,
            platform: 'Windows 11',
            touch_points: 10,
            webdriver: 0,
            timezone: 'Europe/Paris',
            language: 'en-GB',
            browser_version: 'Chromium 130.0.6723.92, Google Chrome 130.0.6723.92',
            display: '1920x1032x24',
            codecs: '50505000052222002222',
            fonts: '0110101',
            settings: '100100000',
            dark_mode: 0,
            webgl: null,
            keyboard: null,
            intl: null,
            languages: null,
            canvas: null,
            audio: null,
            media_features: null,
            voices: null,
            emoji: null,
            math: null,
            media_devices: null,
            permissions: null,
            multi_monitor: null,
            webgpu: null,
            viewport: null,
            hint_model: null,
            cpu_arch: null,
            form_factors: null,
            quota: null,
            downlink: null,
            rtt: null,
            save_data: null,
            client_clock: null,
            history_length: null,
            visibility: null,
            nav_type: null,
            has_opener: null,
            page_referrer: null,
            browser_brand: null,
            nav_platform: null,
            nav_vendor: null,
            oscpu: null,
            automation: null,
            timer_ms: null,
            cpu_ms: null,
            heap_limit: null,
            refresh_hz: null,
            biometrics: null,
            bluetooth: null,
            font_size: null,
            scrollbar: null,
            outer_size: null,
            blocked_storage: null,
            partial: null
        });
        expect(
            parseSignals(
                JSON.stringify({
                    browserVersion: '<script>',
                    display: '1920x1080',
                    codecs: '0129',
                    fonts: '012',
                    settings: 7
                })
            )
        ).toMatchObject({
            browser_version: null,
            display: null,
            codecs: null,
            fonts: null,
            settings: null
        });
        expect(
            parseSignals(
                JSON.stringify({
                    screen: '0x0@1',
                    battery: 140,
                    charging: 'yes',
                    connection: 'fiber'
                })
            )
        ).toMatchObject({ screen: null, battery: null, charging: null, connection: null });
        expect(
            parseSignals(JSON.stringify({ memory: -1, cores: 0, platform: '<b>x</b>', touch: 2.5 }))
        ).toMatchObject({ memory: null, cpu_cores: null, platform: null, touch_points: null });
        expect(parseSignals(JSON.stringify({ cores: 1.5 }))).toMatchObject({ cpu_cores: null });
        expect(parseSignals('not json')).toBeNull();
        expect(parseSignals('[1]')).toMatchObject({ screen: null });
    });

    test('client hints, network, storage and clock', () => {
        expect(
            parseSignals(
                JSON.stringify({
                    model: 'Pixel 8',
                    architecture: 'arm',
                    bitness: '64',
                    formFactors: ['Mobile'],
                    quota: 123_456_789.4,
                    downlink: 9.5,
                    rtt: 50,
                    saveData: false,
                    clock: 1_800_000_000_000
                })
            )
        ).toMatchObject({
            hint_model: 'Pixel 8',
            cpu_arch: 'arm 64-bit',
            form_factors: 'Mobile',
            quota: 123_456_789,
            downlink: 9.5,
            rtt: 50,
            save_data: 0,
            client_clock: 1_800_000_000_000
        });
        expect(
            parseSignals(
                JSON.stringify({
                    architecture: 'x86',
                    bitness: '64',
                    wow64: true,
                    formFactors: [],
                    quota: -1,
                    downlink: Number.MAX_VALUE,
                    rtt: 'fast',
                    clock: '1'
                })
            )
        ).toMatchObject({
            cpu_arch: 'x86 64-bit (32-bit browser)',
            form_factors: null,
            quota: null,
            downlink: null,
            rtt: null,
            client_clock: null
        });
    });

    test('click context, real browser, automation tells and settings', () => {
        expect(
            parseSignals(
                JSON.stringify({
                    historyLength: 1,
                    visibility: 'hidden',
                    navType: 'reload',
                    opener: false,
                    pageReferrer: 'https://discord.com/',
                    brand: 'Brave',
                    navPlatform: 'Win32',
                    vendor: 'Google Inc.',
                    automation: ['no window.chrome', 7],
                    timerMs: 0.1,
                    cpuMs: 12.3,
                    heapLimit: 4_294_705_152,
                    refreshHz: 120,
                    biometrics: true,
                    bluetooth: false,
                    fontSize: 20,
                    scrollbar: 0,
                    outer: '1440x900',
                    blockedStorage: ['localStorage', 'cookies']
                })
            )
        ).toMatchObject({
            history_length: 1,
            visibility: 'hidden',
            nav_type: 'reload',
            has_opener: 0,
            page_referrer: 'https://discord.com/',
            browser_brand: 'Brave',
            nav_platform: 'Win32',
            nav_vendor: 'Google Inc.',
            oscpu: null,
            automation: JSON.stringify(['no window.chrome']),
            timer_ms: 0.1,
            cpu_ms: 12.3,
            heap_limit: 4_294_705_152,
            refresh_hz: 120,
            biometrics: 1,
            bluetooth: 0,
            font_size: 20,
            scrollbar: 0,
            outer_size: '1440x900',
            blocked_storage: JSON.stringify(['localStorage'])
        });
        // Whether the report was cut short; anything but a boolean is dropped.
        expect(parseSignals(JSON.stringify({ partial: true }))).toMatchObject({ partial: 1 });
        expect(parseSignals(JSON.stringify({ partial: false }))).toMatchObject({ partial: 0 });
        expect(parseSignals(JSON.stringify({ partial: 'yes' }))).toMatchObject({ partial: null });
        // An empty list is a finding ("none"); a missing one is not.
        expect(parseSignals(JSON.stringify({ automation: [], blockedStorage: [] }))).toMatchObject({
            automation: '[]',
            blocked_storage: '[]'
        });
        expect(
            parseSignals(
                JSON.stringify({
                    visibility: 'peeking',
                    navType: 'teleport',
                    pageReferrer: 'ftp://example.com/',
                    brand: 'Netscape',
                    refreshHz: 0
                })
            )
        ).toMatchObject({
            visibility: null,
            nav_type: null,
            page_referrer: null,
            browser_brand: null,
            refresh_hz: null
        });
    });

    test('structured browser traits keep known keys, in schema order, as JSON', () => {
        const parsed = parseSignals(
            JSON.stringify({
                webgl: {
                    extensions: ['ANGLE_instanced_arrays', 7, 'OES_texture_float'],
                    maxTexture: 16_384,
                    vendor: 'Google Inc. (NVIDIA)',
                    antialias: true,
                    evil: 'dropped'
                },
                keyboard: 'azertyuiop^$qsdfghjklmùwxcvbn,;:!',
                intl: { locale: 'fr-FR', hourCycle: 'h23', number: '1 234 567,891' },
                languages: ['fr-FR', 'en-US', '<b>'],
                canvas: 'randomized',
                audio: '124.04347527516074',
                mediaFeatures: { gamut: 'p3', hdr: true, pointer: 'fine' },
                voices: ['Thomas (fr-FR)', 'Samantha (en-US)'],
                emoji: 15,
                math: 'a1b2c3d4',
                mediaDevices: { cameras: 1, microphones: 2, speakers: -1 },
                permissions: { notifications: 'denied', 'persistent-storage': 'granted' },
                multiMonitor: true,
                webgpu: { vendor: 'nvidia', architecture: 'ada', device: '' },
                viewport: '1280x720'
            })
        );
        expect(parsed).toMatchObject({
            webgl: JSON.stringify({
                vendor: 'Google Inc. (NVIDIA)',
                maxTexture: 16_384,
                antialias: true,
                extensions: ['ANGLE_instanced_arrays', 'OES_texture_float']
            }),
            keyboard: 'azertyuiop^$qsdfghjklmùwxcvbn,;:!',
            intl: JSON.stringify({ locale: 'fr-FR', hourCycle: 'h23', number: '1 234 567,891' }),
            languages: JSON.stringify(['fr-FR', 'en-US']),
            canvas: 'randomized',
            audio: '124.04347527516074',
            media_features: JSON.stringify({ gamut: 'p3', hdr: true, pointer: 'fine' }),
            voices: JSON.stringify(['Thomas (fr-FR)', 'Samantha (en-US)']),
            emoji: 15,
            math: 'a1b2c3d4',
            media_devices: JSON.stringify({ cameras: 1, microphones: 2 }),
            permissions: JSON.stringify({
                notifications: 'denied',
                'persistent-storage': 'granted'
            }),
            multi_monitor: 1,
            webgpu: JSON.stringify({ vendor: 'nvidia', architecture: 'ada' }),
            viewport: '1280x720'
        });
        expect(
            parseSignals(
                JSON.stringify({
                    webgl: [1],
                    intl: {},
                    languages: 'en',
                    canvas: 'nothex!',
                    audio: 'NaN',
                    emoji: 1.5,
                    viewport: '1x',
                    keyboard: 42
                })
            )
        ).toMatchObject({
            webgl: null,
            intl: null,
            languages: null,
            canvas: null,
            audio: null,
            emoji: null,
            viewport: null,
            keyboard: null
        });
    });
});

describe('Cloudflare edge fields', () => {
    test('parsed, validated and the edge colo is pulled from CF-RAY', () => {
        expect(
            enrichClick(
                {
                    ...base,
                    continent: 'na',
                    regionCode: 'NY',
                    postalCode: '10001',
                    metroCode: '501',
                    ray: '8a1b2c3d4e5f6a7b-EWR',
                    asn: 'AS13335',
                    asOrg: 'Cloudflare, Inc.'
                },
                opts
            )
        ).toMatchObject({
            continent: 'NA',
            region_code: 'NY',
            postal_code: '10001',
            metro_code: '501',
            edge_colo: 'EWR',
            asn: 13_335,
            as_org: 'Cloudflare, Inc.'
        });
    });

    test('junk values are dropped', () => {
        expect(
            enrichClick(
                { ...base, continent: 'North', metroCode: 'abc', ray: 'nodash', asn: 'AS0' },
                opts
            )
        ).toMatchObject({
            continent: null,
            metro_code: null,
            edge_colo: null,
            asn: null
        });
    });
});

describe('fingerprint and datacenter', () => {
    test('a fingerprint is derived from the headers and is independent of time and IP', () => {
        const row = enrichClick(base, opts);
        expect(row.fingerprint).toBeString();
        expect(row.is_datacenter).toBe(0);
        // Same device, different click time and IP: same fingerprint.
        expect(enrichClick({ ...base, ts: base.ts + 9999, ip: '9.9.9.9' }, opts).fingerprint).toBe(
            row.fingerprint
        );
        // Different browser: different fingerprint.
        expect(enrichClick({ ...base, ua: IPHONE }, opts).fingerprint).not.toBe(row.fingerprint);
    });

    test('no identifying headers means no fingerprint', () => {
        expect(
            enrichClick({ ...base, ua: '', language: '', timezone: '' }, opts).fingerprint
        ).toBeNull();
    });
});

describe('user agents', () => {
    test('browser, os and device', () => {
        expect(parseUserAgent(IPHONE)).toEqual({
            browser: 'Safari',
            os: 'iOS',
            osVersion: '17.0',
            device: 'mobile',
            isBot: false,
            botName: null,
            model: 'Apple iPhone'
        });
        expect(parseUserAgent(CHROME_WIN)).toMatchObject({
            browser: 'Chrome',
            os: 'Windows',
            device: 'desktop'
        });
    });

    test('unrecognized user agents have no browser or os', () => {
        expect(parseUserAgent('curl/8.4.0')).toMatchObject({ browser: null, os: null });
    });

    test('bots', () => {
        expect(parseUserAgent(SLACKBOT).isBot).toBe(true);
        expect(parseUserAgent('').isBot).toBe(false);
    });
});

describe('sources', () => {
    test('referrer hosts', () => {
        expect(referrerHost('https://www.reddit.com/r/x')).toBe('reddit.com');
        expect(referrerHost('https://www.google.com./x')).toBe('google.com');
        expect(referrerHost('android-app://com.slack/')).toBe('com.slack');
        expect(referrerHost('nonsense')).toBeNull();
        expect(referrerHost('')).toBeNull();
    });

    test('known hosts, including subdomains', () => {
        expect(sourceForHost('t.co')).toBe('X');
        expect(sourceForHost('l.instagram.com')).toBe('Instagram');
        expect(sourceForHost('news.ycombinator.com')).toBe('Hacker News');
        expect(sourceForHost('com.slack')).toBe('Slack');
        expect(sourceForHost('example.org')).toBeNull();
    });

    test('priority: QR, utm_source, known site, host, Direct', () => {
        expect(deriveSource({ qr: true, utmSource: 'nl', host: 't.co' })).toBe('QR');
        expect(deriveSource({ qr: false, utmSource: 'nl', host: 't.co' })).toBe('nl');
        expect(deriveSource({ qr: false, utmSource: null, host: 't.co' })).toBe('X');
        expect(deriveSource({ qr: false, utmSource: null, host: 'blog.dev' })).toBe('blog.dev');
        expect(deriveSource({ qr: false, utmSource: null, host: null })).toBe('Direct');
    });
});

describe('enrichClick', () => {
    test('the short domain as referrer is Direct on a link, but kept on a site view', () => {
        const referrer = 'https://s.example/promo';
        expect(enrichClick({ ...base, referrer }, opts)).toMatchObject({
            referrer_host: null,
            source: 'Direct'
        });
        expect(enrichClick({ ...base, referrer, page: '/pricing' }, opts)).toMatchObject({
            referrer_host: 's.example',
            source: 's.example',
            page: '/pricing'
        });
        expect(
            enrichClick(
                { ...base, referrer: 'https://www.s.example/promo' },
                { ...opts, shortHost: 'www.s.example' }
            ).source
        ).toBe('Direct');
    });

    test('UTM from the click wins; other params become JSON', () => {
        const row = enrichClick(
            { ...base, query: 'utm_source=nl&utm_campaign=launch&ref=ig&v=2' },
            opts
        );
        expect(row).toMatchObject({
            utm_source: 'nl',
            utm_campaign: 'launch',
            source: 'nl',
            query: '{"ref":"ig","v":"2"}'
        });
    });

    test('a repeated param keeps each different value; a repeated UTM tag its first', () => {
        const row = enrichClick(
            { ...base, query: 'tag=redder&utm_source=a&tag=red&v=1&tag=red&utm_source=b' },
            opts
        );
        expect(row).toMatchObject({ utm_source: 'a', query: '{"tag":["redder","red"],"v":"1"}' });
        // A key can't grow without limit: 20 values in all, across every key.
        const many = Array.from({ length: 50 }, (_, i) => `n=${i}`).join('&');
        const { query } = enrichClick({ ...base, query: many }, opts);
        expect((JSON.parse(query ?? '') as { n: string[] }).n).toHaveLength(20);
    });

    test('params named like Object methods are kept', () => {
        const row = enrichClick({ ...base, query: 'toString=1&constructor=2&__proto__=3' }, opts);
        expect(row.query).toBe('{"toString":"1","constructor":"2","__proto__":"3"}');
    });

    test('keeps a short key distinct from a key truncated mid-emoji', () => {
        const key = 'a'.repeat(63);
        const longKey = `${key}😀`;
        const query = new URLSearchParams({ [key]: 'first', [longKey]: 'second' }).toString();
        const row = enrichClick({ ...base, query }, opts);
        expect(row.query).toBe(
            JSON.stringify({ [key]: 'first', [longKey.slice(0, 64)]: 'second' })
        );
    });

    test("destination UTM fills the columns but doesn't override the referrer source", () => {
        const row = enrichClick(
            { ...base, url: 'https://ex.com/?utm_source=bio', referrer: 'https://t.co/a' },
            opts
        );
        expect(row.utm_source).toBe('bio');
        expect(row.source).toBe('X');
    });

    test('QR, bots, geo cleanup and self-referrals', () => {
        const row = enrichClick(
            {
                ...base,
                qr: true,
                ua: SLACKBOT,
                country: 'XX',
                city: 'S%C3%A3o%20Paulo',
                referrer: 'https://s.example/x'
            },
            opts
        );
        expect(row).toMatchObject({
            via_qr: 1,
            source: 'QR',
            is_bot: 1,
            country: null,
            city: 'São Paulo',
            referrer_host: null,
            query: null
        });
    });

    test('visitor hash is stable across days and changes with IP or user agent', () => {
        const a = enrichClick(base, opts).visitor_hash;
        const b = enrichClick({ ...base, ts: base.ts + 30 * 86_400_000 }, opts).visitor_hash;
        expect(a).toBe(b);
        expect(enrichClick({ ...base, ip: '192.0.2.99' }, opts).visitor_hash).not.toBe(a);
        expect(enrichClick({ ...base, ua: 'curl/8.0' }, opts).visitor_hash).not.toBe(a);
        expect(enrichClick({ ...base, ip: '' }, opts).visitor_hash).toBeNull();
    });
});
