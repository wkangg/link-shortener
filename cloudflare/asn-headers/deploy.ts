// Deploys the Worker on the short-link domain only, never the dashboard.
// The routes come from ROUTE (e.g. "s.example.com/*", or several separated by commas,
// for a tracked site's own subdomain) or the app's SHORT_ORIGIN. A deploy replaces the
// Worker's routes, so ROUTE has to list every one, the short domain included.

const origin = process.env.SHORT_ORIGIN;
const routes = process.env.ROUTE
    ? process.env.ROUTE.split(',')
          .map(r => r.trim())
          .filter(Boolean)
    : origin
      ? [`${new URL(origin).host}/*`]
      : [];
if (routes.length === 0) {
    throw new Error(
        `Set SHORT_ORIGIN (as in the app's .env) or ROUTE, e.g. ROUTE="s.example.com/*" bun run deploy`
    );
}

console.log(`Deploying to ${routes.join(', ')}`);
const proc = Bun.spawn(
    [
        process.execPath,
        '--bun',
        './node_modules/wrangler/bin/wrangler.js',
        'deploy',
        'src/index.ts',
        '--name',
        'link-shortener-asn-headers',
        '--compatibility-date',
        '2026-10-01',
        ...routes.flatMap(r => ['--route', r]),
        ...process.argv.slice(2)
    ],
    { stdio: ['inherit', 'inherit', 'inherit'] }
);
process.exitCode = await proc.exited;
