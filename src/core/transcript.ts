// Builds the transcript the UI shows from what the Agent SDK emits: stream events
// while a reply is generated, complete assistant messages, tool results, and the
// stored messages of a session that is opened again. The other entries of the
// session's file go between them: what the model got besides, and bookkeeping (context.ts).
//
// Items are mutated in place and every change is recorded against the top-level
// item it belongs to, so the caller can send the changed top-level items as one
// batch. New top-level items are only ever appended.

import type { ImageData, TaskInfo, ToolResult, TranscriptItem } from '@shared/types'
import { ContextReader } from './context'
import { parseRelay } from './review'
import type { FileEntry, LocatedEntry } from './session-file'

type ToolItem = Extract<TranscriptItem, { kind: 'tool' }>
type TextItem = Extract<TranscriptItem, { kind: 'text' | 'thinking' }>

/** The subset of Anthropic API content blocks the transcript uses. */
interface Block {
  type: string
  text?: string
  thinking?: string
  id?: string
  name?: string
  input?: unknown
  tool_use_id?: string
  content?: unknown
  is_error?: boolean
  source?: { type?: string; media_type?: string; data?: string }
}

interface ApiMessage {
  id?: string
  content?: string | Block[]
}

interface StreamEvent {
  type: string
  index?: number
  message?: { id?: string }
  content_block?: Block
  delta?: { type: string; text?: string; thinking?: string; partial_json?: string }
}

/** Entries that record the system prompt. */
const PROMPT_TYPES = ['api-request-shape', 'attachment: prompt_snapshot']

export interface StoredMessage {
  type: 'user' | 'assistant' | 'system'
  uuid: string
  message: unknown
  parent_tool_use_id: string | null
  /** ISO 8601. In getSessionMessages' results, though not in its types. */
  timestamp?: string
}

/** The conversation a fork copied, and when (after forkSession returned). */
export interface ForkOrigin {
  id: string
  title: string
  at: number
  /** When the copy's last message was written, which forkSession overwrites with the time of the fork. */
  lastAt: number | null
}

export class TranscriptBuilder {
  readonly items: TranscriptItem[] = []
  /** Claude Code's task list, as the task tools built it. */
  tasks: TaskInfo[] = []
  /** A user message has been added. */
  hasMessages = false
  private tasksChanged = false
  /** The turn in progress: when it started, and its last main-thread message so far. */
  private turn: { startedAt: number; lastAt: number | null; messageId: string | null } | null = null
  private readonly tools = new Map<string, ToolItem>()
  private readonly rootOf = new Map<TranscriptItem, TranscriptItem>()
  private readonly changed = new Set<TranscriptItem>()
  /** API message id being streamed, per parent tool use ('' for the main thread). */
  private readonly streaming = new Map<string, string>()
  /** Stream block `${messageId}:${index}` → the item it fills. */
  private readonly blocks = new Map<string, TranscriptItem>()
  /** Text and thinking items created by streaming, waiting for their complete message. */
  private readonly streamed = new Map<string, TextItem[]>()
  private readonly context = new ContextReader()
  private hasPrompt = false
  private counter = 0

  /** Whether the task list changed since the last call. */
  takeTasksChanged(): boolean {
    const changed = this.tasksChanged
    this.tasksChanged = false
    return changed
  }

  /** The changed top-level items since the last call, in transcript order for new ones. */
  takeChanges(): TranscriptItem[] {
    const list = [...this.changed]
    this.changed.clear()
    return list
  }

  addUser(id: string, text: string, images: ImageData[], queued: boolean, at: number | null): void {
    this.hasMessages = true
    this.add({ kind: 'user', id, text, images, queued, relay: parseRelay(text), at }, null)
  }

  /** When the turn in progress started; null between turns. */
  get turnStartedAt(): number | null {
    return this.turn?.startedAt ?? null
  }

  /** A turn starts, unless one is in progress (a message sent while it runs joins it). */
  startTurn(at: number): void {
    this.turn ??= { startedAt: at, lastAt: null, messageId: null }
  }

  /** A main-thread assistant message or tool result of the turn; `at` null when its time is unknown. */
  touchTurn(at: number | null, messageId: string): void {
    if (!this.turn) return
    if (at !== null) this.turn.lastAt = Math.max(at, this.turn.startedAt)
    this.turn.messageId = messageId
  }

