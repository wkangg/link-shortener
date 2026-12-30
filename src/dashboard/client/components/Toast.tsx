import {
    createContext,
    type ReactNode,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState
} from 'react';
import { createPortal } from 'react-dom';

import { useReducedMotion } from '../motion.ts';

interface ToastContextValue {
    show: (message: string) => void;
}

const ToastContext = createContext<ToastContextValue>({ show: () => {} });

interface ToastHost {
    open: (dialog: HTMLElement) => () => void;
    /** Marks the dialog as animating out, which holds toasts back until it's gone. */
    closing: (dialog: HTMLElement) => void;
}
const ToastHostContext = createContext<ToastHost>({ open: () => () => {}, closing: () => {} });

interface Host {
    dialog: HTMLElement;
    closing: boolean;
}

const VISIBLE_MS = 2500;
/** How long the toast takes to leave; matches `.toast-leaving` in styles.css. */
const LEAVE_MS = 200;
/** How long a dialog takes to rise in; matches `.dialog[open]` in styles.css. */
const DIALOG_OPEN_MS = 240;
/** Long enough for the browser to expose the page again after a dialog closes. */
const PAGE_SETTLE_MS = 100;

export function ToastProvider({ children }: { children: ReactNode }) {
    const [message, setMessage] = useState<{ text: string; id: number; leaving: boolean } | null>(
        null
    );

    // Unique per toast, unlike a timestamp, so timers and keys never mix up two toasts.
    const lastId = useRef(0);
    const reduce = useReducedMotion();

    const show = useCallback(
        (text: string) => {
            const id = ++lastId.current;
            setMessage({ text, id, leaving: false });
            const remove = () => setMessage(current => (current?.id === id ? null : current));
            // With reduced motion there's no exit animation to wait for.
            if (reduce) {
                setTimeout(remove, VISIBLE_MS);
                return;
            }
            setTimeout(() => {
                setMessage(current =>
                    current?.id === id ? { ...current, leaving: true } : current
                );
            }, VISIBLE_MS);
            setTimeout(remove, VISIBLE_MS + LEAVE_MS);
        },
        [reduce]
    );
    const value = useMemo(() => ({ show }), [show]);

    // A modal dialog makes the rest of the page inert, so a toast outside it would be hidden and
    // never announced (a popover stays inert too). It goes in a live region inside the topmost
    // dialog instead. A closing dialog holds the toast back until it's gone, and the page's region
    // stays mounted so a toast moving into it is announced.
    const [hosts, setHosts] = useState<Host[]>([]);
    const toastHost = useMemo<ToastHost>(
        () => ({
            open: dialog => {
                setHosts(current => [...current, { dialog, closing: false }]);
                return () => setHosts(current => current.filter(host => host.dialog !== dialog));
            },
            closing: dialog =>
                setHosts(current =>
                    current.map(host =>
                        host.dialog === dialog ? { ...host, closing: true } : host
                    )
                )
        }),
        []
    );
    const top = hosts.at(-1);

    // A region that appears, or stops being inert, with text already in it may not be announced, so
    // it starts out empty. Into a dialog the toast also waits for the opening transform, which would
    // carry it along. Set during render, as a new object per move, so the toast never arrives early
    // and moving back still waits.
    const destination = top?.dialog ?? null;
    const [move, setMove] = useState({ to: destination, settled: true });
    if (move.to !== destination) setMove({ to: destination, settled: false });
    useEffect(() => {
        if (move.settled) return;
        const timer = setTimeout(
            () => setMove(current => (current === move ? { ...move, settled: true } : current)),
            move.to ? DIALOG_OPEN_MS : PAGE_SETTLE_MS
        );
        return () => clearTimeout(timer);
    }, [move]);
    const ready = move.to === destination && move.settled && !top?.closing;

    // Keyed so a new message animates in rather than swapping text in place.
    const toast = ready && message && (
        <div key={message.id} className={message.leaving ? 'toast toast-leaving' : 'toast'}>
            {message.text}
        </div>
    );

    return (
        <ToastContext value={value}>
            <ToastHostContext value={toastHost}>{children}</ToastHostContext>
            <ToastRegion>{top ? null : toast}</ToastRegion>
            {top && createPortal(<ToastRegion>{toast}</ToastRegion>, top.dialog)}
        </ToastContext>
    );
}

function ToastRegion({ children }: { children: ReactNode }) {
    return (
        <div className="toast-region" role="status" aria-live="polite">
            {children}
        </div>
    );
}

export const useToast = () => useContext(ToastContext);

export function useCopy() {
    const toast = useToast();
    return async (text: string, message: string) => {
        try {
            await navigator.clipboard.writeText(text);
            toast.show(message);
        } catch {
            toast.show('Clipboard is not available here');
        }
    };
}

export const useToastHost = () => useContext(ToastHostContext);
