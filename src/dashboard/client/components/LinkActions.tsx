import { useRef, useState } from 'react';

import type { Link } from '../../../shared/types.ts';
import { api, errorMessage } from '../api.ts';
import { useConfig } from '../config.tsx';
import { hostOf } from '../format.ts';
import { BusyButton } from './BusyButton.tsx';
import { LinkEditor } from './LinkEditor.tsx';
import { QrDialog } from './QrDialog.tsx';
import { SiteSnippet } from './SiteSnippet.tsx';
import { useCopy, useToast } from './Toast.tsx';

interface LinkActionsProps {
    link: Link;
    editDisabled?: boolean;
    onChanged: (link: Link) => void;
    onDeleted: (link: Link) => void;
}

export function LinkActions({ link, editDisabled, onChanged, onDeleted }: LinkActionsProps) {
    const { shortOrigin } = useConfig();
    const toast = useToast();
    const copy = useCopy();
    const [open, setOpen] = useState<'qr' | 'edit' | 'install' | null>(null);
    const [saving, setSaving] = useState(false);
    const shortUrl = `${shortOrigin}/${link.slug}`;
    // A filtered list can drop this row and its open draft if refreshed during a conflict.
    const [savedLink, setSavedLink] = useState<Link | null>(null);
    if (savedLink && savedLink.updatedAt <= link.updatedAt) setSavedLink(null);
    // The pixel as the install dialog last saved it, passed to `onChanged` once the dialog
    // closes: refreshing a filtered list (`has:image`) sooner could drop this row, and the
    // dialog with it. A save that lands after closing refreshes at once.
    const installChanged = useRef<Link | null>(null);
    const installOpen = useRef(false);

    return (
        <div className="link-actions">
            {link.kind === 'pixel' ? (
                <button
                    type="button"
                    className="button small"
                    aria-label={`Install pixel ${link.slug}`}
                    aria-haspopup="dialog"
                    onClick={() => {
                        installOpen.current = true;
                        setOpen('install');
                    }}
                >
                    Install
                </button>
            ) : (
                <>
                    <button
                        type="button"
                        className="button small"
                        onClick={() => void copy(shortUrl, `Copied ${hostOf(shortUrl)}`)}
                    >
                        Copy
                    </button>
                    <button type="button" className="button small" onClick={() => setOpen('qr')}>
                        QR
                    </button>
                </>
            )}
            {/* Closing the editor returns focus here, while the saved link is still reloading. */}
            <BusyButton
                className="button small"
                disabled={saving || editDisabled}
                onClick={() => setOpen('edit')}
            >
                Edit
            </BusyButton>
            {open === 'qr' && (
                <QrDialog shortUrl={shortUrl} slug={link.slug} onClose={() => setOpen(null)} />
            )}
            {open === 'install' && (
                <SiteSnippet
                    site={savedLink ?? link}
                    shortOrigin={shortOrigin}
                    onChanged={saved => {
                        setSavedLink(saved);
                        if (installOpen.current) installChanged.current = saved;
                        else onChanged(saved);
                    }}
                    onClose={() => {
                        installOpen.current = false;
                        setOpen(null);
                        const saved = installChanged.current;
                        installChanged.current = null;
                        if (saved) onChanged(saved);
                    }}
                />
            )}
            {open === 'edit' && (
                <LinkEditor
                    link={savedLink ?? link}
                    shortOrigin={shortOrigin}
                    onSavingChange={setSaving}
                    onClose={() => setOpen(null)}
                    onConflict={async () => {
                        try {
                            setSavedLink(await api.link(link.id));
                        } catch (error) {
                            toast.show(errorMessage(error));
                        }
                    }}
                    onSaved={saved => {
                        setSavedLink(saved);
                        toast.show('Changes saved');
                        onChanged(saved);
                    }}
                    onDeleted={deleted => {
                        setOpen(null);
                        toast.show(`Deleted /${deleted.slug}`);
                        onDeleted(deleted);
                    }}
                />
            )}
        </div>
    );
}
