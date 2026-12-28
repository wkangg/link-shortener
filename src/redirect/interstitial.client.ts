// The device probes. Runs in the visitor's browser: interstitial.macro.ts bundles and
// minifies it, and interstitial.ts puts it in the page. Nothing here is polyfilled, so keep
// to syntax and built-ins that older browsers have (no `?.`, `??`, `.at()` or `replaceAll`).
// Every probe is optional: an API that's missing or throws just leaves its field out.

import { CODECS as CODEC_LIST, FONTS } from '../shared/probes.ts';

// Defined by the page around this script (interstitialHtml and trackerJs).
/** The destination; null on a tracked site's page, which isn't left. */
declare const D: string | null;
/** The click token. */
declare const T: string;
/** Where to report. */
declare const P: string;
/** Whether to report before leaving (the link's track_mode is 'complete'). */
declare const C: 0 | 1;
/** From report.ts. */
declare function report(url: string, body: string): void;

/** APIs that TypeScript's DOM types leave out: not standard, or only in some browsers. */
interface ExtraNavigator {
    bluetooth?: { getAvailability?: () => Promise<boolean> };
    brave?: { isBrave?: unknown };
    connection?: {
        type?: string;
        effectiveType?: string;
        downlink?: number;
        rtt?: number;
        saveData?: boolean;
    };
    deviceMemory?: number;
    doNotTrack?: string | null;
    duckduckgo?: unknown;
    getBattery?: () => Promise<{ level: number; charging: boolean }>;
    globalPrivacyControl?: boolean;
    gpu?: { requestAdapter: () => Promise<GpuAdapter | null> };
    keyboard?: { getLayoutMap?: () => Promise<Map<string, string>> };
    oscpu?: string;
    userAgentData?: {
        platform: string;
        getHighEntropyValues?: (hints: string[]) => Promise<HighEntropyValues>;
    };
}
interface GpuInfo {
    vendor?: string;
    architecture?: string;
    device?: string;
    description?: string;
}
interface GpuAdapter {
    info?: GpuInfo;
    requestAdapterInfo?: () => Promise<GpuInfo>;
}
interface HighEntropyValues {
    platformVersion?: string;
    fullVersionList?: { brand: string; version: string }[];
    model?: string;
    architecture?: string;
    bitness?: string;
    wow64?: boolean;
    formFactors?: string[];
}
interface ExtraWindow {
    chrome?: unknown;
    doNotTrack?: string;
    opr?: unknown;
    webkitOfflineAudioContext?: typeof OfflineAudioContext;
}

// Only retyped, to add those: these are still the browser's globals.
declare const navigator: Omit<Navigator, keyof ExtraNavigator> & ExtraNavigator;
declare const window: Omit<Window & typeof globalThis, keyof ExtraWindow> & ExtraWindow;
declare const document: Document & { prerendering?: boolean };
declare const performance: Performance & { memory?: { jsHeapSizeLimit: number } };

/** The report. The server validates each field (analytics/enrich.ts). */
interface Signals extends Record<string, unknown> {
    t: string;
    automation?: string[];
    permissions?: Record<string, string>;
    visibility?: string;
}

const CODECS = CODEC_LIST.map(([mime]) => mime);

/** Key positions read from the keyboard layout map, in US QWERTY order. */
const KEYS = [
    ...[...'QWERTYUIOP'].map(k => `Key${k}`),
    'BracketLeft',
    'BracketRight',
    ...[...'ASDFGHJKL'].map(k => `Key${k}`),
    'Semicolon',
    'Quote',
    ...[...'ZXCVBNM'].map(k => `Key${k}`),
    'Comma',
    'Period',
    'Slash'
];

const n = navigator;
const s: Signals = { t: T };
let sent = false;
let left = false;
let probed = false;
let pending = 0;

function tryit<R>(f: () => R): R | undefined {
    try {
        return f();
    } catch {
        // Not in this browser, or blocked.
    }
}

function hash(text: string): string {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
}

// Speed mode starts navigation immediately, even if that stops the animation frames
// needed to measure refresh rate. The page stays up until the destination responds
// (for good, if it's a download), and pagehide sends what was collected by then.
function go() {
    if (left) return;
    left = true;
    if (D) location.replace(D);
    // The synchronous probes wait for the refresh rate's frames (they'd block them), at
    // most 0.1 s; they always wait a task, since the browser only sends the destination
    // request once this one yields.
    setTimeout(runProbe, 100);
}

