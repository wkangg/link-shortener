import { type MouseEvent, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';

import { prefersReducedMotion } from './motion.ts';

const listeners = new Set<() => void>();

/** The pathname the page last rendered, to tell a page change from a query change. */
let renderedPath = location.pathname;

// Back and forward restore their scroll position here rather than in the browser, which
// does it as soon as `popstate` fires: against the page being left, before a transition
// renders the one it belongs to.
history.scrollRestoration = 'manual';

/** Where scroll positions outlive a reload: per tab, like the history they belong to. */
const SCROLL_STORE = 'scroll-positions';
/** How many entries' positions are saved, most recently left first. */
const SCROLL_SAVED = 200;

/** How far each history entry was scrolled when it was left, by the key in its state. */
const scrollOf = new Map<number, number>(readScrollPositions());

function readScrollPositions(): [number, number][] {
    try {
        const saved: unknown = JSON.parse(sessionStorage.getItem(SCROLL_STORE) ?? '[]');
        return Array.isArray(saved) ? (saved as [number, number][]) : [];
    } catch {
        return [];
    }
}
// Started from the clock so entries from before a reload, which keep their keys, don't clash.
let nextKey = Date.now();

/** The current history entry's key, giving it one if it has none (the first page loaded). */
function entryKey(): number {
    const key: unknown = (history.state as { key?: unknown } | null)?.key;
    if (typeof key === 'number') return key;
    const fresh = nextKey++;
    history.replaceState({ key: fresh }, '');
    return fresh;
}

let currentKey = entryKey();
/**
 * The entry whose page is on screen. It trails `currentKey` for the frame before a
 * transition's update runs, when the scroll position still belongs to the page being left.
 */
let renderedKey = currentKey;
let renderedLocation = { url: location.pathname + location.search, entry: renderedKey };

/**
 * Remembers how far the page on screen is scrolled, as its entry's most recent position.
 * While a position is still being restored, that's the one it's on its way to.
 */
function rememberScroll() {
    scrollOf.delete(renderedKey);
    scrollOf.set(renderedKey, restoringTo ?? scrollY);
}

// Leaving or reloading the page saves where every entry was, the current one included.
// Hidden tabs are saved too: mobile browsers can discard them without a `pagehide`.
function saveScroll() {
    rememberScroll();
    try {
        const recent = [...scrollOf].slice(-SCROLL_SAVED);
        sessionStorage.setItem(SCROLL_STORE, JSON.stringify(recent));
    } catch {
        // Storage is off or full; positions just don't survive the reload.
    }
}
addEventListener('pagehide', saveScroll);
addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') saveScroll();
});

/** Stops scrolling toward a position being restored, if that's still going. */
let stopRestoring = () => {};
/** The position being restored, until it's reached, the user scrolls, or a navigation. */
let restoringTo: number | undefined;

/** Stops restoring and forgets the target: the page is now wherever it's scrolled to. */
function settleScroll() {
    stopRestoring();
    restoringTo = undefined;
    removeEventListener('scroll', onScrollAfterInput);
}

/** Where the page was when the user's input stopped a restore. */
let inputAt = 0;

/**
 * Settles once the user scrolls after stopping a restore. The restore's own last scroll can
 * still fire its event a frame later, so only a scroll that moves the page counts.
 */
function onScrollAfterInput() {
    if (Math.abs(scrollY - inputAt) >= 1) settleScroll();
}

/** Where the scroll was when the old page's snapshot was taken, during a transition. */
let snapshotAt: number | undefined;

/** Keeps the old page where it was on screen, however far the scroll has moved since. */
function placeOldPage() {
    if (snapshotAt === undefined) return;
    document.documentElement.style.setProperty('--page-shift', `${scrollY - snapshotAt}px`);
}

/**
 * Scrolls to `top`. A page whose data is still loading (after a reload, or going back to one
 * with nothing kept) can be too short to get there, so this scrolls again each time the page
 * grows, until it arrives, the user scrolls or navigates, or 5 s pass.
 */
