// What the model got from the entries of Claude Code's session file. The file marks it:
// an attachment has the text sent in `rendered`, notes are user messages with `isMeta`,
// and the system prompt and tools of a request are recorded before it. Everything else is
// Claude Code's own bookkeeping. None of this is documented, so an entry this does not
// know counts as not sent.

import { basename } from 'node:path'
import type { TranscriptEntry } from '@shared/types'
import type { FileEntry, LocatedEntry } from './session-file'

/** Attachments whose type does not say what they are. Others go by their type. */
const LABELS: Record<string, string> = {
  agent_listing_delta: 'agent types',
  auto_mode: 'permission mode',
  critical_system_reminder: 'reminder',
  date: 'today’s date',
  deferred_tools_delta: 'available tools',
  mcp_instructions_delta: 'MCP instructions',
  queued_command: 'message sent while it worked',
  remote_session_change: 'commit attribution',
  silent_turn_reminder: 'reminder to report progress',
  skill_listing: 'skills',
  total_tokens_reminder: 'tokens used',
}

/** Attachments about one file, which their label names. */
const FILE_LABELS: Record<string, string> = {
  compact_file_reference: 'file',
  edited_text_file: 'changed file',
  file: 'file',
  nested_memory: 'instructions',
}

/** Stands between the parts of a prompt snapshot; not sent. */
const PROMPT_BOUNDARY = '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__'

interface Tool {
  name: string
  description?: string
  input_schema?: unknown
}

/**
 * Reads entries in the file's order into what the transcript shows of them. It remembers the
 * system prompt and tools: Claude Code records them again when it restarts or compacts, and
 * only a change is news.
 */
export class ContextReader {
  private prompt: { source: 'request' | 'snapshot'; parts: string[] } | null = null
  private tools: string[] | null = null

  read(run: LocatedEntry[]): TranscriptEntry[] {
    // A request's record has the whole prompt and the tools; the snapshot next to it, most of the prompt.
    const recorded = run.some(({ entry }) => entry.type === 'api-request-shape')
    return run.map(({ entry, at, length }) => {
      const base = { at, length, type: typeOf(entry) }
      if (entry.type === 'api-request-shape') return { ...base, ...this.request(entry) }
      if (base.type === 'attachment: prompt_snapshot') return { ...base, context: recorded ? null : this.promptChange('snapshot', promptParts(entry)) }
      return { ...base, context: labelOf(entry) }
    })
  }

  private request(entry: FileEntry): Pick<TranscriptEntry, 'context' | 'tools'> {
    const names = toolsOf(entry).map((t) => t.name)
    const prompt = this.promptChange('request', promptParts(entry))
    const before = this.tools
    this.tools = names
    if (before === null) return { context: [prompt, `${names.length} ${names.length === 1 ? 'tool' : 'tools'}`].filter(Boolean).join(' and ') }
    const added = names.filter((n) => !before.includes(n))
    const removed = before.filter((n) => !names.includes(n))
    const changes = [prompt, added.length > 0 && `added ${named(added)}`, removed.length > 0 && `removed ${named(removed)}`].filter(Boolean).join(', ')
    if (!changes) return { context: null }
    return prompt === null && added.length > 0 ? { context: changes, tools: added } : { context: changes }
  }

  private promptChange(source: 'request' | 'snapshot', parts: string[]): string | null {
    const last = this.prompt
    if (parts.length === 0) return null
    this.prompt = { source, parts }
    if (last === null) return 'system prompt'
    const same = last.source === source ? last.parts.join('\n') === parts.join('\n') : source === 'request' ? covers(parts, last.parts) : covers(last.parts, parts)
    return same ? null : 'changed system prompt'
  }
}

/** An entry's type, with the type or subtype it has inside, as the file names them. */
export function typeOf(entry: FileEntry): string {
  const inner = attachmentOf(entry)?.type ?? entry.subtype
  return typeof inner === 'string' ? `${String(entry.type)}: ${inner}` : String(entry.type)
}