// The async probes get 0.5 s after the synchronous ones, which hold up the main thread.
// A prerender gets 2 s, since the browser holds some APIs until the page is shown (any
// longer and it meets the 3 s meta refresh, which would cancel it before it reports).
let cap: () => void;
let capTimer: ReturnType<typeof setTimeout> | undefined;
const capped = new Promise<void>(resolve => {
    cap = resolve;
});
function runProbe() {
    if (probed) return;
    probed = true;
    tryit(probe);
    capTimer = setTimeout(cap, document.prerendering ? 2000 : 500);
}

// Complete mode (C) probes and reports first, then leaves (send() calls go()); the
// timer still sends the visitor on if something stalls, before the 3 s meta refresh.
function leaveWhenReported() {
    if (sent) go();
    else setTimeout(go, 1500);
}

// A prerendered page leaves only once it's shown (leaving now would cancel the prerender),
// but probes and reports right away, so a prerender that's never shown is still reported.
// Once shown, the probes the browser held get 0.5 s more, and it counts as shown.
if (document.prerendering) {
    document.addEventListener(
        'prerenderingchange',
        () => {
            clearTimeout(capTimer);
            setTimeout(cap, 500);
            if (s.visibility === 'prerender') s.visibility = document.visibilityState;
            if (C) leaveWhenReported();
            else go();
        },
        { once: true }
    );
    setTimeout(runProbe, 0);
} else if (C) {
    // After the first paint, so the visitor sees the page rather than a blank one.
    requestAnimationFrame(() => {
        setTimeout(runProbe, 0);
    });
    setTimeout(runProbe, 100);
    leaveWhenReported();
} else if (!D && document.visibilityState === 'visible') {
    // Only a tracked site's own page waits for paint here. It has no destination.
    requestAnimationFrame(() => {
        setTimeout(go, 0);
    });
    setTimeout(go, 100);
} else {
    go();
}
addEventListener('pagehide', send);
// Chromium fires freeze before it freezes or discards a background page.
document.addEventListener('freeze', send);
// A hidden page may be suspended or discarded without pagehide (an app hand-off, or a
// phone switching apps), so report then. Complete mode on desktop keeps probing
// through a tab switch instead: desktop browsers keep background tabs running.
document.addEventListener('visibilitychange', () => {
    if (
        document.visibilityState === 'hidden' &&
        (!C || tryit(() => matchMedia('(pointer: coarse)').matches))
    ) {
        send();
    }
});

const bait = document.createElement('div');
// Each class needs a generic EasyList hiding rule (##.ad_banner etc.); filter lists drop old bait names.
bait.className = 'ad_banner ad-slot ad-unit';
bait.style.cssText = 'position:absolute;left:-999px;width:1px;height:1px';
// textContent, not innerHTML: a site enforcing Trusted Types rejects HTML strings.
bait.textContent = '\u00A0';
document.body.append(bait);

const refresh = tryit(refreshRate);
// Started before the synchronous probes so the browser works on them meanwhile.
// Each start is wrapped: an API that throws (a stub from a privacy extension) loses only its field.
const tasks: unknown[] = [
    tryit(hints),
    refresh,
    tryit(biometrics),
    tryit(keyboard),
    tryit(audio),
    tryit(voices),
    tryit(devices),
    tryit(permissions),
    tryit(webgpu),
    tryit(battery),
    tryit(() =>
        incognito().then(v => {
            if (v !== null) s.incognito = v;
        })
    ),
    tryit(quota),
    new Promise<void>(resolve => {
        setTimeout(() => {
            tryit(checkBait);
            resolve();
        }, 30);
    })
];

function checkBait() {
    const cs = getComputedStyle(bait);
    s.adBlocker = !bait.offsetHeight || cs.display === 'none' || cs.visibility === 'hidden';
    // A tracked site's page stays open, so it shouldn't keep the bait.
    bait.remove();
}

async function track(task: unknown) {
    pending++;
    try {
        await task;
    } catch {
        // Its field stays out.
    }
    pending--;
}
// Bluetooth can take seconds. In Complete mode count it for partial reports, but
// don't hold up navigation once the other checks finish.
const bluetooth = tryit(() => {
    if (!n.bluetooth || !n.bluetooth.getAvailability) return;
    return n.bluetooth.getAvailability().then(v => {
        s.bluetooth = v;
    });
});
if (bluetooth) {
    if (C) void track(bluetooth);
    else tasks.push(bluetooth);
}

