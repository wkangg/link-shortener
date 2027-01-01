import type { EventBatch } from '../shared/events.ts';
import type { RawClick } from '../shared/types.ts';

export interface PendingSignals {
    token: string;
    body: string;
    ts: number;
}

export type ClickRecord = RawClick | PendingSignals | EventBatch;

// A slot covers the whole trip from the listener's batch through SQLite commit.
// Keep the three limits independent so a flood of reports can't crowd out views.
const CLICKS = 0;
const SIGNALS = 1;
const EVENTS = 2;

export function writerSlots(limit: number) {
    return new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT)).fill(limit);
}

export function reserve(slots: Int32Array, record: ClickRecord): boolean {
    const queue = 'body' in record ? SIGNALS : 'events' in record ? EVENTS : CLICKS;
    if (Atomics.sub(slots, queue, 1) > 0) return true;
    Atomics.add(slots, queue, 1);
    return false;
}

export function release(slots: Int32Array, clicks: number, signals: number, events: number) {
    Atomics.add(slots, CLICKS, clicks);
    Atomics.add(slots, SIGNALS, signals);
    Atomics.add(slots, EVENTS, events);
}