/** The text the model got from an entry; null when it got none. `tools`: of the tools, only these. */
export function contextText(entry: FileEntry, tools?: string[]): string | null {
  if (entry.type === 'api-request-shape') {
    const listed = toolsOf(entry).filter((t) => !tools || tools.includes(t.name))
    return [...(tools ? [] : promptParts(entry)), ...listed.map(toolText)].join('\n\n')
  }
  if (typeOf(entry) === 'attachment: prompt_snapshot') return promptParts(entry).join('\n\n')
  if (labelOf(entry) === null) return null
  if (Array.isArray(entry.rendered)) {
    const text = entry.rendered.map((r: { content?: unknown }) => textOf(r.content)).join('\n\n')
    // Claude Code takes the tags off what it sends as a system message.
    return entry.renderedRole === 'system' ? text.replace(/^\s*<system-reminder>\n?|\n?<\/system-reminder>\s*$/g, '') : text
  }
  return textOf(entry.type === 'system' ? entry.content : entry.message?.content)
}

/** What the model got from an entry, in a few words; null when it got nothing. */
function labelOf(entry: FileEntry): string | null {
  if (entry.type === 'attachment') {
    if (!Array.isArray(entry.rendered) || entry.rendered.length === 0) return null
    const attachment = attachmentOf(entry) ?? {}
    const type = String(attachment.type)
    const path = attachment.filename ?? attachment.path
    if (type in FILE_LABELS && typeof path === 'string') return `${FILE_LABELS[type]} ${basename(path)}`
    return LABELS[type] ?? type.replaceAll('_', ' ')
  }
  if (entry.type === 'system') return entry.subtype === 'local_command' ? 'command output' : null
  // queueTranscriptOnly: an attachment carries the message to the model.
  if (entry.type !== 'user' || entry.queueTranscriptOnly === true) return null
  if (entry.isCompactSummary === true) return 'summary of the conversation so far'
  const text = textOf(entry.message?.content).trimStart()
  if (text.startsWith('<system-reminder>')) return 'reminder'
  if (text.startsWith('<local-command-caveat>')) return 'note on a command'
  if (entry.isMeta !== true) return null
  if (text.startsWith('[Image:')) return 'image details'
  if (text.startsWith('Base directory for this skill:')) return 'skill'
  return 'note'
}

function attachmentOf(entry: FileEntry): Record<string, unknown> | null {
  return typeof entry.attachment === 'object' && entry.attachment !== null ? (entry.attachment as Record<string, unknown>) : null
}

/** The system prompt a request's record or a prompt snapshot has. */
function promptParts(entry: FileEntry): string[] {
  const parts: unknown = entry.type === 'api-request-shape' ? (entry.shape as { system?: unknown } | undefined)?.system : attachmentOf(entry)?.systemPrompt
  if (typeof parts === 'string') return [parts]
  if (!Array.isArray(parts)) return []
  return parts.map((p: unknown) => (typeof p === 'string' ? p : textOf([p])).trim()).filter((p) => p !== '' && p !== PROMPT_BOUNDARY)
}

function toolsOf(entry: FileEntry): Tool[] {
  const tools = (entry.shape as { tools?: unknown } | undefined)?.tools
  return Array.isArray(tools) ? tools.filter((t: Partial<Tool> | null) => typeof t?.name === 'string') : []
}

function toolText({ name, description, input_schema, ...rest }: Tool): string {
  // A tool that runs on Anthropic's side has neither a description nor a schema, only settings.
  return [`## ${name}`, description, JSON.stringify(input_schema ?? rest, null, 2)].filter(Boolean).join('\n\n')
}

/** Whether a prompt has every part of another; its own parts may be split elsewhere. */
function covers(parts: string[], others: string[]): boolean {
  const text = parts.join('\n')
  return others.every((other) => text.includes(other))
}

function named(tools: string[]): string {
  return tools.length > 3 ? `${tools.length} tools` : tools.join(', ')
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((b: { type?: string; text?: string } | null) => b?.text ?? `[${b?.type ?? 'unknown'}]`).join('\n\n')
}