// The synchronous probes.
function probe() {
    s.screen = `${screen.width}x${screen.height}@${Math.round(devicePixelRatio * 100) / 100}`;
    s.display = `${screen.availWidth}x${screen.availHeight}x${screen.colorDepth}`;
    s.orientation = tryit(() => screen.orientation.type);
    s.timezone = tryit(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
    s.language = n.language;
    s.memory = n.deviceMemory;
    s.cores = n.hardwareConcurrency;
    s.touch = n.maxTouchPoints;
    if (typeof n.webdriver === 'boolean') s.webdriver = n.webdriver;
    const c = n.connection;
    if (c) {
        s.connection = c.type && c.type !== 'unknown' ? c.type : c.effectiveType;
        s.downlink = c.downlink;
        s.rtt = c.rtt;
        if (typeof c.saveData === 'boolean') s.saveData = c.saveData;
    }
    s.gpu = tryit(() => {
        const g = webglContext();
        if (!g) return;
        const x = g.getExtension('WEBGL_debug_renderer_info');
        const renderer: unknown = g.getParameter(x ? x.UNMASKED_RENDERER_WEBGL : g.RENDERER);
        lose(g);
        return renderer;
    });
    s.codecs = tryit(() => {
        const video = document.createElement('video');
        const sound = document.createElement('audio');
        const source = window.MediaSource;
        return CODECS.map(type => {
            const plays = (type.startsWith('audio/') ? sound : video).canPlayType(type);
            const digit = plays === 'probably' ? 2 : plays === 'maybe' ? 1 : 0;
            return (
                digit + (source && source.isTypeSupported && source.isTypeSupported(type) ? 3 : 0)
            );
        }).join('');
    });
    s.fonts = tryit(() => {
        const x = context2d(document.createElement('canvas'));
        const width = (font: string) => {
            x.font = `72px ${font}`;
            return x.measureText('mmmmmmmmmmlli10OQ@#').width;
        };
        const bases = ['monospace', 'sans-serif', 'serif'].map(name => ({
            name,
            width: width(name)
        }));
        return FONTS.map(font =>
            bases.some(base => width(`'${font}',${base.name}`) !== base.width) ? 1 : 0
        ).join('');
    });
    // Dark mode is reported on its own, outside the fingerprint: auto dark mode flips it by time of day.
    s.darkMode = tryit(() => matches('(prefers-color-scheme: dark)'));
    s.settings = tryit(() =>
        [
            n.cookieEnabled,
            n.doNotTrack === '1' || window.doNotTrack === '1',
            n.globalPrivacyControl,
            n.pdfViewerEnabled,
            matches('(prefers-reduced-motion: reduce)'),
            matches('(prefers-contrast: more)'),
            matches('(forced-colors: active)'),
            matches('(prefers-reduced-transparency: reduce)'),
            matches('(inverted-colors: inverted)')
        ]
            .map(on => (on ? 1 : 0))
            .join('')
    );
    s.viewport = `${innerWidth}x${innerHeight}`;
    if (n.languages) s.languages = tryit(() => [...n.languages].slice(0, 20));
    // Chromium only; TypeScript's DOM types leave it out.
    const { isExtended } = screen as Screen & { isExtended?: boolean };
    if (typeof isExtended === 'boolean') s.multiMonitor = isExtended;
    // Regional formats. The sample date is formatted in UTC so the timezone isn't counted twice.
    s.intl = tryit(() => {
        const o = Intl.DateTimeFormat().resolvedOptions();
        return {
            locale: o.locale,
            calendar: o.calendar,
            numbering: o.numberingSystem,
            hourCycle: Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions()
                .hourCycle,
            date: new Date(Date.UTC(2001, 1, 3, 16, 5, 6)).toLocaleString(undefined, {
                timeZone: 'UTC'
            }),
            number: (1234567.891).toLocaleString()
        };
    });
    s.webgl = tryit(() => {
        const g = webglContext();
        if (!g) return;
        const get = (name: number): unknown => g.getParameter(name);
        const pair = (name: number) => {
            const v = g.getParameter(name) as ArrayLike<number>;
            return `${v[0]}-${v[1]}`;
        };
        const x = g.getExtension('WEBGL_debug_renderer_info');
        const f = g.getShaderPrecisionFormat(g.FRAGMENT_SHADER, g.HIGH_FLOAT);
        if (!f) return;
        const attributes = g.getContextAttributes();
        if (!attributes) return;
        const o = {
            version: get(g.VERSION),
            shading: get(g.SHADING_LANGUAGE_VERSION),
            vendor: get(x ? x.UNMASKED_VENDOR_WEBGL : g.VENDOR),
            maxTexture: get(g.MAX_TEXTURE_SIZE),
            maxCubeMap: get(g.MAX_CUBE_MAP_TEXTURE_SIZE),
            maxRenderbuffer: get(g.MAX_RENDERBUFFER_SIZE),
            maxViewport: pair(g.MAX_VIEWPORT_DIMS),
            textureUnits: get(g.MAX_TEXTURE_IMAGE_UNITS),
            vertexTextureUnits: get(g.MAX_VERTEX_TEXTURE_IMAGE_UNITS),
            combinedTextureUnits: get(g.MAX_COMBINED_TEXTURE_IMAGE_UNITS),
            vertexAttribs: get(g.MAX_VERTEX_ATTRIBS),
            varyingVectors: get(g.MAX_VARYING_VECTORS),
            vertexUniforms: get(g.MAX_VERTEX_UNIFORM_VECTORS),
            fragmentUniforms: get(g.MAX_FRAGMENT_UNIFORM_VECTORS),
            lineWidth: pair(g.ALIASED_LINE_WIDTH_RANGE),
            pointSize: pair(g.ALIASED_POINT_SIZE_RANGE),
            precision: `${f.precision},${f.rangeMin},${f.rangeMax}`,
            antialias: attributes.antialias,
            extensions: g.getSupportedExtensions()
        };
        lose(g);
        return o;
    });
    s.mediaFeatures = tryit(() => {
        const pick = (feature: string, values: string[]) =>
            values.find(value => matches(`(${feature}: ${value})`));
        return {
            gamut: pick('color-gamut', ['rec2020', 'p3', 'srgb']),
            hdr: matches('(dynamic-range: high)'),
            pointer: pick('pointer', ['fine', 'coarse', 'none']),
            anyPointer: pick('any-pointer', ['fine', 'coarse', 'none']),
            hover: matches('(hover: hover)'),
            anyHover: matches('(any-hover: hover)'),
            monochrome: matches('(monochrome)')
        };
    });
    // Drawn twice: browsers that add noise to canvas reads (Brave, Firefox, Safari private) differ.
    s.canvas = tryit(() => {
        const first = drawCanvas();
        return first === drawCanvas() ? first : 'randomized';
    });
    // Floating-point quirks of the JS engine and the OS math library.
    s.math = tryit(() =>
        hash(
            [
                Math.acos(0.123),
                Math.acosh(1e308),
                Math.asinh(1),
                Math.atanh(0.5),
                Math.cbrt(100),
                Math.cosh(1),
                Math.expm1(1),
                Math.log1p(10),
                Math.sinh(1),
                Math.tan(-1e300),
                Math.tanh(1),
                Math.PI ** -100
            ].join(',')
        )
    );
    // The newest emoji version the system font draws: a supported emoji has colored pixels.
    s.emoji = tryit(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 20;
        canvas.height = 20;
        const x = context2d(canvas, { willReadFrequently: true });
        let newest = 0;
        x.font = '16px sans-serif';
        x.textBaseline = 'top';
        for (const [version, emoji] of [
            [11, '\u{1F970}'],
            [12, '\u{1F971}'],
            [13, '\u{1F972}'],
            [14, '\u{1FAE0}'],
            [15, '\u{1FAE8}'],
            [16, '\u{1FAE9}']
        ] as const) {
            x.clearRect(0, 0, 20, 20);
            x.fillStyle = '#000';
            x.fillText(emoji, 0, 0);
            const { data } = x.getImageData(0, 0, 20, 20);
            for (let i = 0; i < data.length; i += 4) {
                if (data[i + 3] && (data[i] !== data[i + 1] || data[i + 1] !== data[i + 2])) {
                    newest = version;
                    break;
                }
            }
        }
        return newest;
    });
    // How the click happened: a fresh tab (history 1) usually means opened from an app.
    s.historyLength = history.length;
    s.visibility = document.prerendering ? 'prerender' : document.visibilityState;
    s.navType = tryit(
        () => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).type
    );
    s.opener = Boolean(window.opener);
    // Not on a tracked site's page: the loader already sent it (as r), where secrets are dropped.
    if (D && document.referrer) s.pageReferrer = document.referrer.slice(0, 500);
    // The real browser behind a Chrome-like user agent.
    s.brand = tryit(() => {
        if (n.brave && typeof n.brave.isBrave === 'function') return 'Brave';
        if (n.duckduckgo) return 'DuckDuckGo';
        if (window.opr || n.userAgent.includes(' OPR/')) return 'Opera';
        const root = getComputedStyle(document.documentElement);
        return root.getPropertyValue('--arc-palette-title') ? 'Arc' : undefined;
    });
    s.navPlatform = n.platform;
    s.vendor = n.vendor;
    s.oscpu = n.oscpu;
    // Leftovers from automation tools, and headless-browser tells.
    s.automation = tryit(() => {
        const found = [
            '__webdriver_evaluate',
            '__selenium_unwrapped',
            '__webdriver_script_fn',
            '__driver_evaluate',
            '__fxdriver_unwrapped',
            '_Selenium_IDE_Recorder',
            '_selenium',
            'calledSelenium',
            '__nightmare',
            'callPhantom',
            '_phantom',
            'domAutomation',
            'domAutomationController',
            '__playwright__binding__',
            '__pwInitScripts',
            '__puppeteer_evaluation_script__'
        ].filter(key => key in window);
        const keys = [
            ...Object.getOwnPropertyNames(window),
            ...Object.getOwnPropertyNames(document)
        ];
        if (keys.some(key => key.includes('cdc_'))) found.push('chromedriver');
        if (n.userAgent.includes('HeadlessChrome')) found.push('HeadlessChrome');
        const chrome = n.userAgent.includes('Chrome/') && !n.userAgent.includes('Mobile');
        if (chrome && !window.chrome) found.push('no window.chrome');
        if (chrome && n.plugins && n.plugins.length === 0) found.push('no plugins');
        if (outerWidth === 0 && outerHeight === 0) found.push('zero outer window');
        if (n.languages && n.languages.length === 0) found.push('no languages');
        return found;
    });
    // Timer resolution: Tor and Firefox's resist-fingerprinting round it coarsely.
    s.timerMs = tryit(() => {
        const start = performance.now();
        const next = (after: number, deadline: number) => {
            let t = performance.now();
            while (t === after && t - start < deadline) t = performance.now();
            return t;
        };
        const a = next(start, 20);
        const b = next(a, 40);
        return Math.round((b - a) * 1000) / 1000;
    });
    // A fixed workload, for a rough device speed (lower is faster).
    s.cpuMs = tryit(() => {
        const start = performance.now();
        let x = 0;
        for (let i = 0; i < 1e6; i++) x += Math.sqrt(i) * Math.sin(i);
        // Uses x, so the engine can't skip the loop.
        return x === -1 ? 0 : Math.round((performance.now() - start) * 10) / 10;
    });
    if (performance.memory) s.heapLimit = performance.memory.jsHeapSizeLimit;
    // User display settings: default font size, scrollbar width, browser frame.
    s.fontSize = tryit(() => {
        const { fontSize } = getComputedStyle(document.documentElement);
        // Empty in a hidden Firefox iframe.
        return fontSize ? Number(fontSize.replace('px', '')) : undefined;
    });
    s.scrollbar = tryit(() => {
        const box = document.createElement('div');
        box.style.cssText = 'position:absolute;top:-999px;width:100px;height:100px;overflow:scroll';
        document.body.append(box);
        const width = box.offsetWidth - box.clientWidth;
        box.remove();
        return width;
    });
    s.outer = `${outerWidth}x${outerHeight}`;
    s.blockedStorage = tryit(() => {
        const blocked: string[] = [];
        for (const kind of ['localStorage', 'sessionStorage'] as const) {
            const key = `_t${Math.random().toString(36).slice(2)}`;
            try {
                window[kind].setItem(key, '1');
                window[kind].removeItem(key);
            } catch {
                blocked.push(kind);
            }
        }
        if (!window.indexedDB) blocked.push('indexedDB');
        return blocked;
    });
}

