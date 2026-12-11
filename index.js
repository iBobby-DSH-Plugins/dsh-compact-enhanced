/**
 * Queueing compaction commands for DeepSeek Harness.
 *
 * The built-in /compact command refuses the request whenever the agent is not
 * idle, and its command request stays open for the whole summarization run, so
 * the composer cannot submit anything else while it is in flight. This plugin
 * shadows /compact: the request returns immediately, waits while the agent is
 * busy, and runs between the follow-ups submitted before and after it. The run
 * is correlated with the requesting command id, so the Chat transcript upgrades
 * that command node into the usual compaction card.
 *
 * @module dsh-compact-enhanced
 */
import { randomUUID } from 'node:crypto'
import { holdAfterQueuedFollowups } from './lib/followup-boundary.js'
import { replaceRuntimeMethod } from './lib/runtime-method.js'
import {
  QUEUE_ACCEPTED_TEXT, QUEUE_ITEM_GONE, QUEUE_REMOVED_TEXT, QUEUE_STARTED_TEXT, REMOVE_COMMAND,
} from './lib/queue-contract.js'
import { queueProjection } from './lib/queue-projection.js'

export const name = 'compact-enhanced'

/**
 * The command registry is global, but the compaction seam is not: agent presets
 * mount it inside an isolated per-agent group, so this plugin resolves it from
 * the invoking agent's context at run time instead of waiting for a root service.
 */
export const inject = ['commands', 'sessionProjections']

/** Command name that shadows the built-in manual compaction command. */
const COMPACT = 'compact'

/** Command name that stops a queued or running compaction. */
const CANCEL = 'compact-cancel'

/** Reject any argument to the command, matching the built-in contract. */
const USAGE = 'Usage: /compact (no arguments)'

/** Reject any argument to the cancel command. */
const CANCEL_USAGE = 'Usage: /compact-cancel (no arguments)'

/** Result wording shared by both cancellation paths. */
const CANCELLED_TEXT = 'Compaction cancelled.'
const EARLIER_WORK_STOPPED = 'Compaction skipped because earlier work stopped before the queue reached it.'
const HOLD_ALL_FOLLOWUPS = new Set()

/** How long the queue waits before retrying a start that raced a new turn. */
const DEFAULT_RETRY_DELAY_MS = 250

/** How many times a queued start retries before the failure is reported. */
const DEFAULT_MAX_QUEUE_ATTEMPTS = 40

/** How long the cancel command waits for an aborted run to settle before reporting a request. */
const DEFAULT_CANCEL_TIMEOUT_MS = 2000

