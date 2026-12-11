import { useMemo, type ComponentType, type ReactNode } from 'react'
import {
  QUEUE_ACCEPTED_TEXT, QUEUE_PROJECTION, QUEUE_REMOVED_TEXT, QUEUE_STARTED_TEXT,
  REMOVE_COMMAND, type QueuedCompaction,
} from './queue-contract.js'
import { compactItemId, mergeQueue } from './queue-view.js'

const DOCK = 'conversation.input.dock'
const CHAT_NODE = 'conversation.chat.node'
type SlotName = typeof DOCK | typeof CHAT_NODE

interface NativeEntry {
  component: unknown
  options: { id?: string; key?: string; order?: number; priority?: number }
  locale?: string
  inject?: (sessionId: string) => unknown
}

interface Slots {
  entries(name: SlotName): readonly NativeEntry[]
  subscribe(name: SlotName, update: () => void): () => void
  inject(name: SlotName, register: () => () => void): void
  register<P extends object>(
    options: { name: SlotName; id?: string; key?: string; order?: number; priority: number;
      locale?: string; inject?: NativeEntry['inject'] },
    component: ComponentType<P>,
  ): () => void
}

interface ClientContext {
  get(key: 'remote'): {
    readonly commands: {
      execute(sessionId: string, line: string, attachments: readonly []): Promise<
        { ok: true; value?: { result: { kind: string } } } | { ok: false }
      >
    }
  }
  readonly slots: Slots
  effect(setup: () => () => void, label: string): void
}

interface QueueRow { id: string; content: readonly unknown[]; source: object }
interface InboxProjection { 'next-turn': readonly QueueRow[]; 'next-step': readonly QueueRow[] }
interface QueueAction { kind: string }
interface DockProps {
  sessionId: string
  useProjection(key: string): unknown
  updateQueue(itemId: string, action: QueueAction): Promise<void>
  renderFactorySlot(key: string, owner: { text?: unknown }): ReactNode
}

interface ChatProps {
  node: { data: { command: { outcome?: { text?: string } } } }
}

const EMPTY_PENDING: readonly QueuedCompaction[] = []
const EMPTY_INBOX: InboxProjection = { 'next-turn': [], 'next-step': [] }
const css = `
[data-queue-dock] li:has([data-compact-queue-label]) > div:last-child > button:is(:first-child, :last-child),
[data-chat-flow-kind="manual-compaction"]:has([data-compact-queue-hidden]) {
  display: none;
}
`

/** Shadow one native slot entry, forwarding its locale and business props. */
function wrapNative<P extends object>(
  slots: Slots,
  name: SlotName,
  selector: { id: string } | { key: string },
  wrap: (Native: ComponentType<P>) => ComponentType<P>,
) {
  slots.inject(name, () => {
    let native: NativeEntry | undefined
    let remove: (() => void) | undefined

    function update() {
      const entry = slots.entries(name).find(candidate => (candidate.options.priority ?? 0) === 0 && (
        'id' in selector ? candidate.options.id === selector.id : candidate.options.key === selector.key
      ))
      if (entry === native) return
      remove?.()
      remove = undefined
      native = entry
      if (entry === undefined) return
      remove = slots.register({
        name, ...selector, priority: -10, order: entry.options.order,
        locale: entry.locale, inject: entry.inject,
      }, wrap(entry.component as ComponentType<P>))
    }

    const unsubscribe = slots.subscribe(name, update)
    update()
    return () => {
      unsubscribe()
      remove?.()
    }
  })
}

export const name = 'compact-enhanced-queue'
export const inject = ['slots', 'remote', 'remote.commands']

export function apply(ctx: ClientContext) {
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = css
    document.head.append(style)
    return () => style.remove()
  }, 'queued compaction styles')

  wrapNative<DockProps>(ctx.slots, DOCK, { id: 'queue' },
    (Native) => function MixedQueue(props) {
      const inbox = (props.useProjection('inbox') as InboxProjection | undefined) ?? EMPTY_INBOX
      const pending = (props.useProjection(QUEUE_PROJECTION) as readonly QueuedCompaction[] | undefined) ?? EMPTY_PENDING
      const compactions = useMemo(() => new Map(pending.map(item => [compactItemId(item.commandId), item.commandId])), [pending])
      const rows = useMemo(() => mergeQueue(inbox['next-turn'], pending, item => {
        const id = compactItemId(item.commandId)
        return { id, content: [{ type: 'text', text: id }], source: { kind: 'compact-enhanced' } }
      }), [inbox, pending])
      const merged = useMemo(() => ({ ...inbox, 'next-turn': rows }), [inbox, rows])

      async function updateQueue(itemId: string, action: QueueAction) {
        const commandId = compactions.get(itemId)
        if (commandId === undefined) return props.updateQueue(itemId, action)
        if (action.kind !== 'remove') throw new Error('Queued compactions only support removal.')
        const response = await ctx.get('remote').commands.execute(props.sessionId, `${REMOVE_COMMAND} ${commandId}`, [])
        if (!response.ok || response.value?.result.kind !== 'success') {
          throw new Error('Could not remove the queued compaction.')
        }
      }

      return (
        <Native {...props}
          useProjection={() => merged}
          updateQueue={updateQueue}
          renderFactorySlot={(key, owner) => key === 'conversation.user.text'
            && typeof owner.text === 'string' && compactions.has(owner.text)
            ? <span data-compact-queue-label="">/compact</span>
            : props.renderFactorySlot(key, owner)}
        />
      )
    },
  )

  wrapNative<ChatProps>(ctx.slots, CHAT_NODE, { key: 'manual-compaction' },
    (Native) => function CompactHistory(props) {
      const text = props.node.data.command.outcome?.text
      if (text === QUEUE_ACCEPTED_TEXT || text === QUEUE_STARTED_TEXT || text === QUEUE_REMOVED_TEXT) {
        return <span data-compact-queue-hidden="" hidden />
      }
      return <Native {...props} />
    },
  )
}