function restoreScroll(top: number) {
    settleScroll();
    scrollTo(0, top);
    if (Math.abs(scrollY - top) < 1) return;

    const stopOn = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const;
    const attempt = () => {
        scrollTo(0, top);
        // Data arriving mid-fade scrolls the new page on, and the old one with it otherwise.
        placeOldPage();
        if (Math.abs(scrollY - top) < 1) settleScroll();
    };
    // The user taking over stops the scrolling, but a click or key may be on its way to a link
    // or Back: `top` stays the position to save for this page until they actually scroll.
    const onInput = () => {
        stopRestoring();
        inputAt = scrollY;
        addEventListener('scroll', onScrollAfterInput, { passive: true });
    };
    const observer = new ResizeObserver(attempt);
    const timer = setTimeout(settleScroll, 5000);
    restoringTo = top;
    stopRestoring = () => {
        observer.disconnect();
        clearTimeout(timer);
        for (const type of stopOn) removeEventListener(type, onInput);
        stopRestoring = () => {};
    };
    for (const type of stopOn) addEventListener(type, onInput, { passive: true });
    observer.observe(document.documentElement);
}

const reloadedTop = scrollOf.get(currentKey);
if (reloadedTop) restoreScroll(reloadedTop);

/** The bottom of the nav, in page coordinates. */
function navBottom(): number {
    const nav = document.querySelector('.topbar nav');
    return nav ? nav.getBoundingClientRect().bottom + scrollY : 0;
}

/**
 * Re-renders subscribers, then scrolls to `top` if given. A change of page runs inside a view
 * transition, so the old page fades out where it was as the new one rises in
 * (`::view-transition-*(page)` in styles.css). Query changes and URL replacements update in
 * place, as do history navigations the browser already animated, like a back swipe in Safari.
 */
function notify(top?: number, skipAnimation = false) {
    // Callers have saved this page's position (rememberScroll) by now.
    settleScroll();
    // A click missed while an earlier transition was set up is overtaken by this navigation.
    missedClick = undefined;
    // A transition still waiting to update has nothing left to animate: its update renders
    // where this navigation goes, and this one animates (or doesn't) itself.
    latest?.skipTransition();
    const navigation = ++navigations;
    const pageChanged = location.pathname !== renderedPath;
    const update = () => {
        // A transition's update runs a frame later. If another navigation came in first, that
        // one renders and scrolls; rendering here would put its page into its old snapshot.
        if (navigation !== navigations) return;
        renderedPath = location.pathname;
        renderedKey = currentKey;
        renderedLocation = { url: renderedPath + location.search, entry: renderedKey };
        // Rendered now rather than on React's schedule, so there's a page to scroll.
        flushSync(() => {
            for (const listener of listeners) listener();
        });
        if (top !== undefined) restoreScroll(top);
    };
    if (!pageChanged || skipAnimation || !document.startViewTransition || prefersReducedMotion()) {
        update();
        return;
    }

    const root = document.documentElement;
    const from = scrollY;
    const to = top ?? from;
    // The pill only slides when the nav is on screen and stays put. When the scroll changes,
    // the nav moves straight to its new place and the pill and labels would drift off it;
    // off screen, they'd fly in from wherever it was. Set before the old snapshot.
    const bottom = navBottom();
    root.toggleAttribute('data-nav-still', Math.abs(from - to) >= 1 || from >= bottom);

    settingUp = true;
    const transition = document.startViewTransition(() => {
        update();
        // The page layer is drawn where the new page is; this keeps the old one where it was.
        // Measured after scrolling, which falls short of `to` while the page is loading.
        if (navigation !== navigations) return;
        snapshotAt = from;
        placeOldPage();
    });
    void transition.ready
        .catch(() => {})
        .finally(() => {
            // A newer transition skips this one and is set up itself.
            if (latest !== transition) return;
            settingUp = false;
            replayMissedClick(from);
        });
    void transition.finished.finally(() => {
        // A newer transition skips this one and sets these for itself.
        if (latest !== transition) return;
        snapshotAt = undefined;
        root.style.removeProperty('--page-shift');
        root.removeAttribute('data-nav-still');
    });
    latest = transition;
}