function resolveSettings(config) {
  const source = config ?? {}
  const retryDelayMs = source.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
  const maxQueueAttempts = source.maxQueueAttempts ?? DEFAULT_MAX_QUEUE_ATTEMPTS
  if (typeof retryDelayMs !== 'number' || !Number.isFinite(retryDelayMs) || retryDelayMs <= 0) {
    throw new Error('compact-enhanced: retryDelayMs must be a positive finite number of milliseconds')
  }
  if (!Number.isInteger(maxQueueAttempts) || maxQueueAttempts < 1) {
    throw new Error('compact-enhanced: maxQueueAttempts must be a positive integer')
  }
  const cancelTimeoutMs = source.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS
  if (typeof cancelTimeoutMs !== 'number' || !Number.isFinite(cancelTimeoutMs) || cancelTimeoutMs <= 0) {
    throw new Error('compact-enhanced: cancelTimeoutMs must be a positive finite number of milliseconds')
  }
  return { retryDelayMs, maxQueueAttempts, cancelTimeoutMs }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** A synchronous refusal from compactNow means the agent was not idle at the start. */
function isBusy(error) {
  return typeof error === 'object' && error !== null && error.code === 'busy'
}

/** Token label in the Claude Code style: one decimal, unit always thousands. */
function formatTokens(tokens) {
  return `${(tokens / 1000).toFixed(1)}k token`
}

/** Parse a `/compact` line; `/compact-cancel` and every other command return undefined. */
function parseCompact(line) {
  const match = /^\/compact(?=$|[\t\n\r ])/u.exec(line)
  if (match === null) return undefined
  return { raw: line.slice(match[0].length) }
}

/** Whether the session log ends inside an unfinished compaction marker pair. */
function compactionActive(agent) {
  const log = agent?.session?.log
  if (!Array.isArray(log)) return false
  let open = false
  for (const event of log) {
    if (event?.type === 'compaction/start') open = true
    else if (event?.type === 'compaction/end') open = false
  }
  return open
}

/** Map one documented compaction failure to the text the command row shows. */
function failureText(error) {
  const code = typeof error === 'object' && error !== null && typeof error.code === 'string' ? error.code : undefined
  switch (code) {
    case 'busy':
      return 'Compaction is unavailable because this process has an active compaction, or the agent is not idle.'
    case 'changed':
      return 'The history selected for compaction changed before it could be replaced. The attempt is recorded in the session log.'
    case 'summary':
      return 'Compaction could not produce a useful summary. The attempt is recorded in the session log.'
    case 'commit':
      return 'Compaction did not finish cleanly; some session history may have changed. Inspect the current session state before retrying.'
    case 'persistence':
      return 'Compaction finished, but the session could not be saved.'
    default:
      return error instanceof Error ? error.message : String(error)
  }
}

/**
 * Mount the queueing compaction commands.
 * @param ctx - plugin context carrying the command registry and compaction seam.
 * @param config - optional retry tuning for the queue.
 */
export function apply(ctx, config = {}) {
  const settings = resolveSettings(config)
  const projectionReady = ctx.get('sessionProjections')?.register(queueProjection)
  /** agent -> its queued requests, active attempt and shared turn boundary. */
  const states = new WeakMap()
  /** States materialized so far, so shutdown can drain their timers. */
  const live = new Set()
  let disposed = false

  function stateOf(agent) {
    let state = states.get(agent)
    if (state === undefined) {
      state = {
        pending: [], running: undefined, boundary: undefined,
        timer: undefined, draining: false,
      }
      states.set(agent, state)
      live.add(state)
    }
    return state
  }

  /** Republish the catalog so the status hint refetches after a state change. */
  function refreshStatus() {
    try {
      ctx.commands.notifyChange?.()
    } catch (error) {
      ctx.logger.warn('compact-enhanced: commands/change notify failed: %o', error)
    }
  }

  /** Current session token estimate, or 0 when no meter is reachable for this agent. */
  function measuredTokens(agent) {
    const meter = agent.ctx?.get?.('tokenMeter') ?? ctx.get('tokenMeter')
    const measurement = meter?.measure?.(agent.session)
    const total = measurement?.totalTokens
    return typeof total === 'number' && Number.isFinite(total) && total > 0 ? total : 0
  }

  /** One-line state for the /compact row: current action plus the context size when known. */
  function compactStatus(agent) {
    const state = states.get(agent)
    const label = state?.running !== undefined
      ? 'Compacting'
      : state?.pending.length > 0
        ? 'Queued'
        : compactionActive(agent)
          ? 'Compacting'
          : 'Ready'
    const tokens = measuredTokens(agent)
    return tokens > 0 ? `${label} · ${formatTokens(tokens)}` : label
  }

  /** One-line state for the /compact-cancel row. */
  function cancelStatus(agent) {
    const state = states.get(agent)
    if (state?.running !== undefined) return 'Cancel the running compaction'
    if (state?.pending.length > 0) return 'Cancel the next queued compaction'
    if (compactionActive(agent)) return 'Cancel the running compaction'
    return 'No queued or running compaction to cancel'
  }

  /** Append the second lifecycle edge for one attempt: the queue outlives command/run. */
  function settle(agent, commandId, result) {
    try {
      agent.session.append('command/done', {
        commandId,
        kind: result.kind,
        ...(result.text === undefined ? {} : { text: result.text }),
        ...(result.sourceEventSeq === undefined ? {} : { sourceEventSeq: result.sourceEventSeq }),
      })
    } catch (error) {
      ctx.logger.warn('compact-enhanced: command/done append failed: %o', error)
    }
    refreshStatus()
  }

  /** Resolve the per-agent compaction seam: presets isolate it below the profile root. */
  function compactionOf(agent) {
    const scoped = agent.ctx?.get?.('compaction')
    return scoped ?? ctx.get('compaction')
  }

  /** The compact definition this plugin registered, so delegation cannot resolve back to itself. */
  function compactHandler(invocation) {
    if (invocation.rawInput.trim().length > 0) return { kind: 'error', text: USAGE }
    return request(invocation)
  }

  /**
   * Another module's compact definition for this agent, usually the scoped one an
   * agent preset mounted inside its isolated group. Its handler closes over the
   * compaction service and is the only reachable path when the service is not
   * visible from this plugin's context.
   */
  function effectiveCompact(agent) {
    const definition = ctx.commands.find?.(agent, COMPACT)
    return definition !== undefined && definition.handler !== compactHandler ? definition : undefined
  }

  function request(invocation) {
    const agent = invocation.agent
    if (effectiveCompact(agent) === undefined && compactionOf(agent) === undefined) {
      return { kind: 'error', text: 'Compaction is unavailable: this session has no compaction service.' }
    }
    const state = stateOf(agent)
    try {
      state.boundary ??= holdAfterQueuedFollowups(agent, () =>
        state.running === undefined ? state.pending[0]?.earlier : HOLD_ALL_FOLLOWUPS,
      )
    } catch (error) {
      return { kind: 'error', text: failureText(error) }
    }
    const earlier = new Set(agent.inbox.nextTurn.map(message => message.id))
    const canStartNow = agent.status === 'idle' && state.running === undefined
      && state.pending.length === 0 && earlier.size === 0
    state.pending.push({
      agent,
      commandId: invocation.commandId,
      earlier,
      startOffset: agent.session.log.length,
    })
    schedule(agent, state)
    refreshStatus()
    return { kind: 'success', text: canStartNow ? QUEUE_STARTED_TEXT : QUEUE_ACCEPTED_TEXT }
  }

  function schedule(agent, state) {
    if (disposed || state.pending.length === 0 || state.running !== undefined
      || state.draining || state.timer !== undefined) return
    state.timer = setTimeout(() => {
      state.timer = undefined
      state.draining = true
      void drain(agent, state).finally(() => {
        state.draining = false
        schedule(agent, state)
      })
    }, 0)
  }

  function releaseBoundary(state, resume) {
    const boundary = state.boundary
    state.boundary = undefined
    boundary?.release(resume)
  }

  /** Let follow-ups up to the next queued request run under the same driver hold. */
  function advance(agent, state) {
    if (disposed || state.running !== undefined) return
    if (state.pending.length === 0) {
      releaseBoundary(state, true)
    } else {
      state.boundary?.resume()
      schedule(agent, state)
    }
  }

  function stopQueue(state, text) {
    releaseBoundary(state, false)
    for (const item of state.pending.splice(0)) {
      settle(item.agent, item.commandId, { kind: 'error', text })
    }
  }

  /** Start one attempt synchronously so a busy refusal stays distinguishable from a rejection. */
  function begin(agent, state, { commandId }) {
    const controller = new AbortController()
    const delegated = effectiveCompact(agent)
    let operation
    if (delegated === undefined) {
      const compaction = compactionOf(agent)
      if (compaction === undefined) throw new Error('Compaction is unavailable: this session has no compaction service.')
      operation = Promise.resolve(compaction.compactNow(agent, controller.signal, commandId)).then((result) => {
        if (result == null) return { kind: 'success', text: 'No compactable history yet.' }
        return {
          kind: 'success',
          text: `Compacted ${result.shadowedSeqs.length} history items (~${result.shadowedTokenCount} tokens).`,
          sourceEventSeq: result.summarySeq,
        }
      })
    } else {
      operation = delegated.handler({
        commandId, agent, rawInput: '', attachments: Object.freeze({}), signal: controller.signal,
      })
    }
    const settled = Promise.resolve(operation).then(
      result => result ?? { kind: 'error', text: 'Compaction finished without a result.' },
      error => ({ kind: 'error', text: controller.signal.aborted ? CANCELLED_TEXT : failureText(error) }),
    ).then((result) => {
      settle(agent, commandId, result)
      state.running = undefined
      if (result.kind === 'success' || controller.signal.aborted) advance(agent, state)
      else stopQueue(state, EARLIER_WORK_STOPPED)
      refreshStatus()
    })
    state.running = { controller, settled }
  }

  /** Wait for each head's turn boundary, retrying a start that raced other maintenance. */
  async function drain(agent, state) {
    while (state.pending.length > 0) {
      const entry = state.pending[0]
      let attempts = 0
      try {
        while (state.pending[0] === entry) {
          await agent.whenIdle()
          if (state.pending[0] !== entry) break
          const interrupted = agent.session.log.slice(entry.startOffset).some(event =>
            event.type === 'turn/end' && ['aborted', 'blocked', 'error'].includes(event.data.reason.kind),
          )
          if (interrupted || agent.inbox.nextTurn.some(message => entry.earlier.has(message.id))) {
            throw new Error(EARLIER_WORK_STOPPED)
          }
          try {
            begin(agent, state, entry)
            state.pending.shift()
            refreshStatus()
            return
          } catch (error) {
            attempts += 1
            if (!isBusy(error) || attempts >= settings.maxQueueAttempts) throw error
          }
          await delay(settings.retryDelayMs)
        }
      } catch (error) {
        if (state.pending[0] !== entry) continue
        state.pending.shift()
        settle(agent, entry.commandId, { kind: 'error', text: failureText(error) })
        stopQueue(state, EARLIER_WORK_STOPPED)
      }
    }
  }

  /** Remove only the exact pending request. A delayed click cannot stop a running attempt. */
  function removePending(state, index) {
    const [entry] = state.pending.splice(index, 1)
    settle(entry.agent, entry.commandId, { kind: 'error', text: QUEUE_REMOVED_TEXT })
    if (index === 0) advance(entry.agent, state)
  }

  /** Abort the active request, or remove the next queued request. */
  async function cancel(agent) {
    const state = stateOf(agent)
    if (state.running !== undefined) {
      const entry = state.running
      entry.controller.abort(new Error('compaction cancelled by the user'))
      const finished = await Promise.race([
        entry.settled.then(() => true),
        delay(settings.cancelTimeoutMs).then(() => false),
      ])
      refreshStatus()
      return finished
        ? { kind: 'success', text: CANCELLED_TEXT }
        : { kind: 'success', text: 'Cancellation requested; the summarizer has not stopped yet.' }
    }
    if (state.pending.length > 0) {
      removePending(state, 0)
      return { kind: 'success', text: 'Cancelled the queued compaction.' }
    }
    if (agent.status === 'idle' && compactionActive(agent)) {
      // A compaction started by another command module runs in this agent's
      // maintenance phase; cancelling the phase aborts it without clearing the
      // queued inbox work.
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      refreshStatus()
      return { kind: 'success', text: 'Cancellation requested for the active compaction.' }
    }
    return { kind: 'error', text: 'No queued or running compaction to cancel.' }
  }

  ctx.effect(() => {
    const disposers = []
    try {
      disposers.push(ctx.commands.register({
        name: COMPACT,
        description: 'Compact older conversation history before later queued messages (stop it with /compact-cancel)',
        handler: compactHandler,
      }))
    } catch (error) {
      // The registry refuses a duplicate global name, so a profile that still
      // mounts @deepseek-ai/dsh-command-compact leaves only the cancel command;
      // the message names the row to disable.
      ctx.logger.warn('compact-enhanced: /compact is already registered, disable the command-compact row so this plugin can replace it: %o', error)
    }
    disposers.push(ctx.commands.register({
      name: CANCEL,
      description: 'Cancel a queued or running manual compaction',
      handler: (invocation) => {
        if (invocation.rawInput.trim().length > 0) return { kind: 'error', text: CANCEL_USAGE }
        return cancel(invocation.agent)
      },
    }))
    // Agent presets register their own scoped /compact, which shadows a global
    // replacement for those agents. Handling the line at the service boundary
    // makes the queue apply no matter which definition the catalog resolves.
    const service = ctx.commands
    const originalExecute = service.execute
    let sequence = 0
    const execute = originalExecute === undefined ? undefined : async (agent, line, attachments, signal) => {
      if (line.startsWith(REMOVE_COMMAND + ' ')) {
        const commandId = line.slice(REMOVE_COMMAND.length + 1)
        const state = states.get(agent)
        const index = state?.pending.findIndex(item => item.commandId === commandId) ?? -1
        if (signal?.aborted || index < 0) {
          return { commandId, result: { kind: 'error', text: QUEUE_ITEM_GONE } }
        }
        removePending(state, index)
        return { commandId, result: { kind: 'success' } }
      }
      const parsed = parseCompact(line)
      if (parsed === undefined) return originalExecute.call(service, agent, line, attachments, signal)
      const commandId = `cmd-compact-enhanced-${randomUUID().slice(0, 8)}-${++sequence}`
      try {
        agent.session.append('command/run', {
          commandId,
          name: COMPACT,
          ...(parsed.raw.length === 0 ? {} : { args: parsed.raw }),
          source: { kind: 'user' },
        })
      } catch (error) {
        ctx.logger.warn('compact-enhanced: command/run append failed: %o', error)
      }
      const result = parsed.raw.trim().length > 0 ? { kind: 'error', text: USAGE } : request({ agent, commandId, rawInput: parsed.raw, signal })
      settle(agent, commandId, result)
      return { commandId, result }
    }
    // The catalog feeds the slash-menu hint. Replacing the compact descriptor
    // with a status line (and dropping its builtin id so the client cannot
    // re-localize it) is what surfaces queue and compaction state at a glance.
    const originalList = service.list
    const list = typeof originalList !== 'function' ? undefined : (agent) => {
      const descriptors = originalList.call(service, agent)
      const compactIndex = descriptors.findIndex((descriptor) => descriptor.name === COMPACT)
      const cancelIndex = descriptors.findIndex((descriptor) => descriptor.name === CANCEL)
      if (compactIndex === -1 && cancelIndex === -1) return descriptors
      const next = descriptors.slice()
      if (compactIndex !== -1) next[compactIndex] = Object.freeze({ name: COMPACT, description: compactStatus(agent) })
      if (cancelIndex !== -1) next[cancelIndex] = Object.freeze({ name: CANCEL, description: cancelStatus(agent) })
      return next
    }
    try {
      if (execute !== undefined) disposers.push(replaceRuntimeMethod(service, 'execute', execute))
      if (list !== undefined) disposers.push(replaceRuntimeMethod(service, 'list', list))
    } catch (error) {
      for (const dispose of disposers.reverse()) dispose()
      throw error
    }
    return () => {
      disposed = true
      for (const dispose of disposers.reverse()) dispose()
      for (const state of live) {
        if (state.timer !== undefined) {
          clearTimeout(state.timer)
          state.timer = undefined
        }
        stopQueue(state, QUEUE_REMOVED_TEXT)
        state.running?.controller.abort(new Error('compact-enhanced plugin disposed'))
      }
    }
  }, 'compact-enhanced lifecycle')
  return projectionReady?.then(() => {})
}
