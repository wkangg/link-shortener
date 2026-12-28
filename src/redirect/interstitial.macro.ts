import path from 'node:path';

/**
 * interstitial.client.ts as one minified script. Import this as a macro, so it runs while
 * Bun compiles the importing file and only the result is left in it. Bun.build can't run
 * inside a macro, hence the CLI.
 */
export function clientScript(): string {
    const entry = path.join(import.meta.dir, 'interstitial.client.ts');
    const build = Bun.spawnSync([
        process.execPath,
        'build',
        entry,
        '--format=iife',
        '--target=browser',
        '--minify'
    ]);
    if (!build.success) throw new Error(`Can't build ${entry}:\n${build.stderr.toString()}`);
    return build.stdout.toString();
}
