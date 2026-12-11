export const QUEUE_PROJECTION = 'compactEnhancedQueue'
export const QUEUE_ACCEPTED_TEXT = 'Compaction queued after earlier messages. Later messages will wait.'
export const QUEUE_STARTED_TEXT = 'Compaction started in the background.'
export const QUEUE_REMOVED_TEXT = 'Queued compaction removed.'
export const REMOVE_COMMAND = '/compact-enhanced-remove'
export const QUEUE_ITEM_GONE = 'This compaction is no longer queued.'

export interface QueuedCompaction {
  readonly commandId: string
  readonly earlierMessageIds: readonly string[]
}
