// What the model gets besides the messages: the system prompt and tools above the
// transcript, and what Claude Code adds between messages in collapsed rows. The other
// entries of Claude Code's session file show only with the View menu's switch on. The same
// live and when the conversation is opened again, also after a compaction.
import { readFileSync } from 'node:fs'
import { check, deleteConversations, launch, newUserData, shots, startConversation, transcriptFile, waitForReply, waitUntil } from './launch.mjs'

const userData = newUserData()
let { app, page } = await launch(userData)
const pane = () => page.locator('.tab-pane:not([hidden])')
const snap = (id) => page.evaluate((id) => window.kumi.getConversation(id), id)
const entriesOf = (items) => items.flatMap((i) => (i.kind === 'entries' ? i.entries : i.kind === 'prompt' ? [i.entry] : [])).sort((a, b) => a.at - b.at)
const lines = (id) => readFileSync(transcriptFile(id), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
/** Where the entries that are not messages start in the file, in bytes. */
function otherEntries(id) {
  const starts = []
  let at = 0
  for (const line of readFileSync(transcriptFile(id), 'utf8').split('\n')) {
    const e = line && JSON.parse(line)
    if (e && e.type !== 'assistant' && !(e.type === 'user' && !e.isMeta)) starts.push(at)
    at += Buffer.byteLength(line) + 1
  }
  return starts
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const rows = () => pane().locator('.context-entries')
const switchUnsent = () => app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('show-unsent').click())

const id = await startConversation(page)
await pane().locator('.composer textarea').fill('Reply with just the word OK.')
await page.keyboard.press('Enter')
const live = (await waitForReply(page, 1)).items
const kinds = live.map((i) => i.kind)
check(kinds.indexOf('entries') > kinds.indexOf('user') && kinds.indexOf('entries') < kinds.indexOf('text'), `what is added to the context goes between the message and the reply (${kinds.join()})`)

// Every text Claude Code marks as sent, and nothing else, counts as sent.
const file = lines(id)
const sentAttachments = file.filter((e) => e.type === 'attachment' && e.rendered?.length > 0).length
const attachments = entriesOf(live).filter((e) => e.type.startsWith('attachment: ') && e.type !== 'attachment: prompt_snapshot')
check(sentAttachments > 0 && attachments.filter((e) => e.context !== null).length === sentAttachments, `the attachments sent count as sent (${sentAttachments} of ${attachments.length})`)
check(entriesOf(live).filter((e) => /^(api-request|api-request-blob|last-prompt|ai-title|mode)$/.test(e.type)).every((e) => e.context === null), 'records of requests and bookkeeping do not')

const promptRow = pane().locator('.context-prompt')
check(/^▸\s*System prompt and \d+ tools$/.test((await promptRow.innerText()).trim()), `the system prompt and tools have a row (${JSON.stringify(await promptRow.innerText())})`)
check((await promptRow.boundingBox()).y < (await pane().locator('.item.user').first().boundingBox()).y, 'above the first message')
await promptRow.locator('.context-entry-head').click()
const shape = file.find((e) => e.type === 'api-request-shape').shape
await promptRow.locator('.context-entry-text').waitFor()
await promptRow.getByRole('button', { name: 'Show all of it' }).click()
const promptText = await promptRow.locator('.context-entry-text').textContent()
const missing = [...shape.system.map((b) => b.text.trim()), ...shape.tools.map((t) => `## ${t.name}\n`)].filter((part) => !promptText.includes(part))
check(missing.length === 0, `opened, it has the whole system prompt and every tool (missing: ${JSON.stringify(missing.map((part) => part.slice(0, 60)))})`)
await promptRow.locator('.context-entry-head').click()

const rowTexts = await rows().allInnerTexts()
check(rowTexts.length > 0 && rowTexts.every((text) => text.includes('Added to context')), `rows say what was added to the context, and none is only bookkeeping (${JSON.stringify(rowTexts)})`)
check((await pane().locator('.context-list').count()) === 0, 'it starts collapsed')
await rows().first().locator('.thinking-toggle').click()
check((await pane().locator('.context-entry.unsent').count()) === 0, 'opened, it lists nothing that was not sent')
await rows().first().getByRole('button', { name: 'today’s date' }).click()
const date = file.find((e) => e.attachment?.type === 'date').rendered[0].content.replace(/<\/?system-reminder>/g, '').trim()
const dateText = rows().first().locator('.context-entry-text')
await dateText.waitFor()
check((await dateText.textContent()) === date, `an entry opens to the text the model got (${JSON.stringify(date)})`)
await page.screenshot({ path: `${shots}/context.png` })

// The switch for debugging.
await switchUnsent()
await waitUntil(page, 'the switch shows entries that were not sent', async () => (await pane().locator('.context-entry.unsent').count()) > 0)
check(/· \d+ not sent/.test(await rows().first().innerText()), 'the row counts them')
await rows().first().locator('.context-entry.unsent', { hasText: 'api-request-blob' }).first().locator('.context-entry-head').click()
await rows().first().getByText('type: "api-request-blob"').waitFor()
check(true, 'one opens to the entry as the file has it')
await rows().first().getByRole('button', { name: 'Show the file’s entry (attachment: date)' }).click()
check((await dateText.first().textContent()).includes('type: "attachment"'), 'an entry that was sent can show the file’s, too')
await page.screenshot({ path: `${shots}/context-unsent.png` })

// Opened again: the same, and the switch stays on.
await app.close()
;({ app, page } = await launch(userData))
const restored = entriesOf((await waitForReply(page, 1)).items)
const seen = entriesOf(live)
check(same(restored.slice(0, seen.length), seen), `opened again, the transcript has the same entries (${restored.length}, ${seen.length} live)`)
// The process that started when the conversation opened may have written more since.
const places = restored.map((e) => e.at)
const others = otherEntries(id)
check(same(places, others.slice(0, places.length)), `and every entry of the file until then is one or a message (${places.length}, now ${others.length} in the file)`)
await pane().getByText('not sent').first().waitFor()
check(true, 'the switch stays on across a restart')
await switchUnsent()
await waitUntil(page, 'the switch hides them again', async () => !(await pane().locator('.transcript').innerText()).includes('ot sent'))

// Compaction: the summary goes into the context, and what came before leaves it.
await pane().locator('.composer textarea').fill('Reply with just the word YES.')
await page.keyboard.press('Enter')
await waitForReply(page, 2)
await pane().locator('.composer textarea').fill('/compact')
await page.keyboard.press('Enter')
const summaryRow = () => pane().locator('.context-entries', { hasText: 'summary of the conversation so far' })
await waitUntil(page, 'the compaction adds its summary to the context', async () => (await summaryRow().count()) === 1, 120000)
const order = (await snap(id)).items
const divider = order.findIndex((i) => i.kind === 'compact')
check(divider !== -1 && order.findIndex((i) => i.kind === 'entries' && i.entries.some((e) => e.context?.startsWith('summary'))) > divider, 'after the compaction’s divider')
await page.screenshot({ path: `${shots}/context-compacted.png` })
for (const t0 = Date.now(); (await snap(id)).meta.status !== 'idle' && Date.now() - t0 < 30000; ) await page.waitForTimeout(300)
await app.close()
;({ app, page } = await launch(userData))
await pane().locator('.divider', { hasText: 'Conversation compacted' }).waitFor()
await summaryRow().locator('.thinking-toggle').click()
await summaryRow().locator('.context-entry-head', { hasText: 'summary of the conversation so far' }).click()
await summaryRow().getByText('This session is being continued from a previous conversation').waitFor()
check(true, 'opened again, the summary shows the text the model got')
check(!(await pane().locator('.transcript').innerText()).includes('From before the last compaction'), 'what came before it does not show')
await switchUnsent()
await pane().getByText('From before the last compaction').waitFor()
check((await snap(id)).items.filter((i) => i.kind === 'entries' && i.compacted).length === 1, 'but does, in a row of its own, with the switch on')
console.log(`screenshots: ${shots}`)

await page.evaluate(() => window.kumi.newTab())
await deleteConversations(page)
await app.close()
