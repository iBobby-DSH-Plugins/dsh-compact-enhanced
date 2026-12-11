const ITEM_PREFIX = 'dsh-compact-enhanced:';
export function compactItemId(commandId) {
    return ITEM_PREFIX + commandId;
}
/** Insert display-only entries at their position among the still-pending native messages. */
export function mergeQueue(native, pending, makeRow) {
    if (pending.length === 0)
        return native;
    const nativeIndices = new Map(native.map((message, index) => [message.id, index]));
    const result = [];
    let cursor = 0;
    for (const item of pending) {
        let before = cursor;
        for (const id of item.earlierMessageIds) {
            before = Math.max(before, (nativeIndices.get(id) ?? -1) + 1);
        }
        result.push(...native.slice(cursor, before), makeRow(item));
        cursor = before;
    }
    result.push(...native.slice(cursor));
    return result;
}
//# sourceMappingURL=queue-view.js.map