let latest: ViewTransition | undefined;
/** Counts navigations, so a late update can tell whether a newer one has started. */
let navigations = 0;

/**
 * Whether a transition is being set up. From the old page's snapshot until the new one's,
 * the browser hit-tests every click to <html> (styles.css lets them through after that), so
 * clicking the tabs in quick succession would lose the clicks landing in between.
 */
let settingUp = false;
/** Where a click landed while a transition was being set up, to replay once it's running. */
let missedClick: { x: number; y: number } | undefined;

document.addEventListener(
    'click',
    event => {
        const plain =
            event.button === 0 &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.shiftKey &&
            !event.altKey;
        // Modified clicks (new tab and so on) aren't replayed: the replay can only navigate here.
        if (settingUp && plain && event.target === document.documentElement) {
            missedClick = { x: event.clientX, y: event.clientY };
        }
    },
    true
);

/**
 * Clicks the header link a click missed during setup was on, now that it can be hit. The
 * click was aimed at the old page as scrolled at `scrolledTo`; if the new one is scrolled
 * elsewhere, something else is at that point, so it's dropped.
 */
function replayMissedClick(scrolledTo: number) {
    const missed = missedClick;
    missedClick = undefined;
    if (!missed || Math.abs(scrollY - scrolledTo) >= 1) return;
    const link = document.elementFromPoint(missed.x, missed.y)?.closest('.topbar a[href]');
    if (link instanceof HTMLAnchorElement) link.click();
}

function onPopState(event: PopStateEvent) {
    rememberScroll();
    currentKey = entryKey();
    notify(scrollOf.get(currentKey) ?? 0, event.hasUAVisualTransition);
}

function subscribe(listener: () => void) {
    if (listeners.size === 0) globalThis.addEventListener('popstate', onPopState);
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
        if (listeners.size === 0) globalThis.removeEventListener('popstate', onPopState);
    };
}

const snapshot = () => renderedLocation;

/** Checks the browser's current entry even before a pending navigation renders. */
export function isCurrentLocation(path: string, entry: number): boolean {
    return location.pathname === path && (history.state as { key?: number } | null)?.key === entry;
}

/** Opens `to`, starting at the top; `replace` swaps the current entry and keeps the scroll. */
export function navigate(to: string, replace = false) {
    if (replace) {
        history.replaceState({ key: currentKey }, '', to);
        notify(undefined, true);
        return;
    }
    rememberScroll();
    currentKey = nextKey++;
    history.pushState({ key: currentKey }, '', to);
    notify(0);
}

/** Current path + query, re-rendering on navigation. */
export function useLocation(): { path: string; search: URLSearchParams; entry: number } {
    const { url, entry } = useSyncExternalStore(subscribe, snapshot);
    const q = url.indexOf('?');
    return {
        path: q === -1 ? url : url.slice(0, q),
        search: new URLSearchParams(q === -1 ? '' : url.slice(q)),
        entry
    };
}

/** onClick for <a href> that navigates client-side (keeps cmd/ctrl-click working). */
export function linkClick(event: MouseEvent<HTMLAnchorElement>) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
    }
    event.preventDefault();
    const href = event.currentTarget.getAttribute('href') ?? '/';
    // Already there, like the second click of a double-click: navigating again would cut the
    // running transition short and add a history entry that Back seems to ignore. It still
    // goes back to the top, as opening the page does.
    if (href === location.pathname + location.search) {
        settleScroll();
        scrollTo(0, 0);
        return;
    }
    navigate(href);
}
