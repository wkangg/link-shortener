import { type ReactNode, useEffect } from 'react';

import { matchLinkPath } from '../../shared/linkPath.ts';
import { api } from './api.ts';
import { ToastProvider } from './components/Toast.tsx';
import { ConfigContext } from './config.tsx';
import { hostOf, pageTitle } from './format.ts';
import { LinkPage } from './pages/LinkPage.tsx';
import { LinksPage } from './pages/LinksPage.tsx';
import { OverviewPage } from './pages/OverviewPage.tsx';
import { SettingsPage } from './pages/SettingsPage.tsx';
import { linkClick, useLocation } from './router.ts';
import { useApi } from './useApi.ts';

const NAV = [
    { href: '/', label: 'Overview' },
    { href: '/links', label: 'Links' },
    { href: '/pixels', label: 'Pixels' },
    { href: '/settings', label: 'Settings' }
];

function route(path: string, entry: number): ReactNode {
    if (path === '/') return <OverviewPage />;
    if (path === '/links') return <LinksPage />;
    // Keyed so the two lists don't share state.
    if (path === '/pixels') return <LinksPage key="pixels" kind="pixel" />;
    if (path === '/settings') return <SettingsPage />;
    const match = matchLinkPath(path);
    // Renaming replaces the URL within the same history entry.
    if (match) return <LinkPage key={entry} entry={entry} path={path} {...match} />;
    return (
        <main className="page">
            <p className="empty">There’s nothing at this address.</p>
        </main>
    );
}

export function App() {
    const { path, entry } = useLocation();
    const config = useApi('config', () => api.config());
    const shortOrigin = config.data?.shortOrigin;

    // "Links · s.example". A link's own page swaps in its slug once it loads (LinkPage).
    useEffect(() => {
        if (!shortOrigin) return;
        const detail = matchLinkPath(path);
        const page = detail
            ? detail.kind === 'pixel'
                ? 'Pixel'
                : 'Link'
            : (NAV.find(item => item.href === path)?.label ?? 'Not found');
        document.title = pageTitle(page, shortOrigin);
    }, [path, shortOrigin]);

    if (config.error) {
        return (
            <main className="page">
                <h1 className="page-title">Can’t reach the API</h1>
                <p className="error">{config.error.message}</p>
                <p>If you just signed in, reload the page.</p>
                <button type="button" className="button" onClick={() => location.reload()}>
                    Reload
                </button>
            </main>
        );
    }
    if (!config.data) return null;

    const current = path.startsWith('/links')
        ? '/links'
        : path.startsWith('/pixels')
          ? '/pixels'
          : path;

    return (
        <ConfigContext value={config.data}>
            <ToastProvider>
                <header className="topbar">
                    <a className="wordmark" href="/" onClick={linkClick}>
                        {hostOf(config.data.shortOrigin)}
                    </a>
                    <nav aria-label="Main">
                        {NAV.map(item => (
                            <a
                                key={item.href}
                                href={item.href}
                                onClick={linkClick}
                                aria-current={current === item.href ? 'page' : undefined}
                            >
                                {current === item.href && <span className="nav-pill" />}
                                {/* Named so it's drawn above the pill as the pill slides (styles.css). */}
                                <span
                                    style={{
                                        viewTransitionName: `nav-${item.label.toLowerCase()}`
                                    }}
                                >
                                    {item.label}
                                </span>
                            </a>
                        ))}
                    </nav>
                </header>
                <div className="page-view">{route(path, entry)}</div>
            </ToastProvider>
        </ConfigContext>
    );
}
