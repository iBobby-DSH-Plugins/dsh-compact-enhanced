import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, inject, name } from '../index.js'
import { QUEUE_ACCEPTED_TEXT, QUEUE_REMOVED_TEXT, REMOVE_COMMAND } from '../lib/queue-contract.js'
import { queueProjection } from '../lib/queue-projection.js'
import { mergeQueue } from '../lib/queue-view.js'

const projectQueue = (events) => events.reduce(queueProjection.apply, queueProjection.init()).pending

/** Mount the plugin against a recording context and a controllable agent. */
function harness(compactNow, config = {}, options = {}) {
  const definitions = new Map()
  let dispose
  let catalogChanges = 0
  const originalExecute = async () => 'delegated'
  const tokenMeter = { measure: () => ({ totalTokens: options.tokens ?? 0 }) }
  const ctx = {
    commands: {
      execute: originalExecute,
      register: (definition) => { definitions.set(definition.name, definition); return () => definitions.delete(definition.name) },
      notifyChange: () => { catalogChanges += 1 },
      list: () => [
        { name: 'compact', definitionId: '@deepseek-ai/dsh-command-compact', description: 'Compact older conversation history' },
        { name: 'compact-cancel', description: 'Cancel a queued or running manual compaction' },
        { name: 'other', definitionId: 'other/definition', description: 'Another command' },
      ],
    },
    get: (service) => {
      if (service === 'compaction') return options.noService === true ? undefined : { compactNow }
      if (service === 'tokenMeter') return options.noMeter === true ? undefined : tokenMeter
      return undefined
    },
    effect: (factory) => { dispose = factory() },
    logger: { warn: () => {} },
  }
  if (options.delegate !== undefined) {
    ctx.commands.find = () => ({ name: 'compact', description: 'scoped builtin', handler: options.delegate })
  }
  apply(ctx, { retryDelayMs: 5, maxQueueAttempts: 3, ...config })
  const agent = {
    status: 'idle',
    appended: [],
    idleResolvers: [],
    cancelCalls: [],
    inbox: {
      nextTurn: [],
      get hasPending() { return this.nextTurn.length > 0 },
    },
    turn: async () => false,
    wakeDriver() {},
    session: {
      log: [],
      append: (type, data) => {
        agent.appended.push({ type, data })
        agent.session.log.push({ type, data })
        return { type }
      },
    },
  }
  agent.cancel = (cause, options) => { agent.cancelCalls.push({ cause, options }) }
  agent.whenIdle = () => (agent.status === 'idle' ? Promise.resolve() : new Promise((resolve) => agent.idleResolvers.push(resolve)))
  agent.goBusy = () => { agent.status = 'running' }
  agent.goIdle = () => {
    agent.status = 'idle'
    for (const resolve of agent.idleResolvers.splice(0)) resolve()
  }
  const run = (command, commandId, rawInput = '') => definitions.get(command).handler({
    agent,
    commandId,
    rawInput,
    signal: new AbortController().signal,
  })
  const execute = (line) => ctx.commands.execute(agent, line, [], new AbortController().signal)
  const catalog = () => ctx.commands.list(agent)
  const changes = () => catalogChanges
  return { definitions, dispose: () => dispose(), agent, run, execute, catalog, changes, ctx }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 30))

function gate() {
  let open
  const waiting = new Promise(resolve => { open = resolve })
  return { waiting, open }
}

/** Each turn claims one follow-up. The driver stays busy across queued turns. */
function driveFollowups(agent, enter) {
  agent.turn = async () => {
    const message = agent.inbox.nextTurn.shift()
    if (message === undefined) return false
    agent.session.append('agent/inbox/spliced', {
      target: 'next-turn', start: 0, removedCount: 1, inserted: [],
    })
    await enter(message)
    return agent.inbox.hasPending
  }
  agent.wakeDriver = () => {
    if (agent.status === 'running') return
    agent.goBusy()
    void (async () => {
      try { while (await agent.turn()) {} }
      finally { agent.goIdle() }
    })()
  }
  agent.followup = (message) => {
    const start = agent.inbox.nextTurn.length
    agent.inbox.nextTurn.push(message)
    agent.session.append('agent/inbox/spliced', { target: 'next-turn', start, inserted: [message] })
    agent.wakeDriver()
  }
}

