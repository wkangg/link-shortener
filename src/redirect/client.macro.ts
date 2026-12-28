import path from 'node:path';

/**
 * A `*.client.ts` file here (code for visitors' browsers) as one minified script. Import
 * this as a macro, so it runs while Bun compiles the importing file and only the result is
 * left in it. Bun.build can't run inside a macro, hence the CLI.
 *
 * The importing file should also import the client file as text: `bun --watch` doesn't see
 * what a macro reads.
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
