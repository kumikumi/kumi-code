// Claude Code's transcript file of a session, read for what the Agent SDK leaves out.
// getSessionMessages and the live message stream carry the conversation's messages;
// the file has more: what Claude Code adds to them for the model (context.ts) and its
// own bookkeeping. An entry can hold megabytes, e.g. an image, so the transcript keeps
// where each is in the file, and its content is read when the user opens it.

import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** An entry of the file: one JSON object per line. Only the fields Kumi Code reads by name are typed. */
export interface FileEntry {
  type?: unknown
  uuid?: unknown
  isMeta?: unknown
  message?: { content?: unknown }
  [field: string]: unknown
}

/** An entry and where its line is in the file, in bytes. Claude Code only appends to the file, so it stays there. */
export interface LocatedEntry {
  entry: FileEntry
  at: number
  length: number
}

/** Where Claude Code keeps a session's file; null until it has written one. */
export function findSessionFile(id: string, cwd: string): string | null {
  const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects')
  const name = `${id}.jsonl`
  // A project's folder is named after its path, shortened when the path is long, so the folders are searched too.
  const guess = join(projects, cwd.replace(/[^a-zA-Z0-9]/g, '-'), name)
  if (existsSync(guess)) return guess
  try {
    for (const dir of readdirSync(projects)) {
      const path = join(projects, dir, name)
      if (existsSync(path)) return path
    }
  } catch {
    // No projects folder yet.
  }
  return null
}

/** Reads a session's file as Claude Code appends to it. */
export class SessionFile {
  /** Where the first line not read yet starts. */
  private offset = 0

  constructor(readonly path: string) {}

  /** The entries written since the last read. Synchronous, so they go into the transcript before what comes next. */
  read(): LocatedEntry[] {
    let fd: number
    try {
      fd = openSync(this.path, 'r')
    } catch {
      return []
    }
    let data: Buffer
    try {
      data = readBytes(fd, this.offset, fstatSync(fd).size - this.offset)
    } finally {
      closeSync(fd)
    }
    const entries: LocatedEntry[] = []
    // Line by line: the whole of a long session's file can be more than a string holds.
    let start = 0
    for (let end = data.indexOf(0x0a); end !== -1; end = data.indexOf(0x0a, start)) {
      const entry = parseEntry(data.subarray(start, end))
      if (entry) entries.push({ entry, at: this.offset + start, length: end - start })
      start = end + 1
    }
    // A line Claude Code is still writing is read next time.
    this.offset += start
    return entries
  }

  /** An entry read before, by its place in the file. */
  entry(at: number, length: number): FileEntry {
    const fd = openSync(this.path, 'r')
    try {
      const entry = parseEntry(readBytes(fd, at, length))
      if (!entry) throw new Error('The entry is no longer in Claude Code’s file')
      return entry
    } finally {
      closeSync(fd)
    }
  }
}

function readBytes(fd: number, at: number, length: number): Buffer {
  const data = Buffer.alloc(Math.max(length, 0))
  return data.subarray(0, readSync(fd, data, 0, data.length, at))
}

/** null for a line that is no entry Kumi Code can read. */
function parseEntry(line: Buffer): FileEntry | null {
  try {
    const entry: unknown = JSON.parse(line.toString('utf8'))
    return typeof entry === 'object' && entry !== null && !Array.isArray(entry) ? (entry as FileEntry) : null
  } catch {
    return null
  }
}

/**
 * The entries the transcript does not show as messages, by the uuid of the message each
 * follows in the file ('' before the first). `messages`: the uuids of the messages
 * getSessionMessages returned; `shown`: whether the transcript shows such a message.
 * Those are the messages since the last compaction and the few it kept. `compacted`: every
 * entry from before them, which the model no longer has.
 */
export function entriesBetween(
  entries: LocatedEntry[],
  messages: ReadonlySet<string>,
  shown: (entry: FileEntry) => boolean,
): { compacted: LocatedEntry[]; between: Map<string, LocatedEntry[]> } {
  const isMessage = ({ entry }: LocatedEntry): boolean => typeof entry.uuid === 'string' && messages.has(entry.uuid)
  const first = entries.some(({ entry }) => entry.subtype === 'compact_boundary') ? Math.max(entries.findIndex(isMessage), 0) : 0
  const between = new Map<string, LocatedEntry[]>()
  let after = ''
  for (const located of entries.slice(first)) {
    const message = isMessage(located)
    if (message) after = located.entry.uuid as string
    if (message && shown(located.entry)) continue
    const list = between.get(after)
    if (list) list.push(located)
    else between.set(after, [located])
  }
  return { compacted: entries.slice(0, first), between }
}
