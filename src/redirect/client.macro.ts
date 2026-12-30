import path from 'node:path';

/**
 * Import this as a macro. Bun.build can't run inside one, hence the CLI. Also import the client
 * file as text: `bun --watch` doesn't see what a macro reads.
 */
export function clientScript(file: string): string {
    const entry = path.join(import.meta.dir, file);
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
