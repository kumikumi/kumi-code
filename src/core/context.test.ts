import { describe, expect, it } from 'vitest'
import { contextText, ContextReader } from './context'
import type { FileEntry, LocatedEntry } from './session-file'

const located = (entries: FileEntry[]): LocatedEntry[] => entries.map((entry, at) => ({ entry, at, length: 1 }))
const contexts = (reader: ContextReader, ...entries: FileEntry[]): (string | null)[] => reader.read(located(entries)).map((e) => e.context)
const attachment = (type: string, text: string | null, role = 'system', more = {}): FileEntry => ({
  type: 'attachment',
  attachment: { type, ...more },
  ...(text === null ? {} : { rendered: [{ content: `<system-reminder>\n${text}\n</system-reminder>` }], renderedRole: role }),
})
const request = (system: string[], tools: string[]): FileEntry => ({
  type: 'api-request-shape',
  shape: { system: system.map((text) => ({ type: 'text', text })), tools: tools.map((name) => ({ name, description: `Does ${name}.`, input_schema: { type: 'object' } })) },
})
const snapshot = (...systemPrompt: string[]): FileEntry => ({ type: 'attachment', attachment: { type: 'prompt_snapshot', systemPrompt } })

describe('ContextReader', () => {
  it('names what the model got, and nothing for bookkeeping', () => {
    expect(
      contexts(
        new ContextReader(),
        attachment('date', 'Today'),
        attachment('some_new_reminder', 'x'),
        attachment('edited_text_file', 'x', 'system', { filename: '/a/b/ops.c' }),
        attachment('credential_org', null),
        { type: 'user', isMeta: true, message: { content: [{ type: 'text', text: '[Image: original 10x10]' }] } },
        { type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { content: 'This session is being continued from a previous conversation' } },
        { type: 'user', queueTranscriptOnly: true, isMeta: true, message: { content: 'x' } },
        { type: 'system', subtype: 'local_command', content: 'Done' },
        { type: 'system', subtype: 'stop_hook_summary' },
        { type: 'api-request', params: {} },
        { type: 'some-new-entry' },
      ),
    ).toEqual(['today’s date', 'some new reminder', 'changed file ops.c', null, 'image details', 'summary of the conversation so far', null, 'command output', null, null, null])
  })

  it('shows a system prompt and tools once, then what changed', () => {
    const reader = new ContextReader()
    // The snapshot next to a request's record says less than it.
    expect(contexts(reader, snapshot('Be good.', '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__'), request(['You are Claude.', 'Be good.'], ['Bash', 'Read']))).toEqual([null, 'system prompt and 2 tools'])
    expect(contexts(reader, snapshot('Be good.'))).toEqual([null])
    expect(contexts(reader, request(['You are Claude.', 'Be good.'], ['Bash', 'Read']))).toEqual([null])
    const added = request(['You are Claude.', 'Be good.'], ['Bash', 'Read', 'Monitor'])
    expect(reader.read(located([added]))).toEqual([{ at: 0, length: 1, type: 'api-request-shape', context: 'added Monitor', tools: ['Monitor'] }])
    expect(contexts(reader, request(['You are Claude.', 'Be bad.'], ['Bash']))).toEqual(['changed system prompt, removed Read, Monitor'])
  })

  it('takes the system prompt from the snapshot in a session without records of its requests', () => {
    const reader = new ContextReader()
    expect(contexts(reader, snapshot('Be good.'))).toEqual(['system prompt'])
    expect(contexts(reader, snapshot('Be good.'))).toEqual([null])
    expect(contexts(reader, snapshot('Be better.'))).toEqual(['changed system prompt'])
    expect(contexts(reader, request(['You are Claude.\nBe better.'], ['Bash']))).toEqual(['1 tool'])
  })
})

describe('contextText', () => {
  it('is the text as it was sent: without its tags in a system message, with them in a user message', () => {
    expect(contextText(attachment('date', 'Today'))).toBe('Today')
    expect(contextText(attachment('instructions', 'Do it', 'user'))).toBe('<system-reminder>\nDo it\n</system-reminder>')
    expect(contextText({ type: 'user', isMeta: true, message: { content: [{ type: 'text', text: 'See' }, { type: 'image' }] } })).toBe('See\n\n[image]')
    expect(contextText({ type: 'api-request' })).toBeNull()
  })

  it('is the prompt and every tool of a request, or only the tools that are news', () => {
    const entry = request(['Be good.'], ['Bash', 'Read'])
    expect(contextText(entry)).toBe('Be good.\n\n## Bash\n\nDoes Bash.\n\n{\n  "type": "object"\n}\n\n## Read\n\nDoes Read.\n\n{\n  "type": "object"\n}')
    expect(contextText(entry, ['Read'])).toBe('## Read\n\nDoes Read.\n\n{\n  "type": "object"\n}')
    expect(contextText({ type: 'api-request-shape', shape: { tools: [{ type: 'advisor_1', name: 'advisor' }] } })).toBe('## advisor\n\n{\n  "type": "advisor_1"\n}')
  })
})
