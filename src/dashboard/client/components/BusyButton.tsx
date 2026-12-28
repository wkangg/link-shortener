import type { ComponentProps } from 'react';

/**
 * A button that can be unavailable for a moment without losing the keyboard focus it has.
 * The browser takes focus off a `disabled` button, which sends someone who pressed "Save"
 * or "Older" back to the top of the page. This one stays focused and ignores presses.
 */
export function BusyButton({ disabled = false, onClick, ref, ...props }: ComponentProps<'button'>) {
    return (
        <button
            type="button"
            {...props}
            ref={ref}
            aria-disabled={disabled || undefined}
            onClick={event => {
                // Also stops a submit button, pressed or by Enter in a field, from submitting.
                if (disabled) event.preventDefault();
                else onClick?.(event);
            }}
        />
    );
}
