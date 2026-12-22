// One conversation: a Claude Code session driven through the Agent SDK.
//
// While the conversation is in use it holds one long-lived query() in streaming
// input mode, which is one Claude Code process. Messages go in through an input
// queue, so they can be sent while a turn runs; everything the process emits is
// folded into the transcript and the meta, and the owner is told what changed.
//
// The agent is Claude Code itself: its system prompt, its tools, every skill,
// and the user's, project's and local settings, so CLAUDE.md, plugins, MCP
// servers, hooks and permission rules apply as they do in the CLI.

import { getSessionInfo, getSessionMessages, query } from '@anthropic-ai/claude-agent-sdk'
import type { CanUseTool, McpServerConfig, Options, PermissionResult, PermissionUpdate, Query, SDKMessage, SDKRateLimitInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type {
  ConversationMeta,
  EffortLevel,
  EntryContent,
  ImageData,
  ModelOption,
  PendingRequest,
  PermissionMode,
  Question,
  RequestResponse,
  TranscriptEntry,
  TranscriptItem,
  UsageWindow,
} from '@shared/types'
import { isModelId, modelRow } from '@shared/models'
import { loginCommand } from './auth'
import { contextText } from './context'
import { agentEnvironment } from './environment'
import { InputQueue } from './input-queue'
import { entriesBetween, findSessionFile, SessionFile } from './session-file'
import { lastModel, shownAsMessage, TranscriptBuilder } from './transcript'
import type { ForkOrigin, StoredMessage } from './transcript'

export interface ConversationSettings {
  model: string | null
  effort: EffortLevel | null
  permissionMode: PermissionMode
  /** Claude Code's auto memory: the notes it reads and writes in the project's memory folder. */
  memory: boolean
}

/** What Kumi Code adds to Claude Code: its own tools, which tools run without asking, and instructions. */
export interface ToolAccess {
  /** Appended to Claude Code's system prompt. */
  instructions: string
  /** Kumi Code's MCP servers, made anew for every process. They stay the same while it runs. */
  mcpServers(): Record<string, McpServerConfig>
  /** Always, so canUseTool never sees them. */
  allowedTools: string[]
  /** Whether a call that would ask may run without asking. */
  allows(toolName: string, input: Record<string, unknown>): boolean
  /** The user allowed a call. */
  allowed(toolName: string, input: Record<string, unknown>): void
}

export interface ConversationEvents {
  onMeta(meta: ConversationMeta): void
  onItems(items: TranscriptItem[]): void
  onUsage(usage: UsageWindow): void
  onSettings(settings: ConversationSettings): void
  /** The user picked a model, effort or permission mode, which new conversations start with. */
  onPick(pick: Partial<ConversationSettings>): void
  /** The session's title or modification time may have changed. */
  onSessionChanged(): void
  /** A tool call of the agent finished, live (not when a stored session is read). */
  onToolDone(tool: { id: string; name: string; input: Record<string, unknown>; isError: boolean }): void
}

interface Pending {
  request: PendingRequest
  input: Record<string, unknown>
  suggestions: PermissionUpdate[] | undefined
  resolve: (result: PermissionResult) => void
}

/** How often streamed text is flushed to the UI. */
const FLUSH_MS = 40
/** How long a message the user sent waits for the turn it interrupted to end before joining it instead. */
const CUT_TIMEOUT_MS = 5000
const UNTITLED = 'New conversation'
/**
 * Claude Code's command that switches the model. A conversation with messages keeps its
 * model: a reply on another model loses the earlier replies' reasoning (the API drops
 * thinking blocks the new model cannot read, without saying so) and the prompt cache.
 */
const MODEL_COMMAND = 'model'

export class Conversation {
  private readonly transcript = new TranscriptBuilder()
  private readonly meta: ConversationMeta
  private readonly pending = new Map<string, Pending>()
  private q: Query | null = null
  private input: InputQueue<SDKUserMessage> | null = null
  private starting: Promise<void> | null = null
  private flushTimer: NodeJS.Timeout | null = null
  /** The session has a transcript on disk, so a new process resumes it. Known after load(). */
  private persisted = false
  private loaded: Promise<void> | null = null
  private stderr: string[] = []
  private lastActivity = Date.now()
  private interrupting = false
  /** A message the user sent interrupted the running turn and waits for it to end; settles false when the process was stopped instead. */
  private cut: { ended: Promise<boolean>; settle: (proceed: boolean) => void } | null = null
  /** Settles when the last Claude Code process this conversation started has exited. */
  private exited: Promise<void> = Promise.resolve()
  /** The failed request reported in this turn, so the turn's result does not repeat it. */
  private lastError: string | null = null
  /** Context the last main-thread request used, in tokens, and its model. */
  private contextTokens: number | null = null
  private contextModel: string | null = null
  /** The memory setting the running process started with: Claude Code reads it only when it starts. */
  private spawnedMemory: boolean | null = null
  /** Claude Code's file of the session, read for the entries the SDK leaves out; null until it has written one. */
  private file: SessionFile | null = null

  constructor(
    readonly id: string,
    readonly cwd: string,
    project: string | null,
    settings: ConversationSettings,
    /** The conversation this one is a fork of; null when it is not one. */
    private readonly fork: ForkOrigin | null,
    private readonly events: ConversationEvents,
    private readonly access: ToolAccess,
  ) {
    this.meta = {
      id,
      cwd,
      project,
      title: UNTITLED,
      status: 'cold',
      error: null,
      compacting: false,
      model: settings.model,
      effort: settings.effort,
      defaultEffort: null,
      permissionMode: settings.permissionMode,
      memory: settings.memory,
      models: [],
      commands: [],
      contextPercent: null,
      requests: [],
      tasks: [],
      draft: '',
      waiting: false,
      hasMessages: false,
      turnStartedAt: null,
    }
  }

  snapshotMeta(): ConversationMeta {
    return { ...this.meta, requests: [...this.meta.requests], hasMessages: this.transcript.hasMessages, turnStartedAt: this.transcript.turnStartedAt }
  }

  snapshotItems(): TranscriptItem[] {
    return this.transcript.items
  }

  get idleSince(): number | null {
    if (this.q === null || this.meta.status === 'running' || this.pending.size > 0) return null
    return this.lastActivity
  }

  /** Reads the stored transcript, if the session has one yet. Idempotent. */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      const info = await getSessionInfo(this.id, { dir: this.cwd })
      if (!info) return
      const messages = await getSessionMessages(this.id, { dir: this.cwd })
      this.persisted = true
      const entries = this.sessionFile()?.read() ?? []
      const { compacted, between } = entriesBetween(entries, new Set(messages.map((m) => m.uuid)), shownAsMessage)
      this.transcript.addCompacted(compacted)
      this.transcript.applyHistory(messages as StoredMessage[], this.fork, between)
      this.transcript.takeTasksChanged()
      this.meta.tasks = this.transcript.tasks
      this.flush()
      this.meta.title = info.customTitle ?? info.summary
      // Stored before models were pinned, or a session from elsewhere: it stays on the model that wrote it.
      // The messages have no reply when a compaction kept none, so the whole file is searched after them.
      if (!isModelId(this.meta.model)) this.meta.model = lastModel([...entries.map(({ entry }) => entry), ...messages]) ?? this.meta.model
      this.settingsChanged()
    })()
    return this.loaded
  }

  /** Starts the Claude Code process if it is not running. */
  start(): Promise<void> {
    if (this.q) return Promise.resolve()
    this.starting ??= this.launch(Promise.resolve())
    return this.starting
  }

  /** Starts a process once `after` settles. The memory setting may change while it starts. */
  private launch(after: Promise<void>): Promise<void> {
    return after
      .then(() => this.spawn())
      .finally(() => {
        this.starting = null
        this.restartIfStale()
      })
  }

  /** Restarts an idle process that started with another memory setting. A running turn is let finish first. */
  private restartIfStale(): void {
    if (!this.q || this.starting || this.meta.status !== 'idle' || this.spawnedMemory === this.meta.memory) return
    // stop() settles once the old process has exited: until then it may still write to the session the new one resumes.
    this.starting = this.launch(this.stop())
    this.starting.catch(() => {
      // The conversation shows the error itself.
    })
  }

  /** Sends what the user wrote in the composer. */
  async send(text: string, images: ImageData[]): Promise<void> {
    await this.load()
    if (new RegExp(`^/${MODEL_COMMAND}(\\s|$)`).test(text.trim())) throw new Error('Change the model in the model menu (a conversation with messages continues on another model as a fork)')
    if (this.meta.title === UNTITLED && text.trim()) this.meta.title = firstLine(text)
    this.meta.draft = ''
    await this.deliver(text, images, true)
  }

  /** Sends a message Kumi Code wrote, such as a relayed review finding. The draft stays. */
  async relay(text: string): Promise<void> {
    await this.load()
    // Not interrupting: the agent may be mid-way through the work the finding is about.
    await this.deliver(text, [], false)
  }

  toolInput(id: string): { name: string; input: Record<string, unknown> } | undefined {
    return this.transcript.toolInput(id)
  }

  /** The agent ended its turn asking something it waits for (a blocked wrap_up); the next message ends that. */
  setWaiting(waiting: boolean): void {
    this.meta.waiting = waiting
    this.emitMeta()
  }

  /**
   * With `interrupt`, a message sent while a turn runs interrupts it and starts the next turn,
   * so Claude reads it at once. Otherwise Claude Code holds it until the step in progress ends
   * (a command, a subagent, a reply being written), then hands it over within the turn.
   */
  private async deliver(text: string, images: ImageData[], interrupt: boolean): Promise<void> {
    // Compaction is let finish: the next request would only compact again first.
    if (interrupt && this.meta.status === 'running' && !this.meta.compacting && !(await this.cutTurn())) return
    this.meta.waiting = false
    // Entries written after the last turn ended go before the message.
    this.pullEntries()
    const uuid = randomUUID()
    const at = Date.now()
    // After a cut the status stays running, but with no turn: this message starts the next one.
    const running = this.meta.status === 'running' && this.transcript.turnStartedAt !== null
    this.transcript.addUser(uuid, text, images, running, at)
    if (!running) this.transcript.startTurn(at)
    this.pinModel()
    this.lastActivity = Date.now()
    this.flush()
    this.emitMeta()
    await this.start()
    if (!this.input) throw new Error('Claude Code is not running')
    const content: Exclude<SDKUserMessage['message']['content'], string> = images.map((image) => ({
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: image.mediaType as 'image/png', data: image.data },
    }))
    if (text) content.push({ type: 'text', text })
    this.input.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, uuid })
    this.setStatus('running')
  }

  async interrupt(): Promise<void> {
    if (!this.q || this.meta.status !== 'running') return
    this.interrupting = true
    await this.q.interrupt()
  }

  /**
   * Interrupts the running turn for a message the user sent; messages sent meanwhile wait for
   * the same turn. Resolves true when the message can go, false when the process was stopped.
   * If the turn has not ended in time, the message goes anyway and joins it.
   */
  private cutTurn(): Promise<boolean> {
    if (this.cut) return this.cut.ended
    let settle!: (proceed: boolean) => void
    const ended = new Promise<boolean>((resolve) => (settle = resolve))
    const timer = setTimeout(() => this.settleCut(true), CUT_TIMEOUT_MS)
    this.cut = {
      ended,
      settle: (proceed) => {
        clearTimeout(timer)
        settle(proceed)
      },
    }
    this.interrupt().catch(() => this.settleCut(true))
    return ended
  }

  private settleCut(proceed: boolean): void {
    const cut = this.cut
    this.cut = null
    cut?.settle(proceed)
  }

  respond(requestId: string, response: RequestResponse): void {
    const pending = this.pending.get(requestId)
    if (!pending) throw new Error(`No pending request ${requestId}`)
    if (pending.request.kind !== response.kind) throw new Error(`Request ${requestId} is a ${pending.request.kind} request, not ${response.kind}`)
    this.pending.delete(requestId)
    this.meta.requests = this.meta.requests.filter((r) => r.id !== requestId)
    this.lastActivity = Date.now()
    pending.resolve(permissionResult(pending, response))
    if (pending.request.kind === 'permission' && response.kind === 'permission' && response.allow) this.access.allowed(pending.request.toolName, pending.input)
    if (response.kind === 'plan' && response.approve) {
      this.setPermissionMode(response.mode).catch((err: unknown) => {
        this.transcript.addNotice('error', `Could not switch to ${response.mode}: ${err instanceof Error ? err.message : String(err)}`)
        this.flush()
      })
    }
    this.emitMeta()
  }

  async setModel(model: string): Promise<void> {
    if (this.transcript.hasMessages) throw new Error('A conversation with messages keeps its model: fork it to continue on another one')
    this.meta.model = model
    this.settingsChanged()
    if (this.q) await this.q.setModel(model)
    this.events.onPick({ model })
    // The effort and mode may not suit the new model, and its default effort differs.
    await this.dropUnavailable()
    await this.readDefaultEffort()
  }

  /**
   * Once the conversation has messages, "opus" or the default becomes the model it stands for
   * now: an update of Claude Code can move those to a newer model, which would then go on
   * without the earlier replies' reasoning.
   */
  private pinModel(): void {
    if (!this.transcript.hasMessages || isModelId(this.meta.model)) return
    const row = modelRow(this.meta.models, this.meta.model)
    if (!row) return
    this.meta.model = row.resolvedModel
    this.settingsChanged()
  }

  async setEffort(effort: EffortLevel): Promise<void> {
    this.meta.effort = effort
    this.settingsChanged()
    if (this.q) await this.q.applyFlagSettings({ effortLevel: effort })
    this.events.onPick({ effort })
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.meta.permissionMode = mode
    this.settingsChanged()
    if (this.q) await this.q.setPermissionMode(mode)
    this.events.onPick({ permissionMode: mode })
  }

  /** Not carried to new conversations, which start with memory on. */
  setMemory(on: boolean): void {
    this.meta.memory = on
    this.settingsChanged()
    this.restartIfStale()
  }

  setDraft(draft: string): void {
    this.meta.draft = draft
  }

  setTitle(title: string): void {
    this.meta.title = title
    this.emitMeta()
  }

  /**
   * Ends the Claude Code process. Pending requests are denied; the transcript
   * stays. Resolves once the process has exited: until then it may still write
   * to the transcript (the turn it was in, cost totals, the title).
   */
  stop(): Promise<void> {
    for (const pending of this.pending.values()) pending.resolve({ behavior: 'deny', message: 'The conversation was closed.', interrupt: true })
    this.pending.clear()
    this.meta.requests = []
    this.input?.end()
    this.q?.close()
    this.q = null
    this.input = null
    this.interrupting = false
    if (this.meta.status !== 'error') this.meta.status = 'cold'
    this.meta.compacting = false
    this.transcript.endStreams()
    this.transcript.endTurn()
    this.flush()
    this.emitMeta()
    this.settleCut(false)
    return this.exited
  }

  private async spawn(): Promise<void> {
    await this.load()
    this.setStatus('starting')
    this.meta.error = null
    this.stderr = []
    const input = new InputQueue<SDKUserMessage>()
    const options: Options = {
      cwd: this.cwd,
      tools: { type: 'preset', preset: 'claude_code' },
      systemPrompt: { type: 'preset', preset: 'claude_code', append: this.access.instructions },
      settingSources: ['user', 'project', 'local'],
      skills: 'all',
      permissionMode: this.meta.permissionMode,
      // Lets the user pick bypassPermissions from the mode menu mid-session.
      allowDangerouslySkipPermissions: true,
      canUseTool: this.canUseTool,
      mcpServers: this.access.mcpServers(),
      allowedTools: this.access.allowedTools,
      includePartialMessages: true,
      // Claude Code echoes each message sent with images as it keeps them, which the transcript shows.
      extraArgs: { 'replay-user-messages': null },
      thinking: { type: 'adaptive', display: 'summarized' },
      // The flag settings layer, above the user's and project's own settings files.
      settings: { autoMemoryEnabled: this.meta.memory },
      env: agentEnvironment(),
      // Kumi Code starts the process itself to know when it has exited.
      spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
        const child = spawn(command, args, { cwd, env, signal, stdio: ['pipe', 'pipe', 'pipe'] })
        child.stderr.on('data', (data: Buffer) => {
          this.stderr.push(String(data))
          if (this.stderr.length > 50) this.stderr.shift()
        })
        this.exited = exitOf(child)
        return child
      },
    }
    // Claude Code lists the model it starts on, offered or not, so a new session
    // starts on the default until the list shows its model is still offered.
    if (this.meta.model && this.persisted) options.model = this.meta.model
    if (this.meta.effort) options.effort = this.meta.effort
    if (this.persisted) options.resume = this.id
    else options.sessionId = this.id

    this.spawnedMemory = this.meta.memory
    const q = query({ prompt: input, options })
    this.q = q
    this.input = input
    void this.consume(q)
    try {
      const init = await q.initializationResult()
      this.meta.models = init.models.map(
        (m): ModelOption => ({
          value: m.value,
          resolvedModel: m.resolvedModel ?? m.value,
          displayName: m.displayName,
          description: m.description,
          efforts: m.supportedEffortLevels ?? [],
          supportsAutoMode: m.supportsAutoMode === true,
        }),
      )
      this.meta.commands = init.commands.filter((c) => c.name !== MODEL_COMMAND).map((c) => ({ name: c.name, description: c.description, argumentHint: c.argumentHint }))
      await this.dropUnavailable()
      this.pinModel()
      if (this.meta.model && !options.model) await q.setModel(this.meta.model)
      await this.readDefaultEffort()
      this.lastActivity = Date.now()
      if (this.meta.status === 'starting') this.setStatus('idle')
      else this.emitMeta()
    } catch (err) {
      this.fail(err)
      throw err
    }
  }

  private async consume(q: Query): Promise<void> {
    try {
      for await (const msg of q) this.handle(msg)
      if (this.q === q) this.fail(new Error('Claude Code exited'))
    } catch (err) {
      if (this.q === q) this.fail(err)
    }
  }

  private handle(msg: SDKMessage): void {
    this.lastActivity = Date.now()
    // Claude Code also starts turns by itself, e.g. when a background task finishes.
    if (this.meta.status === 'idle' && (msg.type === 'stream_event' || msg.type === 'assistant')) {
      this.transcript.startTurn(Date.now())
      this.setStatus('running')
    }
    // Claude Code writes what it adds to a request to the file before sending it, so it goes in before the reply.
    if ((msg.type === 'stream_event' && msg.event.type === 'message_start') || msg.type === 'user' || msg.type === 'result') this.pullEntries()
    switch (msg.type) {
      case 'stream_event':
        this.transcript.applyStreamEvent(msg.event, msg.parent_tool_use_id)
        this.scheduleFlush()
        return
      case 'assistant':
        if (msg.user_message_uuids) this.transcript.markDelivered(msg.user_message_uuids)
        else if (msg.user_message_uuid) this.transcript.markDelivered([msg.user_message_uuid])
        if (msg.parent_tool_use_id === null) this.transcript.touchTurn(Date.now(), msg.uuid)
        if (msg.error) {
          // Claude Code reports a failed request as an assistant message whose text is the error.
          const text = textOf(msg.message) || `Model request failed: ${msg.error}`
          this.lastError = text
          this.transcript.addNotice('error', msg.error === 'authentication_failed' ? `${text}\n${loginHint()}` : text)
          this.scheduleFlush()
          return
        }
        this.transcript.applyAssistant(msg.message, msg.parent_tool_use_id)
        if (msg.parent_tool_use_id === null) this.updateContext(msg.message)
        this.scheduleFlush()
        return
      case 'user': {
        if ('isReplay' in msg && msg.isReplay) {
          this.transcript.applyEcho(msg.uuid, msg.message)
          this.scheduleFlush()
          return
        }
        const finished = this.transcript.applyToolResults(msg.message, msg.tool_use_result)
        if (finished.length > 0 && msg.parent_tool_use_id === null && msg.uuid) this.transcript.touchTurn(Date.now(), msg.uuid)
        for (const tool of finished) {
          this.events.onToolDone({ id: tool.id, name: tool.name, input: tool.input, isError: tool.result?.isError === true })
        }
        if (this.transcript.takeTasksChanged()) {
          this.meta.tasks = this.transcript.tasks
          this.emitMeta()
        }
        this.scheduleFlush()
        return
      }
      case 'result': {
        this.persisted = true
        this.transcript.endStreams()
        // More queued messages mean more turns follow without further input.
        const more = (msg.queued_turn_count ?? 0) > 0
        if (!more) this.transcript.markAllDelivered()
        if (this.interrupting) {
          this.interrupting = false
          this.transcript.addNotice('info', 'Interrupted')
        } else if (msg.subtype !== 'success') {
          const detail = msg.errors.length > 0 ? msg.errors.join('; ') : msg.subtype
          this.transcript.addNotice('error', `Turn ended: ${detail}`)
        } else if (msg.is_error && msg.result !== this.lastError) {
          this.transcript.addNotice('error', msg.result)
        }
        this.lastError = null
        this.transcript.endTurn()
        if (more) this.transcript.startTurn(Date.now())
        this.updateContextWindow(msg.modelUsage)
        this.flush()
        // Running → idle → running would read as a turn that ended without the user, e.g. to the review loop.
        if (this.cut) this.settleCut(true)
        else this.setStatus(more ? 'running' : 'idle')
        this.restartIfStale()
        void this.refreshTitle()
        return
      }
      case 'rate_limit_event': {
        const usage = fiveHourWindow(msg.rate_limit_info)
        if (usage) this.events.onUsage(usage)
        return
      }
      case 'system':
        this.handleSystem(msg)
        return
      default:
        return
    }
  }

  private handleSystem(msg: Extract<SDKMessage, { type: 'system' }>): void {
    switch (msg.subtype) {
      case 'init':
        this.persisted = true
        if (msg.permissionMode !== this.meta.permissionMode && isUiMode(msg.permissionMode)) {
          this.meta.permissionMode = msg.permissionMode
          this.settingsChanged()
        }
        return
      case 'status':
        this.meta.compacting = msg.status === 'compacting'
        if (msg.permissionMode && isUiMode(msg.permissionMode) && msg.permissionMode !== this.meta.permissionMode) {
          this.meta.permissionMode = msg.permissionMode
          this.settingsChanged()
        }
        if (msg.compact_result === 'failed') this.transcript.addNotice('error', `Compaction failed: ${msg.compact_error ?? 'unknown error'}`)
        this.flush()
        this.emitMeta()
        return
      case 'compact_boundary':
        this.transcript.addCompact(msg.compact_metadata.trigger, msg.compact_metadata.pre_tokens)
        this.meta.contextPercent = null
        this.flush()
        this.emitMeta()
        return
      case 'local_command_output':
        this.transcript.addCommandOutput(msg.content)
        this.flush()
        return
      case 'api_retry':
        this.transcript.addNotice('info', `API request failed, retrying (attempt ${msg.attempt} of ${msg.max_retries})`)
        this.flush()
        return
      case 'task_notification':
        if (msg.status !== 'completed') this.transcript.addNotice(msg.status === 'failed' ? 'error' : 'info', `Background task ${msg.status}: ${msg.summary}`)
        this.flush()
        return
      default:
        return
    }
  }

  private readonly canUseTool: CanUseTool = (toolName, input, options) =>
    new Promise<PermissionResult>((resolve) => {
      if (this.access.allows(toolName, input)) {
        resolve({ behavior: 'allow', updatedInput: input })
        return
      }
      const id = options.toolUseID
      let request: PendingRequest
      if (toolName === 'AskUserQuestion') {
        request = { kind: 'question', id, questions: parseQuestions(input) }
      } else if (toolName === 'ExitPlanMode') {
        request = { kind: 'plan', id, plan: typeof input.plan === 'string' ? input.plan : null }
      } else {
        request = {
          kind: 'permission',
          id,
          toolName,
          input,
          title: options.title ?? null,
          description: options.description ?? null,
          reason: options.decisionReason ?? null,
          blockedPath: options.blockedPath ?? null,
          canAlwaysAllow: (options.suggestions?.length ?? 0) > 0 && options.suppressAlwaysAllowRule !== true,
        }
      }
      this.pending.set(id, { request, input, suggestions: options.suggestions, resolve })
      this.meta.requests = [...this.meta.requests, request]
      options.signal.addEventListener('abort', () => {
        if (!this.pending.delete(id)) return
        this.meta.requests = this.meta.requests.filter((r) => r.id !== id)
        resolve({ behavior: 'deny', message: 'Cancelled.' })
        this.emitMeta()
      })
      // The tool's card goes out before the request that refers to it.
      this.flush()
      this.emitMeta()
    })

  private sessionFile(): SessionFile | null {
    if (!this.file) {
      const path = findSessionFile(this.id, this.cwd)
      if (path) this.file = new SessionFile(path)
    }
    return this.file
  }

  /** Adds the entries Claude Code has written to the session's file since the last read. */
  private pullEntries(): void {
    this.transcript.applyFileEntries(this.sessionFile()?.read() ?? [])
  }

  readEntry(entry: TranscriptEntry): EntryContent {
    const raw = this.sessionFile()?.entry(entry.at, entry.length)
    if (!raw) throw new Error('Claude Code has no file of this conversation')
    return { text: entry.context === null ? null : contextText(raw, entry.tools), raw }
  }

  private updateContext(message: unknown): void {
    const { usage, model } = message as { usage?: Record<string, unknown>; model?: unknown }
    if (typeof model === 'string') this.contextModel = model
    if (!usage) return
    const n = (key: string): number => (typeof usage[key] === 'number' ? usage[key] : 0)
    this.contextTokens = n('input_tokens') + n('cache_creation_input_tokens') + n('cache_read_input_tokens') + n('output_tokens')
  }

  private updateContextWindow(modelUsage: Record<string, { contextWindow: number }>): void {
    if (this.contextTokens === null || this.contextModel === null) return
    // modelUsage also lists models Claude Code used on the side, e.g. for titles.
    const window = modelUsage[this.contextModel]?.contextWindow
    if (window) this.meta.contextPercent = Math.min(100, Math.round((this.contextTokens / window) * 100))
  }

  private async refreshTitle(): Promise<void> {
    const info = await getSessionInfo(this.id, { dir: this.cwd })
    if (info) {
      const title = info.customTitle ?? info.summary
      if (title && title !== this.meta.title) {
        this.meta.title = title
        this.emitMeta()
      }
    }
    this.events.onSessionChanged()
  }

  private fail(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err)
    const tail = this.stderr.join('').trim().split('\n').slice(-5).join('\n')
    this.meta.error = tail ? `${message}\n${tail}` : message
    this.q?.close()
    this.q = null
    this.input?.end()
    this.input = null
    this.interrupting = false
    for (const pending of this.pending.values()) pending.resolve({ behavior: 'deny', message: 'Claude Code stopped.', interrupt: true })
    this.pending.clear()
    this.meta.requests = []
    this.meta.compacting = false
    this.transcript.endStreams()
    this.transcript.addNotice('error', this.meta.error)
    this.transcript.endTurn()
    this.flush()
    this.setStatus('error')
    // The message starts a new process, as any message after a failure does.
    this.settleCut(true)
  }

  private setStatus(status: ConversationMeta['status']): void {
    this.meta.status = status
    this.emitMeta()
  }

  private settingsChanged(): void {
    this.events.onSettings({ model: this.meta.model, effort: this.meta.effort, permissionMode: this.meta.permissionMode, memory: this.meta.memory })
    this.emitMeta()
  }

  /**
   * Falls back to Claude Code's default for a model, effort or mode the model list does not
   * offer. A conversation with messages keeps its model: Claude Code runs a model it is
   * started on whether or not the list offers it.
   */
  private async dropUnavailable(): Promise<void> {
    const { models, model, effort, permissionMode } = this.meta
    if (models.length === 0) return
    const keepModel = model === null || this.transcript.hasMessages || modelRow(models, model) !== undefined
    const row = modelRow(models, keepModel ? model : null)
    const keepEffort = effort === null || row?.efforts.includes(effort) === true
    const keepMode = permissionMode !== 'auto' || row?.supportsAutoMode === true
    if (keepModel && keepEffort && keepMode) return
    if (!keepModel) this.meta.model = null
    if (!keepEffort) this.meta.effort = null
    if (!keepMode) this.meta.permissionMode = 'default'
    this.settingsChanged()
    if (!this.q) return
    // `undefined` and null return the session to Claude Code's default model and effort.
    if (!keepModel) await this.q.setModel(undefined)
    if (!keepEffort) await this.q.applyFlagSettings({ effortLevel: null })
    if (!keepMode) await this.q.setPermissionMode('default')
  }

  /** Asks Claude Code which effort it applies to the model while the conversation has none of its own. */
  private async readDefaultEffort(): Promise<void> {
    if (!this.q || this.meta.effort !== null) return
    // getSettings is in the SDK's runtime but not in its types.
    const q = this.q as Query & { getSettings?(): Promise<{ applied?: { effort?: EffortLevel | null } }> }
    try {
      const settings = await q.getSettings?.()
      if (this.meta.effort !== null) return
      this.meta.defaultEffort = settings?.applied?.effort ?? null
      this.emitMeta()
    } catch {
      // The effort menu shows no level.
    }
  }

  private scheduleFlush(): void {
    this.flushTimer ??= setTimeout(() => this.flush(), FLUSH_MS)
  }

  /** Sends the transcript items changed since the last flush. */
  private flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    const changed = this.transcript.takeChanges()
    if (changed.length > 0) this.events.onItems(changed)
  }

  private emitMeta(): void {
    this.events.onMeta(this.snapshotMeta())
  }
}