  /** Ends the turn in progress. One that got a reply gets an item saying when it finished. */
  endTurn(): void {
    const turn = this.turn
    this.turn = null
    if (turn?.lastAt == null || turn.messageId === null) return
    this.add({ kind: 'turn', id: this.nextId('turn'), startedAt: turn.startedAt, finishedAt: turn.lastAt, messageId: turn.messageId }, null)
  }

  /** The input of a tool call, at any depth. */
  toolInput(id: string): { name: string; input: Record<string, unknown> } | undefined {
    const tool = this.tools.get(id)
    return tool && { name: tool.name, input: tool.input }
  }

  /**
   * Claude Code's echo of a message the user sent, with its images as the conversation keeps
   * them: a large one scaled down, maybe re-encoded as JPEG. They replace the ones sent.
   */
  applyEcho(id: string, raw: unknown): void {
    const item = this.items.find((i) => i.kind === 'user' && i.id === id)
    const content = (raw as ApiMessage).content
    const images = Array.isArray(content) ? content.flatMap((b) => imageOf(b)) : []
    if (item?.kind !== 'user' || (images.length === 0 && item.images.length === 0)) return
    item.images = images
    this.touch(item)
  }

  markDelivered(ids: Iterable<string>): void {
    const wanted = new Set(ids)
    for (const item of this.items) {
      if (item.kind === 'user' && item.queued && wanted.has(item.id)) {
        item.queued = false
        this.touch(item)
      }
    }
  }

  markAllDelivered(): void {
    for (const item of this.items) {
      if (item.kind === 'user' && item.queued) {
        item.queued = false
        this.touch(item)
      }
    }
  }

  addNotice(level: 'info' | 'error', text: string): void {
    this.add({ kind: 'notice', id: this.nextId('notice'), level, text }, null)
  }

  addCommandOutput(text: string): void {
    if (text.trim()) this.add({ kind: 'command_output', id: this.nextId('command'), text }, null)
  }

  addCompact(trigger: 'manual' | 'auto', preTokens: number): void {
    this.add({ kind: 'compact', id: this.nextId('compact'), trigger, preTokens }, null)
  }

  /** Entries of the session's file, read as Claude Code writes them. The messages among them come from the live stream instead. */
  applyFileEntries(entries: LocatedEntry[]): void {
    this.addFileEntries(entries.filter(({ entry }) => !shownAsMessage(entry)))
  }

  /** The entries from before the last compaction of a session that is opened again. */
  addCompacted(entries: LocatedEntry[]): void {
    if (entries.length === 0) return
    // A reader of their own: what the model has now is news to the transcript, whatever it had then.
    this.add({ kind: 'entries', id: this.nextId('entries'), entries: new ContextReader().read(entries), compacted: true }, null)
  }

  /**
   * A run of file entries is one item, so they go into the last one when it holds such a run. The
   * first system prompt gets an item of its own, which the view puts above the transcript.
   */
  private addFileEntries(located: LocatedEntry[]): void {
    let entries = this.context.read(located)
    const prompt = this.hasPrompt ? undefined : entries.find((e) => e.context !== null && PROMPT_TYPES.includes(e.type))
    if (prompt) {
      this.hasPrompt = true
      this.add({ kind: 'prompt', id: this.nextId('prompt'), entry: prompt }, null)
      entries = entries.filter((e) => e !== prompt)
    }
    if (entries.length === 0) return
    const last = this.items.at(-1)
    if (last?.kind === 'entries' && !last.compacted) {
      last.entries.push(...entries)
      this.touch(last)
      return
    }
    this.add({ kind: 'entries', id: this.nextId('entries'), entries, compacted: false }, null)
  }

  /** Ends every stream in progress, e.g. after an interrupt. */
  endStreams(): void {
    for (const list of this.streamed.values()) {
      for (const item of list) {
        item.streaming = false
        this.touch(item)
      }
    }
    for (const tool of this.tools.values()) {
      if (tool.partialInput !== null) {
        tool.partialInput = null
        this.touch(tool)
      }
    }
    this.streamed.clear()
    this.blocks.clear()
    this.streaming.clear()
  }