test('exposes the plugin contract', () => {
  assert.equal(name, 'compact-enhanced')
  assert.deepEqual(inject, ['commands', 'sessionProjections'])
})

test('starts compaction immediately when the agent is idle', async () => {
  const calls = []
  const { agent, run } = harness(async (owner, signal, commandId) => {
    calls.push({ owner, commandId, signal })
    return { shadowedSeqs: [1, 2, 3], shadowedTokenCount: 42, summarySeq: 9 }
  })
  const result = await run('compact', 'cmd-1')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /started in the background/)
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].commandId, 'cmd-1')
  assert.equal(calls[0].owner, agent)
  assert.equal(calls[0].signal.aborted, false)
  const done = agent.appended.at(-1)
  assert.equal(done.type, 'command/done')
  assert.equal(done.data.kind, 'success')
  assert.equal(done.data.text, 'Compacted 3 history items (~42 tokens).')
  assert.equal(done.data.sourceEventSeq, 9)
})

test('queues while the agent is busy and starts after it goes idle', async () => {
  const calls = []
  const { agent, run } = harness(async (owner, signal, commandId) => {
    calls.push(commandId)
    return { shadowedSeqs: [1], shadowedTokenCount: 5 }
  })
  agent.goBusy()
  const result = await run('compact', 'cmd-2')
  assert.match(result.text, /queued/)
  await flush()
  assert.deepEqual(calls, [])
  agent.goIdle()
  await flush()
  assert.deepEqual(calls, ['cmd-2'])
  assert.equal(agent.appended.at(-1).data.text, 'Compacted 1 history items (~5 tokens).')
})

test('runs A, compacts, then releases native B and C in order', { timeout: 2000 }, async () => {
  const initial = gate()
  const summary = gate()
  const summarizing = gate()
  const lastTurn = gate()
  const order = []
  const { agent, execute } = harness(async () => {
    order.push('compact:start')
    summarizing.open()
    await summary.waiting
    order.push('compact:end')
    return { shadowedSeqs: [1], shadowedTokenCount: 5 }
  })
  driveFollowups(agent, async (message) => {
    order.push(message.id)
    if (message.id === 'initial') await initial.waiting
    if (message.id === 'C') lastTurn.open()
  })

  const b = { id: 'B' }
  const c = { id: 'C' }
  agent.followup({ id: 'initial' })
  agent.followup({ id: 'A' })
  assert.equal((await execute('/compact')).result.kind, 'success')
  agent.followup(b)
  initial.open()
  await summarizing.waiting
  assert.deepEqual(order, ['initial', 'A', 'compact:start'])
  assert.equal(agent.inbox.nextTurn[0], b)
  agent.followup(c)
  assert.equal(agent.inbox.nextTurn[1], c)

  summary.open()
  await lastTurn.waiting
  assert.deepEqual(order, ['initial', 'A', 'compact:start', 'compact:end', 'B', 'C'])
})

test('cancelling queued compaction lets later native messages continue', { timeout: 2000 }, async () => {
  const initial = gate()
  const lastTurn = gate()
  const order = []
  const { agent, execute, run } = harness(async () => { order.push('compact'); return null })
  driveFollowups(agent, async (message) => {
    order.push(message.id)
    if (message.id === 'initial') await initial.waiting
    if (message.id === 'B') lastTurn.open()
  })
  agent.followup({ id: 'initial' })
  agent.followup({ id: 'A' })
  await execute('/compact')
  agent.followup({ id: 'B' })
  assert.equal((await run('compact-cancel', 'cancel-ordered')).kind, 'success')
  initial.open()
  await lastTurn.waiting
  assert.deepEqual(order, ['initial', 'A', 'B'])
})