function permissionResult(pending: Pending, response: RequestResponse): PermissionResult {
  switch (response.kind) {
    case 'permission':
      if (!response.allow) {
        return response.message.trim()
          ? { behavior: 'deny', message: response.message.trim() }
          : { behavior: 'deny', message: 'The user denied this tool use.', interrupt: true }
      }
      return response.always && pending.suggestions
        ? { behavior: 'allow', updatedInput: pending.input, updatedPermissions: pending.suggestions }
        : { behavior: 'allow', updatedInput: pending.input }
    case 'question':
      if ('dismissed' in response) return { behavior: 'deny', message: 'The user dismissed the question without answering.' }
      return { behavior: 'allow', updatedInput: { ...pending.input, answers: response.answers } }
    case 'plan':
      if (!response.approve) {
        const feedback = response.feedback.trim()
        return { behavior: 'deny', message: feedback ? `The user rejected the plan: ${feedback}` : 'The user rejected the plan. Keep planning.' }
      }
      return { behavior: 'allow', updatedInput: pending.input }
  }
}

function parseQuestions(input: Record<string, unknown>): Question[] {
  const questions = Array.isArray(input.questions) ? input.questions : []
  return questions.map((raw): Question => {
    const q = raw as Record<string, unknown>
    const options = Array.isArray(q.options) ? q.options : []
    return {
      question: String(q.question ?? ''),
      header: String(q.header ?? ''),
      multiSelect: q.multiSelect === true,
      options: options.map((o) => {
        const opt = o as Record<string, unknown>
        return { label: String(opt.label ?? ''), description: String(opt.description ?? '') }
      }),
    }
  })
}

