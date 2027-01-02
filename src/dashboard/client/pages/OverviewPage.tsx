import { Analytics } from '../components/Analytics.tsx';

export function OverviewPage() {
    return (
        <main className="page">
            <h1 className="page-title">All links and pixels</h1>
            <Analytics />
        </main>
    );
}
