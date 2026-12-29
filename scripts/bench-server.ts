// The real app with an isolated database, random ports and external lookups disabled.
import { startApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';

const file = process.argv[2];
if (!file || !process.send) throw new Error('Run with bun run bench');
const db = openDatabase(file);
db.run(
    "INSERT INTO links (slug, url, created_at, updated_at) VALUES ('bench', 'https://example.com/landing', 0, 0)"
);
const app = startApp({
    config: loadConfig({ NODE_ENV: 'test', SHORT_PORT: '0', DASH_PORT: '0' }),
    db,
    version: 'bench',
    authenticate: () => Promise.resolve(false),
    reverseDns: null,
    fetchText: null
});
process.once('message', () => {
    void stop();
});
await app.short.ready;
process.send({ port: app.short.port });

async function stop() {
    await app.stop();
    const row = db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM clicks').get();
    db.close();
    process.send?.({ saved: row?.n });
    process.disconnect?.();
}