test('deleting a queued compact row releases B and does not create a second command row', { timeout: 2000 }, async () => {
  const initial = gate()
  const later = gate()
  const order = []
  const { agent, execute } = harness(async () => { order.push('compact'); return null })
  driveFollowups(agent, async (message) => {
    order.push(message.id)
    if (message.id === 'initial') await initial.waiting
    if (message.id === 'B') later.open()
  })
  agent.followup({ id: 'initial' })
  agent.followup({ id: 'A' })
  const { commandId } = await execute('/compact')
  agent.followup({ id: 'B' })
  assert.deepEqual(projectQueue(agent.appended), [{ commandId, earlierMessageIds: ['A'] }])
  assert.equal((await execute(`${REMOVE_COMMAND} old-id`)).result.kind, 'error')
  assert.deepEqual(projectQueue(agent.appended), [{ commandId, earlierMessageIds: ['A'] }])
  assert.equal((await execute(`${REMOVE_COMMAND} ${commandId}`)).result.kind, 'success')
  assert.deepEqual(projectQueue(agent.appended), [])
  assert.equal(agent.appended.filter(event => event.type === 'command/run').length, 1)
  initial.open()
  await later.waiting
  assert.deepEqual(order, ['initial', 'A', 'B'])
})

test('a late delete cannot abort a running compaction', { timeout: 2000 }, async () => {
  const started = gate()
  const finish = gate()
  const { agent, execute } = harness(async (_owner, signal) => {
    started.open(signal)
    await finish.waiting
    return null
  })
  agent.goBusy()
  const { commandId } = await execute('/compact')
  agent.goIdle()
  const signal = await started.waiting
  assert.equal((await execute(`${REMOVE_COMMAND} ${commandId}`)).result.kind, 'error')
  assert.equal(signal.aborted, false)
  finish.open()
})

test('the queue projection drops only the compaction that starts and clears at resume', () => {
  const accept = commandId => ({
    type: 'command/done', data: { commandId, kind: 'success', text: QUEUE_ACCEPTED_TEXT },
  })
  const start = { type: 'compaction/start', data: { sourceCommandId: 'first' } }
  assert.deepEqual(projectQueue([accept('first'), accept('second'), start]), [
    { commandId: 'second', earlierMessageIds: [] },
  ])
  assert.deepEqual(projectQueue([accept('first'), { type: 'session/end-seed' }]), [])
})

test('failed compaction leaves B in the native queue without automatically sending it', { timeout: 2000 }, async () => {
  const initial = gate()
  const order = []
  const { agent, execute } = harness(async () => {
    order.push('compact')
    throw new Error('fixture: summary failed')
  })
  driveFollowups(agent, async (message) => {
    order.push(message.id)
    if (message.id === 'initial') await initial.waiting
  })
  const originalTurn = agent.turn
  const originalWake = agent.wakeDriver
  const b = { id: 'B' }
  agent.followup({ id: 'initial' })
  await execute('/compact')
  agent.followup(b)
  initial.open()
  await flush()
  assert.deepEqual(order, ['initial', 'compact'])
  assert.equal(agent.inbox.nextTurn[0], b)
  assert.equal(agent.turn, originalTurn)
  assert.equal(agent.wakeDriver, originalWake)
  assert.equal(agent.appended.at(-1).data.text, 'fixture: summary failed')
})

test('an interrupted earlier turn skips compaction and leaves B queued', async () => {
  let compacted = false
  const { agent, execute } = harness(async () => { compacted = true; return null })
  const originalWake = agent.wakeDriver
  agent.goBusy()
  await execute('/compact')
  const b = { id: 'B' }
  agent.inbox.nextTurn.push(b)
  agent.wakeDriver()
  agent.session.append('turn/end', { reason: { kind: 'aborted' } })
  agent.goIdle()
  await flush()
  assert.equal(compacted, false)
  assert.equal(agent.inbox.nextTurn[0], b)
  assert.equal(agent.wakeDriver, originalWake)
  assert.match(agent.appended.at(-1).data.text, /earlier work stopped/)
})

