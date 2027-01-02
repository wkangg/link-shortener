/** Tags, event subscriptions and link assignments are sets. The editor may reorder them. */
export function changedFields<T extends object>(original: T, draft: Partial<T>): Partial<T> {
    const changes: Partial<T> = {};
    for (const field in draft) {
        const before = original[field];
        const after = draft[field];
        if (before === after) continue;
        if (Array.isArray(before) && Array.isArray(after)) {
            const values = new Set(after);
            if (before.length === values.size && before.every(value => values.has(value))) continue;
        }
        changes[field] = draft[field];
    }
    return changes;
}