  applyStreamEvent(raw: unknown, parentToolUseId: string | null): void {
    const event = raw as StreamEvent
    const key = parentToolUseId ?? ''
    if (event.type === 'message_start') {
      if (event.message?.id) this.streaming.set(key, event.message.id)
      return
    }
    if (event.type === 'message_stop') {
      this.streaming.delete(key)
      return
    }
    const messageId = this.streaming.get(key)
    if (messageId === undefined || event.index === undefined) return
    const blockKey = `${messageId}:${event.index}`

    if (event.type === 'content_block_start' && event.content_block) {
      const block = event.content_block
      if (block.type === 'text' || block.type === 'thinking') {
        const item: TextItem =
          block.type === 'text'
            ? { kind: 'text', id: this.nextId(messageId), text: block.text ?? '', streaming: true }
            : { kind: 'thinking', id: this.nextId(messageId), text: block.thinking ?? '', streaming: true }
        this.add(item, parentToolUseId)
        this.blocks.set(blockKey, item)
        const list = this.streamed.get(messageId) ?? []
        list.push(item)
        this.streamed.set(messageId, list)
      } else if (block.type === 'tool_use' && block.id && !this.tools.has(block.id)) {
        const item: ToolItem = { kind: 'tool', id: block.id, name: block.name ?? 'unknown', input: {}, partialInput: '', result: null, children: [] }
        this.add(item, parentToolUseId)
        this.blocks.set(blockKey, item)
      }
      return
    }

    if (event.type === 'content_block_delta' && event.delta) {
      const item = this.blocks.get(blockKey)
      if (!item) return
      const delta = event.delta
      if (delta.type === 'text_delta' && item.kind === 'text') item.text += delta.text ?? ''
      else if (delta.type === 'thinking_delta' && item.kind === 'thinking') item.text += delta.thinking ?? ''
      else if (delta.type === 'input_json_delta' && item.kind === 'tool' && item.partialInput !== null) item.partialInput += delta.partial_json ?? ''
      else return
      this.touch(item)
    }
  }

  applyAssistant(raw: unknown, parentToolUseId: string | null): void {
    const message = raw as ApiMessage
    if (!Array.isArray(message.content)) return
    const messageId = message.id ?? this.nextId('message')
    const pending = this.streamed.get(messageId) ?? []
    for (const block of message.content) {
      if (block.type === 'text' || block.type === 'thinking') {
        const text = (block.type === 'text' ? block.text : block.thinking) ?? ''
        const index = pending.findIndex((p) => p.kind === block.type)
        const item = index === -1 ? undefined : pending.splice(index, 1)[0]
        if (item) {
          item.text = text
          item.streaming = false
          this.touch(item)
        } else if (text.trim()) {
          this.add(block.type === 'text' ? { kind: 'text', id: this.nextId(messageId), text, streaming: false } : { kind: 'thinking', id: this.nextId(messageId), text, streaming: false }, parentToolUseId)
        }
      } else if (block.type === 'tool_use' && block.id) {
        const input = isRecord(block.input) ? block.input : {}
        const existing = this.tools.get(block.id)
        if (existing) {
          existing.input = input
          existing.partialInput = null
          this.touch(existing)
        } else {
          this.add({ kind: 'tool', id: block.id, name: block.name ?? 'unknown', input, partialInput: null, result: null, children: [] }, parentToolUseId)
        }
      }
    }
    if (pending.length === 0) this.streamed.delete(messageId)
  }

  /**
   * Tool results in a user message. Other user content is handled by the caller.
   * `structured` is the tool's own output, which live messages carry for their
   * single tool result. Returns the tool calls that finished.
   */
  applyToolResults(raw: unknown, structured?: unknown): ToolItem[] {
    const message = raw as ApiMessage
    if (!Array.isArray(message.content)) return []
    const results = message.content.filter((b) => b.type === 'tool_result' && b.tool_use_id)
    const finished: ToolItem[] = []
    for (const block of results) {
      const tool = this.tools.get(block.tool_use_id ?? '')
      if (!tool) continue
      tool.result = toolResult(block)
      this.touch(tool)
      finished.push(tool)
      if (!tool.result.isError) this.trackTask(tool, tool.result.text, results.length === 1 ? structured : undefined)
    }
    return finished
  }

