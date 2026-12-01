import {
    createContext,
    type ReactNode,
    useCallback,
    useContext,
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

/** Registers an open modal dialog to show toasts in; returns the cleanup that removes it. */
type HostToasts = (dialog: HTMLElement, closing: boolean) => () => void;
const ToastHostContext = createContext<HostToasts>(() => () => {});

interface Host {
    dialog: HTMLElement;
    closing: boolean;
}

const VISIBLE_MS = 2500;
/** How long the toast takes to leave; matches `.toast-leaving` in styles.css. */
const LEAVE_MS = 200;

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

    // A modal dialog sits in the browser's top layer and makes the rest of the page inert,
    // so a toast outside it is hidden behind the backdrop and never announced. (A popover
    // doesn't help: it draws above the dialog but stays inert.) So while one is open the
    // toast goes in a second live region inside the topmost dialog. One closing holds the
    // toast back until it's gone, rather than fading it out with the dialog, and the page's
    // region stays mounted so a toast moving into it is still a change that gets announced.
    const [hosts, setHosts] = useState<Host[]>([]);
    const hostToasts = useCallback<HostToasts>((dialog, closing) => {
        const host = { dialog, closing };
        setHosts(current => [...current, host]);
        return () => setHosts(current => current.filter(other => other !== host));
    }, []);
    const top = hosts.at(-1);

    // Keyed so a new message animates in rather than swapping text in place.
    const toast = message && (
        <div key={message.id} className={message.leaving ? 'toast toast-leaving' : 'toast'}>
            {message.text}
        </div>
    );

    return (
        <ToastContext value={value}>
            <ToastHostContext value={hostToasts}>{children}</ToastHostContext>
            <ToastRegion>{top ? null : toast}</ToastRegion>
            {top &&
                createPortal(<ToastRegion>{top.closing ? null : toast}</ToastRegion>, top.dialog)}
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

/** Copies text to the clipboard and confirms with a toast. */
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

/** For `Dialog`: shows toasts inside the dialog while it's open, so they stay above it. */
export const useToastHost = () => useContext(ToastHostContext);
