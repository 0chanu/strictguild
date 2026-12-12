/**
 * Audit log entry merging.
 *
 * Rules (`audit-log.entry-merging` in `rules/catalog.json`):
 * - When the same user repeats certain actions in quick succession, Discord does not create a new entry; it
 *   only bumps `options.count` on the first one.
 * - Requests merged into an existing entry do not emit a gateway event (GUILD_AUDIT_LOG_ENTRY_CREATE).
 * - Only the reason from the first request in the group is kept.
 *
 * The official docs do not say how many seconds count as "quick succession". The fake server merges anything
 * within `AUDIT_MERGE_WINDOW_MS`.
 */
export const MERGED_AUDIT_EVENTS: ReadonlySet<number> = new Set([
    16, // CHANNEL_POSITION_UPDATE
    26, // MEMBER_MOVE
    27, // MEMBER_DISCONNECT
    33, // ROLE_POSITION_UPDATE
    72, // MESSAGE_DELETE
    73, // MESSAGE_BULK_DELETE
]);

export const AUDIT_MERGE_WINDOW_MS = 5 * 60_000;

export interface MergeableAuditEntry {
    action_type: number;
    user_id: string;
    target_id: string | null;
    options?: Record<string, unknown>;
}

/**
 * The existing entry a new action should merge into: the most recent entry within the window with the same
 * executor, action, target, and channel. `log` is ordered newest first.
 */
export function findMergeTarget<T extends MergeableAuditEntry>(
    log: readonly T[],
    candidate: MergeableAuditEntry,
    createdAt: (entry: T) => number,
    now: number,
): T | null {
    if (!MERGED_AUDIT_EVENTS.has(candidate.action_type)) return null;
    for (const entry of log) {
        if (now - createdAt(entry) > AUDIT_MERGE_WINDOW_MS) break;
        if (
            entry.action_type === candidate.action_type &&
            entry.user_id === candidate.user_id &&
            entry.target_id === candidate.target_id &&
            (entry.options?.channel_id ?? null) === (candidate.options?.channel_id ?? null)
        ) {
            return entry;
        }
    }
    return null;
}

/** Bumps `count` on the merged entry (Discord sends it as a string). */
export function mergeInto(entry: MergeableAuditEntry, added: number): void {
    const current = Number(entry.options?.count ?? 1);
    entry.options = { ...(entry.options ?? {}), count: String(current + added) };
}
