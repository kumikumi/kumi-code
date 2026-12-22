import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { entriesBetween, SessionFile } from './session-file'
import type { FileEntry, LocatedEntry } from './session-file'

describe('SessionFile', () => {
  it('reads the entries appended since the last read, holding back a line still being written', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'kumi-session-file-')), 's.jsonl')
    const file = new SessionFile(path)
    const read = (): unknown[] => file.read().map(({ entry }) => entry)
    expect(read()).toEqual([])
    writeFileSync(path, '{"type":"user","uuid":"u1"}\n{"type":"attach')
    expect(read()).toEqual([{ type: 'user', uuid: 'u1' }])
    // The read ended inside "ä", a two-byte character.
    const rest = Buffer.from('ment","note":"ä"}\nnot json\n{"type":"mode"}\n')
    const split = rest.indexOf(Buffer.from('ä')) + 1
    appendFileSync(path, rest.subarray(0, split))
    expect(read()).toEqual([])
    appendFileSync(path, rest.subarray(split))
    expect(read()).toEqual([{ type: 'attachment', note: 'ä' }, { type: 'mode' }])
    expect(read()).toEqual([])
  })

  it('finds an entry again by its place in the file', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'kumi-session-file-')), 's.jsonl')
    const file = new SessionFile(path)
    writeFileSync(path, '{"type":"user","note":"ä"}\n')
    const before = file.read()
    appendFileSync(path, '\n{"type":"mode"}\n{"type":"date"}\n')
    const all = [...before, ...file.read()]
    expect(all.map(({ at, length }) => file.entry(at, length))).toEqual([{ type: 'user', note: 'ä' }, { type: 'mode' }, { type: 'date' }])
    expect(() => file.entry(3, 10)).toThrow('no longer')
  })
})

describe('entriesBetween', () => {
  const located = (entries: FileEntry[]): LocatedEntry[] => entries.map((entry, at) => ({ entry, at, length: 1 }))
  const types = (entries: LocatedEntry[]): unknown[] => entries.map(({ entry }) => entry.type)

  it('keys the entries not shown as messages by the message each follows in the file, itself included', () => {
    const entries = located([
      { type: 'queue-operation' },
      { type: 'user', uuid: 'u1' },
      { type: 'attachment', uuid: 'a1' },
      { type: 'user', uuid: 'r1', hidden: true },
      { type: 'api-request' },
      { type: 'assistant', uuid: 'm1' },
    ])
    // r1 is a message getSessionMessages returns that the transcript does not show.
    const { compacted, between } = entriesBetween(entries, new Set(['u1', 'r1', 'm1']), (e) => e.hidden !== true)
    expect(compacted).toEqual([])
    expect([...between].map(([k, v]) => [k, types(v)])).toEqual([
      ['', ['queue-operation']],
      ['u1', ['attachment']],
      ['r1', ['user', 'api-request']],
    ])
  })

  it('sets apart everything from before the messages a compaction kept', () => {
    const entries = located([
      { type: 'user', uuid: 'u1' },
      { type: 'assistant', uuid: 'm1' },
      { type: 'user', uuid: 'u2' },
      { type: 'system', subtype: 'compact_boundary' },
      { type: 'user', uuid: 's', isCompactSummary: true },
      { type: 'attachment', uuid: 'a1' },
    ])
    const { compacted, between } = entriesBetween(entries, new Set(['s', 'u2']), (e) => e.isCompactSummary !== true)
    expect(types(compacted)).toEqual(['user', 'assistant'])
    expect([...between].map(([k, v]) => [k, types(v)])).toEqual([
      ['u2', ['system']],
      ['s', ['user', 'attachment']],
    ])
  })
})
