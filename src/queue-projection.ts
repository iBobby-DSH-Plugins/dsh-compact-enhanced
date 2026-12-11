import { z } from 'zod'
import {
  QUEUE_ACCEPTED_TEXT, QUEUE_PROJECTION, QUEUE_STARTED_TEXT, type QueuedCompaction,
} from './queue-contract.js'

type QueueEvent =
  | { type: 'session/end-seed' }
  | { type: 'agent/inbox/spliced'; data: {
    target: string; start: number; removedCount?: number; inserted: readonly { id: string }[]
  } }
  | { type: 'compaction/start'; data: { sourceCommandId?: string } }
  | { type: 'command/done'; data: { commandId: string; kind: string; text?: string } }

interface State {
  readonly inboxIds: readonly string[]
  readonly pending: readonly QueuedCompaction[]
}

const pendingSchema = z.array(z.object({ commandId: z.string(), earlierMessageIds: z.array(z.string()) }))
const stateSchema = z.object({ inboxIds: z.array(z.string()), pending: pendingSchema })

function remove(state: State, commandId: string | undefined): State {
  if (!state.pending.some(item => item.commandId === commandId)) return state
  return { ...state, pending: state.pending.filter(item => item.commandId !== commandId) }
}

export const queueProjection = {
  key: QUEUE_PROJECTION,
  stateVersion: 2,
  stateSchema,
  init: (): State => ({ inboxIds: [], pending: [] }),
  apply(state: State, event: QueueEvent): State {
    switch (event.type) {
      case 'agent/inbox/spliced': {
        const { target, start, removedCount, inserted } = event.data
        if (target !== 'next-turn') return state
        const inboxIds = [...state.inboxIds]
        inboxIds.splice(start, removedCount ?? 0, ...inserted.map(message => message.id))
        return { ...state, inboxIds }
      }
      case 'session/end-seed':
        // Native inbox entries survive replay. Pending compactions belong to the old process.
        return state.pending.length === 0 ? state : { ...state, pending: [] }
      case 'compaction/start':
        return remove(state, event.data.sourceCommandId)
      case 'command/done': {
        const { commandId, kind, text } = event.data
        if (kind === 'success' && (text === QUEUE_ACCEPTED_TEXT || text === QUEUE_STARTED_TEXT)) {
          return { ...state, pending: [...state.pending, { commandId, earlierMessageIds: state.inboxIds }] }
        }
        return remove(state, commandId)
      }
      default:
        return state
    }
  },
  wire: { viewSchema: pendingSchema, view: (state: State) => state.pending, summary: false },
}