function isUiMode(mode: string): mode is PermissionMode {
  return mode === 'default' || mode === 'acceptEdits' || mode === 'plan' || mode === 'auto' || mode === 'bypassPermissions'
}

/**
 * The 5-hour window of a rate limit event. Claude Code reports every window in
 * `unifiedWindows` (utilization 0-1, reset in epoch seconds); the documented
 * top-level fields describe only the window the request counted against.
 */
function fiveHourWindow(info: SDKRateLimitInfo): UsageWindow | null {
  const unified = (info as { unifiedWindows?: Record<string, { utilization?: unknown; resetsAt?: unknown }> }).unifiedWindows
  const five = unified?.five_hour
  if (!five || typeof five.utilization !== 'number') return null
  return { utilization: Math.round(five.utilization * 100), resetsAt: typeof five.resetsAt === 'number' ? five.resetsAt * 1000 : null, updatedAt: Date.now() }
}

function exitOf(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => child.once('exit', () => resolve()))
}

function textOf(message: unknown): string {
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b: { type?: unknown; text?: unknown }) => b.type === 'text' && typeof b.text === 'string')
    .map((b: { text: string }) => b.text)
    .join('\n')
    .trim()
}

function loginHint(): string {
  return `Kumi Code uses Claude Code's login on this machine. Log in by running this in a terminal:\n${loginCommand()}`
}

function firstLine(text: string): string {
  const line = text.trim().split('\n')[0] ?? ''
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}