function matches(query: string): boolean {
    return matchMedia(query).matches;
}

/** Throws without a 2D context, which leaves the probe's field out. */
function context2d(canvas: HTMLCanvasElement, options?: CanvasRenderingContext2DSettings) {
    const context = canvas.getContext('2d', options);
    if (!context) throw new Error('No 2D context');
    return context;
}

function drawCanvas(): string {
    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 60;
    const x = context2d(canvas);
    const text = 'Cwm fjordbank glyphs vext quiz \u{1F603}';
    x.textBaseline = 'top';
    x.font = '14px Arial';
    x.fillStyle = '#f60';
    x.fillRect(100, 1, 62, 20);
    x.fillStyle = '#069';
    x.fillText(text, 2, 15);
    x.fillStyle = 'rgba(102,204,0,0.7)';
    x.fillText(text, 4, 17);
    x.globalCompositeOperation = 'multiply';
    x.fillStyle = '#f0f';
    x.beginPath();
    x.arc(50, 50, 50, 0, Math.PI * 2, true);
    x.closePath();
    x.fill();
    return hash(canvas.toDataURL());
}

function webglContext() {
    return document.createElement('canvas').getContext('webgl');
}

/** Frees a probe's WebGL context now, rather than holding one of the page's few. */
function lose(g: WebGLRenderingContext) {
    tryit(() => {
        const extension = g.getExtension('WEBGL_lose_context');
        if (extension) extension.loseContext();
    });
}