  /**
   * A session's stored messages, as getSessionMessages returns them; its last turn ends with
   * them. A fork's copy of another conversation is the messages up to `fork.at`, and its last
   * one carries the time of the fork (forkSession stamps it so) in place of `fork.lastAt`.
   * `between`: the session file's entries not shown as messages, by the message each follows ('' for none).
   */
  applyHistory(messages: StoredMessage[], fork: ForkOrigin | null = null, between: ReadonlyMap<string, LocatedEntry[]> = new Map()): void {
    this.addFileEntries(between.get('') ?? [])
    const copied = fork ? messages.findLastIndex((m) => (timeOf(m) ?? 0) <= fork.at) : -1
    if (fork && copied === -1) this.addFork(fork)
    for (const [i, m] of messages.entries()) {
      const at = fork && i === copied ? fork.lastAt : timeOf(m)
      if (m.type === 'assistant') {
        this.applyAssistant(m.message, m.parent_tool_use_id)
        if (m.parent_tool_use_id === null) this.touchTurn(at, m.uuid)
      } else if (m.type === 'user') {
        const message = m.message as ApiMessage
        if (Array.isArray(message.content) && message.content.some((b) => b.type === 'tool_result')) {
          this.applyToolResults(message)
          if (m.parent_tool_use_id === null) this.touchTurn(at, m.uuid)
        } else {
          this.applyStoredUserText(m.uuid, message, at)
        }
      }
      this.addFileEntries(between.get(m.uuid) ?? [])
      if (fork && i === copied) {
        this.endTurn()
        this.addFork(fork)
      }
    }
    this.endTurn()
  }

  private addFork(fork: ForkOrigin): void {
    this.add({ kind: 'fork', id: this.nextId('fork'), fromId: fork.id, fromTitle: fork.title }, null)
  }

  /** A stored user message other than tool results. A prompt, and a background task's notification, start a turn. */
  private applyStoredUserText(uuid: string, message: ApiMessage, at: number | null): void {
    const blocks = blocksOf(message.content)
    const text = textOf(blocks)
    const images = blocks.flatMap((b) => imageOf(b))
    const stored = classifyStoredUserText(text)
    switch (stored.kind) {
      case 'user':
        this.endTurn()
        this.addUser(uuid, stored.text, images, false, at)
        if (at !== null) this.startTurn(at)
        return
      case 'command_output':
        this.addCommandOutput(stored.text)
        return
      case 'notice':
        this.endTurn()
        this.addNotice('info', stored.text)
        if (at !== null) this.startTurn(at)
        return
      case 'interrupted':
        this.addNotice('info', 'Interrupted')
        return
      case 'compact':
        this.add({ kind: 'compact', id: uuid, trigger: null, preTokens: null }, null)
        return
      case 'hidden':
        // Its entry of the session's file shows it.
        return
    }
  }

  private trackTask(tool: ToolItem, text: string, structured: unknown): void {
    const input = tool.input
    if (tool.name === 'TaskCreate') {
      // Stored sessions only keep the result text: "Task #3 created successfully: ...".
      const id = (structured as { task?: { id?: unknown } } | undefined)?.task?.id ?? /^Task #(\S+) created/.exec(text)?.[1]
      if (typeof id !== 'string') return
      const subject = stringOf(input.subject)
      this.tasks = [...this.tasks.filter((t) => t.id !== id), { id, subject, activeForm: stringOf(input.activeForm) || subject, status: 'pending' }]
    } else if (tool.name === 'TaskUpdate') {
      const id = stringOf(input.taskId)
      if (input.status === 'deleted') {
        this.tasks = this.tasks.filter((t) => t.id !== id)
      } else {
        this.tasks = this.tasks.map((t) =>
          t.id !== id
            ? t
            : {
                ...t,
                subject: stringOf(input.subject) || t.subject,
                activeForm: stringOf(input.activeForm) || t.activeForm,
                status: isTaskStatus(input.status) ? input.status : t.status,
              },
        )
      }
    } else if (tool.name === 'TaskList') {
      const listed = (structured as { tasks?: { id: string; subject: string; status: unknown }[] } | undefined)?.tasks
      if (!listed) return
      this.tasks = listed.map((l) => {
        const known = this.tasks.find((t) => t.id === l.id)
        return { id: l.id, subject: l.subject, activeForm: known?.activeForm ?? l.subject, status: isTaskStatus(l.status) ? l.status : 'pending' }
      })
    } else {
      return
    }
    this.tasksChanged = true
  }

  private add(item: TranscriptItem, parentToolUseId: string | null): void {
    const parent = parentToolUseId === null ? undefined : this.tools.get(parentToolUseId)
    if (parent) {
      parent.children.push(item)
      this.rootOf.set(item, this.rootOf.get(parent) ?? parent)
    } else {
      this.items.push(item)
      this.rootOf.set(item, item)
    }
    if (item.kind === 'tool') this.tools.set(item.id, item)
    this.touch(item)
  }

