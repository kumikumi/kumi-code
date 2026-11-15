// A message sent while a command runs interrupts it: Claude answers the message at once, as the
// next turn, and the conversation stays running in between.
import { check, deleteConversations, launch, newUserData, shots, startConversation, waitForReply, waitUntil } from './launch.mjs'

const { app, page } = await launch(newUserData())
const id = await startConversation(page)
await page.evaluate((id) => window.kumi.setPermissionMode(id, 'bypassPermissions'), id)
const snapshot = () => page.evaluate((id) => window.kumi.getConversation(id), id)

const SECONDS = 60
await page.locator('.composer textarea').fill(`Run this exact command with the Bash tool, in the foreground: python3 -c "import time; time.sleep(${SECONDS}); print('slept')". Then say what it printed.`)
await page.keyboard.press('Enter')
const running = (item) => item.kind === 'tool' && item.name === 'Bash' && !item.result && !item.partialInput
await waitUntil(page, 'the command runs', async () => (await snapshot()).items.some(running))
// Claude Code starts the command once the tool call's message is complete.
await page.waitForTimeout(2000)

check((await page.locator('.composer textarea').getAttribute('placeholder')).includes('interrupts'), 'the composer says sending interrupts')
await page.locator('.composer textarea').fill('Never mind the command. Reply with just the word PINEAPPLE.')
const sentAt = Date.now()
await page.keyboard.press('Enter')
const statuses = []
let snap
for (;;) {
  snap = await snapshot()
  if (statuses.at(-1) !== snap.meta.status) statuses.push(snap.meta.status)
  if (snap.items.some((i) => i.kind === 'text' && i.text.includes('PINEAPPLE')) && snap.meta.status !== 'running') break
  if (Date.now() - sentAt > SECONDS * 1000) break
  await page.waitForTimeout(100)
}
const seconds = (Date.now() - sentAt) / 1000
check(snap.items.some((i) => i.kind === 'text' && i.text.includes('PINEAPPLE')), `Claude answers the message (${seconds.toFixed(1)} s after sending)`)
check(seconds < SECONDS / 2, 'without waiting for the command')
check(statuses.join() === 'running,idle', `the status stays running until the answer (${statuses.join(' → ')})`)
const bash = snap.items.find((i) => i.kind === 'tool' && i.name === 'Bash')
check(bash?.result?.isError === true, 'the command was stopped')
const kinds = snap.items.map((i) => (i.kind === 'notice' ? `notice:${i.text}` : i.kind))
const notice = kinds.indexOf('notice:Interrupted')
const second = snap.items.findLastIndex((i) => i.kind === 'user')
check(notice !== -1 && notice < second, `Interrupted shows before the message (${kinds.join(', ')})`)
check(snap.items[second].queued === false, 'the message is not left queued')
await waitForReply(page, 1)
await page.screenshot({ path: `${shots}/interrupt.png` })
console.log(`screenshots: ${shots}`)
await page.evaluate(() => window.kumi.newTab())
await deleteConversations(page)
await app.close()