async function incognito(): Promise<boolean | null> {
    const { storage } = n;
    if (!storage) return null;
    if (n.userAgent.includes('Chrom') && storage.estimate) {
        const heap = (performance.memory && performance.memory.jsHeapSizeLimit) || 536870912;
        const { quota = Number.NaN } = await storage.estimate();
        return quota < heap * 2;
    }
    if (!storage.getDirectory) return null;
    const directory = storage.getDirectory();
    try {
        await directory;
        return false;
    } catch {
        return true;
    }
}

async function biometrics() {
    const credential = window.PublicKeyCredential;
    if (credential && credential.isUserVerifyingPlatformAuthenticatorAvailable) {
        s.biometrics = await credential.isUserVerifyingPlatformAuthenticatorAvailable();
    }
}

async function battery() {
    if (!n.getBattery) return;
    const { level, charging } = await n.getBattery();
    s.battery = Math.round(level * 100);
    s.charging = charging;
}

async function quota() {
    if (!n.storage || !n.storage.estimate) return;
    const estimate = await n.storage.estimate();
    s.quota = estimate.quota;
}

async function hints() {
    const u = n.userAgentData;
    if (!u || !u.getHighEntropyValues) return;
    const h = await u.getHighEntropyValues([
        'platformVersion',
        'fullVersionList',
        'model',
        'architecture',
        'bitness',
        'wow64',
        'formFactors'
    ]);
    const version = Number((h.platformVersion || '').split('.')[0]) || 0;
    // Windows reports 13+ for Windows 11 and 1-10 for Windows 10.
    const platform =
        u.platform === 'Windows'
            ? version >= 13
                ? 'Windows 11'
                : 'Windows 10'
            : u.platform + (h.platformVersion ? ` ${h.platformVersion}` : '');
    if (platform) s.platform = platform;
    // The User-Agent header only has the major version; this has the full one.
    const brands = (h.fullVersionList || []).filter(b => !/Not.?A.?Brand/i.test(b.brand));
    if (brands.length > 0) {
        s.browserVersion = brands.map(b => `${b.brand} ${b.version}`).join(', ');
    }
    // The User-Agent header no longer names Android phones; client hints still do.
    if (h.model) s.model = h.model;
    s.architecture = h.architecture;
    s.bitness = h.bitness;
    s.wow64 = h.wow64;
    s.formFactors = h.formFactors;
}

