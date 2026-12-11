import { replaceRuntimeMethod } from './runtime-method.js';
/**
 * Keep later inputs in DSH's own inbox. In the current driver, kick calls
 * turn() before opening each turn, and send() calls wakeDriver() after it
 * records the input. Hold both entry points once the earlier follow-ups drain.
 */
export function holdAfterQueuedFollowups(agent, earlierForHead) {
    const originalTurn = agent.turn;
    const originalWake = agent.wakeDriver;
    if (!Array.isArray(agent.inbox?.nextTurn)
        || typeof originalTurn !== 'function' || typeof originalWake !== 'function') {
        throw new Error('This DSH agent does not expose the turn boundary required for queued compaction.');
    }
    let holding = true;
    let wakeDeferred = false;
    function holdNextTurn() {
        const earlier = earlierForHead();
        const head = agent.inbox.nextTurn[0];
        if (!holding || earlier === undefined || (head !== undefined && earlier.has(head.id)))
            return false;
        wakeDeferred ||= agent.inbox.hasPending;
        return true;
    }
    function turn() {
        return holdNextTurn() ? Promise.resolve(false) : originalTurn.call(this);
    }
    function wake(wakeAfterAbort) {
        if (!holdNextTurn())
            originalWake.call(this, wakeAfterAbort);
    }
    const restoreTurn = replaceRuntimeMethod(agent, 'turn', turn);
    let restoreWake;
    try {
        restoreWake = replaceRuntimeMethod(agent, 'wakeDriver', wake);
    }
    catch (error) {
        restoreTurn();
        throw error;
    }
    function replayWake() {
        if (!wakeDeferred || !agent.inbox.hasPending)
            return;
        wakeDeferred = false;
        agent.wakeDriver();
    }
    return {
        resume: replayWake,
        release(resume) {
            if (!holding)
                return;
            holding = false;
            restoreTurn();
            restoreWake();
            if (resume)
                replayWake();
        },
    };
}
//# sourceMappingURL=followup-boundary.js.map