test('reports no compactable history', async () => {
  const { agent, run } = harness(async () => null)
  await run('compact', 'cmd-3')
  await flush()
  assert.equal(agent.appended.at(-1).data.text, 'No compactable history yet.')
})

test('runs native messages and multiple compactions in submission order', { timeout: 2000 }, async () => {
  const initial = gate()
  const firstStarted = gate()
  const firstMayFinish = gate()
  const finished = gate()
  const order = []
  const { agent, execute } = harness(async (_agent, _signal, commandId) => {
    order.push(commandId)
    if (commandId === first.commandId) {
      firstStarted.open()
      await firstMayFinish.waiting
    }
    return null
  })
  driveFollowups(agent, async (message) => {
    order.push(message.id)
    if (message.id === 'initial') await initial.waiting
    if (message.id === 'D') finished.open()
  })
  agent.followup({ id: 'initial' })
  agent.followup({ id: 'A' })
  const first = await execute('/compact')
  agent.followup({ id: 'B' })
  const second = await execute('/compact')
  agent.followup({ id: 'C' })
  assert.equal(second.result.kind, 'success')
  const mix = mergeQueue(agent.inbox.nextTurn, projectQueue(agent.appended), item => ({ id: item.commandId }))
  assert.deepEqual(mix.map(item => item.id), ['A', first.commandId, 'B', second.commandId, 'C'])
  initial.open()
  await firstStarted.waiting
  const third = await execute('/compact')
  assert.equal(third.result.kind, 'success')
  agent.followup({ id: 'D' })
  firstMayFinish.open()
  await finished.waiting
  assert.deepEqual(order, ['initial', 'A', first.commandId, 'B', second.commandId, 'C', third.commandId, 'D'])
})

test('deleting a later queued compaction preserves earlier boundaries', { timeout: 2000 }, async () => {
  const initial = gate()
  const finished = gate()
  const order = []
  const { agent, execute } = harness(async (_agent, _signal, id) => { order.push(id); return null })
  driveFollowups(agent, async message => {
    order.push(message.id)
    if (message.id === 'initial') await initial.waiting
    if (message.id === 'C') finished.open()
  })
  agent.followup({ id: 'initial' })
  agent.followup({ id: 'A' })
  const first = await execute('/compact')
  agent.followup({ id: 'B' })
  const second = await execute('/compact')
  agent.followup({ id: 'C' })
  assert.equal((await execute(`${REMOVE_COMMAND} ${second.commandId}`)).result.kind, 'success')
  initial.open()
  await finished.waiting
  assert.deepEqual(order, ['initial', 'A', first.commandId, 'B', 'C'])
})

