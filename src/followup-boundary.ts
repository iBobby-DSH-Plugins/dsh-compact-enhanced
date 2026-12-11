import { replaceRuntimeMethod } from './runtime-method.js'

interface Driver {
  readonly inbox: {
    readonly nextTurn: readonly { readonly id: string }[]
    readonly hasPending: boolean
  }
  turn(): Promise<boolean>
  wakeDriver(wakeAfterAbort?: boolean): void
}

/**
 * Keep later inputs in DSH's own inbox. In the current driver, kick calls
 * turn() before opening each turn, and send() calls wakeDriver() after it
 * records the input. Hold both entry points once the earlier follow-ups drain.
 */
export function holdAfterQueuedFollowups(agent: Driver, earlierForHead: () => ReadonlySet<string> | undefined) {
  const originalTurn = agent.turn
  const originalWake = agent.wakeDriver
  if (!Array.isArray(agent.inbox?.nextTurn)
    || typeof originalTurn !== 'function' || typeof originalWake !== 'function') {
    throw new Error('This DSH agent does not expose the turn boundary required for queued compaction.')
  }

  let holding = true
  let wakeDeferred = false

  function holdNextTurn() {
    const earlier = earlierForHead()
    const head = agent.inbox.nextTurn[0]
    if (!holding || earlier === undefined || (head !== undefined && earlier.has(head.id))) return false
    wakeDeferred ||= agent.inbox.hasPending
    return true
  }

  function turn(this: Driver) {
    return holdNextTurn() ? Promise.resolve(false) : originalTurn.call(this)
  }

  function wake(this: Driver, wakeAfterAbort?: boolean) {
    if (!holdNextTurn()) originalWake.call(this, wakeAfterAbort)
  }

  const restoreTurn = replaceRuntimeMethod(agent, 'turn', turn)
  let restoreWake
  try {
    restoreWake = replaceRuntimeMethod(agent, 'wakeDriver', wake)
  } catch (error) {
    restoreTurn()
    throw error
  }

  function replayWake() {
    if (!wakeDeferred || !agent.inbox.hasPending) return
    wakeDeferred = false
    agent.wakeDriver()
  }

  return {
    resume: replayWake,
    release(resume: boolean) {
      if (!holding) return
      holding = false
      restoreTurn()
      restoreWake()
      if (resume) replayWake()
    },
  }
}