function refreshRate(): Promise<void> | null {
    if (document.visibilityState !== 'visible') return null;
    return new Promise(resolve => {
        const times: number[] = [];
        function frame(time: number) {
            times.push(time);
            if (times.length < 7) {
                requestAnimationFrame(frame);
                return;
            }
            // The gaps between frames, without the first.
            const gaps = times.slice(2).map((t, i) => t - (times[i + 1] as number));
            gaps.sort((a, b) => a - b);
            s.refreshHz = Math.round(1000 / (gaps[gaps.length >> 1] as number));
            resolve();
        }
        requestAnimationFrame(frame);
    });
}

async function keyboard() {
    const k = n.keyboard;
    if (!k || !k.getLayoutMap) return;
    const layout = await k.getLayoutMap();
    s.keyboard = KEYS.map(key => layout.get(key) || '?').join('');
}

async function audio() {
    const Context = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!Context) return;
    const context = new Context(1, 5000, 44100);
    const oscillator = context.createOscillator();
    const compressor = context.createDynamicsCompressor();
    oscillator.type = 'triangle';
    oscillator.frequency.value = 10000;
    compressor.threshold.value = -50;
    compressor.knee.value = 40;
    compressor.ratio.value = 12;
    compressor.attack.value = 0;
    compressor.release.value = 0.25;
    oscillator.connect(compressor);
    compressor.connect(context.destination);
    oscillator.start(0);
    const rendered = await context.startRendering();
    let sum = 0;
    for (const sample of rendered.getChannelData(0).subarray(4500, 5000)) sum += Math.abs(sample);
    s.audio = String(sum);
}