test('consecutive queued compactions progress after cancelling the running one', { timeout: 2000 }, async () => {
  const started = gate()
  const last = gate()
  const calls = []
  const { agent, execute, run } = harness(async (_owner, signal, id) => {
    calls.push(id)
    if (calls.length === 1) {
      started.open()
      await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
    if (calls.length === 3) last.open()
    return null
  })
  const first = await execute('/compact')
  await started.waiting
  const second = await execute('/compact')
  const third = await execute('/compact')
  assert.equal((await run('compact-cancel', 'cancel-active')).text, 'Compaction cancelled.')
  await last.waiting
  assert.deepEqual(calls, [first.commandId, second.commandId, third.commandId])
  assert.equal(agent.inbox.hasPending, false)
})

test('rejects arguments on both commands', async () => {
  const { run } = harness(async () => null)
  assert.match((await run('compact', 'cmd-8', 'now')).text, /Usage: \/compact \(no arguments\)/)
  assert.match((await run('compact-cancel', 'cmd-9', 'now')).text, /Usage: \/compact-cancel \(no arguments\)/)
})

test('cancels a queued request before it starts', async () => {
  const calls = []
  const { agent, run } = harness(async (owner, signal, commandId) => {
    calls.push(commandId)
    return null
  })
  agent.goBusy()
  await run('compact', 'cmd-10')
  const cancelled = await run('compact-cancel', 'cmd-11')
  assert.equal(cancelled.kind, 'success')
  assert.match(cancelled.text, /Cancelled the queued/)
  agent.goIdle()
  await flush()
  assert.deepEqual(calls, [])
  assert.equal(agent.appended.at(-1).data.text, QUEUE_REMOVED_TEXT)
})

test('cancels a running request through its abort signal', async () => {
  let seen
  const { agent, run } = harness((owner, signal) => new Promise((resolve, reject) => {
    seen = signal
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  await run('compact', 'cmd-12')
  await flush()
  const cancelled = await run('compact-cancel', 'cmd-13')
  assert.equal(cancelled.kind, 'success')
  assert.equal(cancelled.text, 'Compaction cancelled.')
  await flush()
  assert.equal(seen.aborted, true)
  assert.equal(agent.appended.at(-1).data.kind, 'error')
  assert.equal(agent.appended.at(-1).data.text, 'Compaction cancelled.')
})

test('reports nothing to cancel', async () => {
  const { run } = harness(async () => null)
  const result = await run('compact-cancel', 'cmd-14')
  assert.equal(result.kind, 'error')
  assert.match(result.text, /No queued or running compaction/)
})

test('cancels a compaction started by another command module', async () => {
  const { agent, run } = harness(async () => null)
  agent.session.log.push({ type: 'compaction/start', data: {} })
  const result = await run('compact-cancel', 'cmd-14b')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /Cancellation requested/)
  assert.equal(agent.cancelCalls.length, 1)
  assert.deepEqual(agent.cancelCalls[0].cause, { kind: 'user' })
  assert.deepEqual(agent.cancelCalls[0].options, { keepInbox: true })
})

test('does not cancel while a finished compaction is only history', async () => {
  const { agent, run } = harness(async () => null)
  agent.session.log.push({ type: 'compaction/start', data: {} }, { type: 'compaction/end', data: {} })
  const result = await run('compact-cancel', 'cmd-14c')
  assert.equal(result.kind, 'error')
  assert.equal(agent.cancelCalls.length, 0)
})

test('shows the ready state and token count in the catalog', () => {
  const { catalog } = harness(async () => null, {}, { tokens: 3900 })
  const rows = catalog()
  const compact = rows.find((row) => row.name === 'compact')
  assert.equal(compact.description, 'Ready · 3.9k token')
  assert.equal('definitionId' in compact, false)
  const cancel = rows.find((row) => row.name === 'compact-cancel')
  assert.equal(cancel.description, 'No queued or running compaction to cancel')
  const other = rows.find((row) => row.name === 'other')
  assert.equal(other.definitionId, 'other/definition')
  assert.equal(other.description, 'Another command')
})

test('formats tokens with one decimal and a fixed k unit', () => {
  const expected = [[12345, '12.3k token'], [900, '0.9k token'], [1000, '1.0k token']]
  for (const [tokens, label] of expected) {
    const { catalog } = harness(async () => null, {}, { tokens })
    assert.equal(catalog().find((row) => row.name === 'compact').description, `Ready · ${label}`)
  }
})

test('omits the token count when it is zero or the meter is missing', () => {
  const zero = harness(async () => null, {}, { tokens: 0 })
  assert.equal(zero.catalog().find((row) => row.name === 'compact').description, 'Ready')
  const noMeter = harness(async () => null, {}, { noMeter: true })
  assert.equal(noMeter.catalog().find((row) => row.name === 'compact').description, 'Ready')
})

test('shows queued and compacting states in the catalog', async () => {
  const { agent, run, catalog } = harness(async () => new Promise(() => {}), {}, { tokens: 2000 })
  agent.goBusy()
  await run('compact', 'cmd-state-1')
  assert.equal(catalog().find((row) => row.name === 'compact').description, 'Queued · 2.0k token')
  assert.equal(catalog().find((row) => row.name === 'compact-cancel').description, 'Cancel the next queued compaction')
  agent.goIdle()
  await flush()
  assert.equal(catalog().find((row) => row.name === 'compact').description, 'Compacting · 2.0k token')
  assert.equal(catalog().find((row) => row.name === 'compact-cancel').description, 'Cancel the running compaction')
})

test('prefers the agent-scoped token meter for the status line', () => {
  const { agent, catalog } = harness(async () => null, {}, { tokens: 3900 })
  agent.ctx = { get: (service) => (service === 'tokenMeter' ? { measure: () => ({ totalTokens: 5000 }) } : undefined) }
  assert.equal(catalog().find((row) => row.name === 'compact').description, 'Ready · 5.0k token')
})

test('republishes the catalog when the compaction state changes', async () => {
  const { agent, run, changes } = harness(async () => ({ shadowedSeqs: [1], shadowedTokenCount: 3 }))
  const before = changes()
  await run('compact', 'cmd-changes')
  await flush()
  assert.ok(changes() > before)
  assert.ok(agent.appended.length > 0)
})

test('maps documented compaction failures to human text', async () => {
  const { agent, run } = harness(async () => {
    throw Object.assign(new Error('summarizer exploded'), { name: 'ManualCompactionError', code: 'summary' })
  })
  await run('compact', 'cmd-15')
  await flush()
  assert.equal(agent.appended.at(-1).data.kind, 'error')
  assert.match(agent.appended.at(-1).data.text, /could not produce a useful summary/)
})

test('retries a start that raced a new turn', async () => {
  let attempts = 0
  const { agent, run } = harness(() => {
    attempts += 1
    if (attempts < 3) throw Object.assign(new Error('agent already has active work'), { name: 'ManualCompactionError', code: 'busy' })
    return Promise.resolve({ shadowedSeqs: [1], shadowedTokenCount: 1 })
  })
  await run('compact', 'cmd-16')
  await flush()
  assert.equal(attempts, 3)
  assert.equal(agent.appended.at(-1).data.kind, 'success')
})

test('gives up after the configured queue attempts', async () => {
  let attempts = 0
  const { agent, run } = harness(() => {
    attempts += 1
    throw Object.assign(new Error('agent already has active work'), { name: 'ManualCompactionError', code: 'busy' })
  })
  await run('compact', 'cmd-17')
  await flush()
  assert.equal(attempts, 3)
  assert.match(agent.appended.at(-1).data.text, /Compaction is unavailable/)
})

test('prefers the compaction service isolated inside the agent scope', async () => {
  const rootCalls = []
  const scopedCalls = []
  const { agent, run } = harness(async () => {
    rootCalls.push(1)
    return null
  })
  agent.ctx = {
    get: (service) => (service === 'compaction'
      ? { compactNow: async () => { scopedCalls.push(1); return { shadowedSeqs: [1], shadowedTokenCount: 2 } } }
      : undefined),
  }
  await run('compact', 'cmd-scoped')
  await flush()
  assert.deepEqual(rootCalls, [])
  assert.deepEqual(scopedCalls, [1])
  assert.equal(agent.appended.at(-1).data.text, 'Compacted 1 history items (~2 tokens).')
})

test('reports a missing compaction service instead of hanging', async () => {
  const { agent, run } = harness(async () => null, {}, { noService: true })
  const result = await run('compact', 'cmd-missing')
  assert.equal(result.kind, 'error')
  assert.match(result.text, /Compaction is unavailable/)
})

test('delegates to the compact definition resolved for the agent', async () => {
  const calls = []
  const { agent, run } = harness(async () => { throw new Error('root service must not be used') }, {}, {
    noService: true,
    delegate: async (invocation) => {
      calls.push(invocation)
      return { kind: 'success', text: 'Compacted 4 history items (~9 tokens).', sourceEventSeq: 5 }
    },
  })
  const result = await run('compact', 'cmd-d1')
  assert.equal(result.kind, 'success')
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].commandId, 'cmd-d1')
  assert.equal(calls[0].agent, agent)
  assert.equal(agent.appended.at(-1).data.text, 'Compacted 4 history items (~9 tokens).')
  assert.equal(agent.appended.at(-1).data.sourceEventSeq, 5)
})

test('cancels a delegated run through its signal', async () => {
  const { agent, run } = harness(async () => { throw new Error('root service must not be used') }, {}, {
    noService: true,
    delegate: (invocation) => new Promise((resolve) => {
      invocation.signal.addEventListener('abort', () => resolve({ kind: 'error', text: 'Compaction cancelled.' }), { once: true })
    }),
  })
  await run('compact', 'cmd-d2')
  await flush()
  const cancelled = await run('compact-cancel', 'cmd-d3')
  assert.equal(cancelled.text, 'Compaction cancelled.')
  await flush()
  assert.equal(agent.appended.at(-1).data.kind, 'error')
  assert.equal(agent.appended.at(-1).data.text, 'Compaction cancelled.')
})

test('reports a pending request when the summarizer ignores the abort', async () => {
  const { run } = harness(() => new Promise(() => {}), { cancelTimeoutMs: 5 })
  await run('compact', 'cmd-t1')
  await flush()
  const cancelled = await run('compact-cancel', 'cmd-t2')
  assert.equal(cancelled.kind, 'success')
  assert.match(cancelled.text, /has not stopped yet/)
})

test('handles /compact at the command service boundary', async () => {
  const { agent, execute } = harness(async () => ({ shadowedSeqs: [1], shadowedTokenCount: 5 }))
  const handled = await execute('/compact')
  assert.ok(handled)
  assert.match(handled.result.text, /started in the background/)
  assert.equal(agent.appended[0].type, 'command/run')
  assert.equal(agent.appended.at(-1).type, 'command/done')
  await flush()
  assert.match(agent.appended.at(-1).data.text, /Compacted 1 history items/)
  assert.equal(await execute('/compact-cancel'), 'delegated')
  assert.equal(await execute('/other'), 'delegated')
})

test('restores the command service when the plugin unmounts', async () => {
  const { dispose, ctx } = harness(async () => null)
  const wrapped = ctx.commands.execute
  dispose()
  assert.notEqual(ctx.commands.execute, wrapped)
  assert.equal(await ctx.commands.execute({}, '/compact', [], new AbortController().signal), 'delegated')
})

test('keeps the cancel command when compact is already registered', () => {
  const definitions = new Map()
  const warnings = []
  const ctx = {
    commands: {
      register: (definition) => {
        if (definition.name === 'compact') throw new Error('command "compact" is already registered')
        definitions.set(definition.name, definition)
        return () => definitions.delete(definition.name)
      },
    },
    get: (service) => (service === 'compaction' ? { compactNow: async () => null } : undefined),
    effect: (factory) => { factory() },
    logger: { warn: (...args) => warnings.push(args.map(String).join(' ')) },
  }
  apply(ctx, {})
  assert.equal(definitions.has('compact'), false)
  assert.equal(definitions.has('compact-cancel'), true)
  assert.equal(warnings.some((line) => line.includes('/compact is already registered')), true)
})

test('shutdown drops the queue and aborts the running attempt', async () => {
  let signal
  const { agent, run, dispose } = harness((owner, attemptSignal) => new Promise((resolve, reject) => {
    signal = attemptSignal
    attemptSignal.addEventListener('abort', () => reject(attemptSignal.reason), { once: true })
  }))
  await run('compact', 'cmd-18')
  await flush()
  dispose()
  await flush()
  assert.equal(signal.aborted, true)
  assert.equal(agent.appended.at(-1).data.text, 'Compaction cancelled.')
})
