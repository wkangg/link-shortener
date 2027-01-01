// updated_at doubles as the edit revision. Every writer advances it by at least one,
// even for two changes in the same millisecond or a clock that moved backwards.
export class StaleEditError extends Error {}

export function checkRevision(current: number, expected?: number): void {
    if (expected !== undefined && current !== expected) {
        throw new StaleEditError(
            'These settings changed elsewhere. Reload and review the latest settings before trying again.'
        );
    }
}