  private touch(item: TranscriptItem): void {
    const root = this.rootOf.get(item)
    if (root) this.changed.add(root)
  }

  private nextId(prefix: string): string {
    return `${prefix}:${this.counter++}`
  }
}

/** notice: a background task's notification, which Claude Code answers in a turn of its own. */
export type StoredUserText =
  | { kind: 'user'; text: string }
  | { kind: 'command_output'; text: string }
  | { kind: 'notice'; text: string }
  | { kind: 'interrupted' }
  | { kind: 'compact' }
  | { kind: 'hidden' }

/**
 * Claude Code stores some things it injects as user messages: slash command
 * invocations and their output, system reminders, background task
 * notifications, interruptions and compaction summaries.
 */
export function classifyStoredUserText(raw: string): StoredUserText {
  const text = raw.trim()
  const command = /^<command-name>([^<]*)<\/command-name>/.exec(text)
  if (command) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim() ?? ''
    const name = command[1]?.trim() ?? ''
    return { kind: 'user', text: args ? `${name} ${args}` : name }
  }
  const stdout = /^<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(text)
  if (stdout) return { kind: 'command_output', text: stdout[1] ?? '' }
  if (text.startsWith('<system-reminder>') || text.startsWith('<local-command-caveat>')) return { kind: 'hidden' }
  if (text.startsWith('<task-notification>')) {
    const summary = /<summary>([\s\S]*?)<\/summary>/.exec(text)?.[1]?.trim()
    return { kind: 'notice', text: summary ?? 'Background task update' }
  }
  if (text.startsWith('[Request interrupted by user')) return { kind: 'interrupted' }
  if (text.startsWith('This session is being continued from a previous conversation')) return { kind: 'compact' }
  return { kind: 'user', text: raw }
}

/** Whether the transcript shows an entry of the session's file as a message: a prompt, a reply, a tool call or result, a command or its output. A compaction's summary goes in as an entry, after its divider. */
export function shownAsMessage(entry: FileEntry): boolean {
  if (entry.type === 'assistant') return true
  if (entry.type !== 'user' || entry.isMeta === true) return false
  const blocks = blocksOf(entry.message?.content)
  return blocks.some((b) => b.type === 'tool_result') || !['hidden', 'compact'].includes(classifyStoredUserText(textOf(blocks)).kind)
}

/** The model that wrote the last main-thread reply; null when there is none. Claude Code writes its own notices as replies of `<synthetic>`. */
export function lastModel(messages: { type?: unknown; message?: unknown; parent_tool_use_id?: unknown; isSidechain?: unknown }[]): string | null {
  const modelOf = (m: (typeof messages)[number]): unknown => (m.message as { model?: unknown } | undefined)?.model
  const last = messages.findLast((m) => m.type === 'assistant' && !m.parent_tool_use_id && m.isSidechain !== true && typeof modelOf(m) === 'string' && modelOf(m) !== '<synthetic>')
  return last ? (modelOf(last) as string) : null
}

function blocksOf(content: unknown): Block[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return Array.isArray(content) ? (content as Block[]) : []
}

function textOf(blocks: Block[]): string {
  return blocks
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('\n')
}

function toolResult(block: Block): ToolResult {
  const content = block.content
  if (typeof content === 'string') return { text: content, isError: block.is_error === true, images: [] }
  const parts = Array.isArray(content) ? (content as Block[]) : []
  return {
    text: parts
      .filter((p) => p.type === 'text')
      .map((p) => p.text ?? '')
      .join('\n'),
    isError: block.is_error === true,
    images: parts.flatMap((p) => imageOf(p)),
  }
}

function timeOf(message: StoredMessage): number | null {
  const time = message.timestamp ? Date.parse(message.timestamp) : NaN
  return Number.isNaN(time) ? null : time
}

function imageOf(block: Block): ImageData[] {
  if (block.type !== 'image' || block.source?.type !== 'base64' || !block.source.media_type || !block.source.data) return []
  return [{ mediaType: block.source.media_type, data: block.source.data }]
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function isTaskStatus(value: unknown): value is TaskInfo['status'] {
  return value === 'pending' || value === 'in_progress' || value === 'completed'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
