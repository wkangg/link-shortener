import { useSyncExternalStore } from 'react';

const DURATION_MS = 600;

const easeOutCubic = (t: number) => 1 - (1 - t) ** 3;

export function mediaQuery(media: string) {
    // Called lazily so importing this module without a DOM (tests) doesn't throw.
    const query = () => matchMedia(media);
    return {
        matches: () => query().matches,
        subscribe: (onChange: () => void) => {
            const list = query();
            list.addEventListener('change', onChange);
            return () => list.removeEventListener('change', onChange);
        }
    };
}

const reducedMotion = mediaQuery('(prefers-reduced-motion: reduce)');

/** Whether the user asked for reduced motion, for code outside React. */
export const prefersReducedMotion = reducedMotion.matches;

export function useReducedMotion(): boolean {
    return useSyncExternalStore(reducedMotion.subscribe, reducedMotion.matches);
}

let running = 0;
const runningListeners = new Set<() => void>();

function setRunning(delta: number) {
    running += delta;
    for (const listener of runningListeners) listener();
}

function subscribeToRunning(onChange: () => void): () => void {
    runningListeners.add(onChange);
    return () => runningListeners.delete(onChange);
}

export function useAnimating(): boolean {
    return useSyncExternalStore(subscribeToRunning, () => running > 0);
}

export function animate(frame: (progress: number) => void): () => void {
    let id = 0;
    let start: number | undefined;
    let done = false;
    const finish = () => {
        if (done) return;
        done = true;
        setRunning(-1);
    };
    const step = (now: number) => {
        start ??= now;
        const t = Math.min(1, (now - start) / DURATION_MS);
        frame(easeOutCubic(t));
        if (t < 1) id = requestAnimationFrame(step);
        else finish();
    };
    setRunning(1);
    id = requestAnimationFrame(step);
    return () => {
        cancelAnimationFrame(id);
        finish();
    };
}