function voices(): Promise<void> | null {
    const synthesis = window.speechSynthesis;
    if (!synthesis) return null;
    const take = () => {
        const list = synthesis.getVoices();
        if (list.length > 0) {
            s.voices = list.slice(0, 100).map(v => v.name + (v.lang ? ` (${v.lang})` : ''));
        }
        return list.length > 0;
    };
    // Some browsers load the list asynchronously.
    if (take()) return null;
    return new Promise(resolve => {
        synthesis.addEventListener('voiceschanged', () => {
            take();
            resolve();
        });
    });
}

async function devices() {
    const media = n.mediaDevices;
    if (!media || !media.enumerateDevices) return;
    const counts = { cameras: 0, microphones: 0, speakers: 0 };
    for (const { kind } of await media.enumerateDevices()) {
        if (kind === 'videoinput') counts.cameras++;
        else if (kind === 'audioinput') counts.microphones++;
        else if (kind === 'audiooutput') counts.speakers++;
    }
    s.mediaDevices = counts;
}

async function permissions() {
    const api = n.permissions;
    if (!api || !api.query) return;
    const states: Record<string, string> = {};
    await Promise.all(
        [
            'geolocation',
            'notifications',
            'camera',
            'microphone',
            'persistent-storage',
            'midi',
            'clipboard-read'
        ].map(async name => {
            try {
                const status = await api.query({ name: name as PermissionName });
                states[name] = status.state;
            } catch {
                // Not a permission this browser knows.
            }
        })
    );
    s.permissions = states;
}

async function webgpu() {
    if (!n.gpu) return;
    const adapter = await n.gpu.requestAdapter();
    if (!adapter) return;
    const info =
        adapter.info || (adapter.requestAdapterInfo && (await adapter.requestAdapterInfo()));
    if (!info) return;
    s.webgpu = {
        vendor: info.vendor,
        architecture: info.architecture,
        device: info.device,
        description: info.description
    };
}

// Sent once (the server takes one report per token): when the tasks finish or
// 0.5 s after the synchronous ones, or earlier if the page is going away.
function send() {
    if (sent) return;
    sent = true;
    // A hidden page may run the probe timer only once a second; never report without them.
    runProbe();
    // Headless Chrome denies notifications while the permission API still says "prompt".
    if (
        s.automation &&
        window.Notification &&
        Notification.permission === 'denied' &&
        s.permissions &&
        s.permissions.notifications === 'prompt'
    ) {
        s.automation.push('notification permission mismatch');
    }
    // Unfinished probes, including best-effort Bluetooth, leave their fields out.
    s.partial = pending > 0;
    // Compared with the server's clock when the report arrives.
    s.clock = Date.now();
    report(P, JSON.stringify(s));
    if (C && !document.prerendering) go();
}

// Once the refresh rate has its frames (or isn't measured), the synchronous probes can run.
void Promise.resolve(refresh)
    .catch(() => {})
    .then(() => {
        if (left) setTimeout(runProbe, 0);
    });
void Promise.race([Promise.all(tasks.map(task => track(task))), capped]).then(send);
