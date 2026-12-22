// A conversation with messages stays on the model it runs on. "haiku" and the like stand for
// the newest model of their kind, which an update of Claude Code changes; the test gets there
// from the other end, with a conversation on an older Haiku whose stored model says "haiku".
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, deleteConversations, launch, MODEL, newUserData, replyModels, startConversation, waitForReply, waitUntil } from './launch.mjs'

const OLD = 'claude-haiku-4-5-20251001'
const userData = newUserData()
const file = join(userData, 'state.json')
const stored = () => JSON.parse(readFileSync(file, 'utf8'))
let { app, page } = await launch(userData)
const pane = () => page.locator('.tab-pane:not([hidden])')
const meta = async (id) => (await page.evaluate((id) => window.kumi.getConversation(id), id)).meta
const activeConversation = async () => {
  const state = await page.evaluate(() => window.kumi.getWindowState())
  return state.tabs.find((t) => t.id === state.activeTabId)?.conversationId
}
async function ask(text, replies) {
  await pane().locator('.composer textarea').fill(text)
  await page.keyboard.press('Enter')
  await waitForReply(page, replies)
}

const old = await startConversation(page)
await page.evaluate(([id, model]) => window.kumi.setModel(id, model), [old, OLD])
await ask('Reply with just the word A.', 1)
check(replyModels(old).join() === OLD, `a conversation runs on the older model (${replyModels(old)})`)

await page.evaluate(() => window.kumi.newTab())
await pane().getByText('No project', { exact: true }).click()
await waitUntil(page, 'the new conversation lists its models', async () => (await meta(await activeConversation())).models.length > 0, 60000)
const recent = await activeConversation()
await page.evaluate(([id, model]) => window.kumi.setModel(id, model), [recent, MODEL])
check((await meta(recent)).model === MODEL, `without messages it has the pick (${(await meta(recent)).model})`)
await ask('Reply with just the word B.', 1)
const newest = (await meta(recent)).model
check(newest !== MODEL && newest !== OLD && replyModels(recent).join() === newest, `the first message pins it to the model that replies (${newest})`)
await app.close()
check(stored().conversations[recent].model === newest && stored().lastPicked.model === MODEL, 'the model is stored, and new conversations still start with the pick')

// As stored before models were pinned.
const state = stored()
state.conversations[old].model = MODEL
state.conversations[recent].model = null
writeFileSync(file, JSON.stringify(state))
;({ app, page } = await launch(userData))
await page.evaluate((id) => window.kumi.showConversation(id), recent)
await waitUntil(page, 'the other conversation is idle', async () => (await meta(recent)).status === 'idle', 60000)
check((await meta(recent)).model === newest, `one on the default stays on the model of its replies, not today's default (${(await meta(recent)).model})`)
await page.evaluate((id) => window.kumi.showConversation(id), old)
await waitUntil(page, 'the conversation is idle', async () => (await meta(old)).status === 'idle', 60000)
check((await meta(old)).model === OLD, `one whose pick has moved to a newer model stays, too (${(await meta(old)).model})`)
const menu = pane().locator('.composer-bar select').nth(1)
check((await menu.locator('option:checked').innerText()) === 'Haiku 4.5', `the menu names the model it runs on (${await menu.locator('option:checked').innerText()})`)
await ask('Reply with just the word C.', 2)
check(replyModels(old).join() === OLD, `and the next reply comes from it (${replyModels(old)})`)

// The newer model is a pick like any other: it forks.
await menu.selectOption(MODEL)
await waitUntil(page, 'the fork opens', async () => ![old, recent].includes(await activeConversation()))
const fork = await activeConversation()
await waitUntil(page, 'the fork is idle', async () => (await meta(fork)).status === 'idle', 60000)
check((await meta(fork)).model === newest && (await meta(old)).model === OLD, `the newer model forks the conversation (${(await meta(fork)).model})`)
await app.close()
;({ app, page } = await launch(userData))
await page.evaluate((id) => window.kumi.showConversation(id), fork)
await waitUntil(page, 'the fork is idle again', async () => (await meta(fork)).status === 'idle', 60000)
check((await meta(fork)).model === newest, 'opened again, the fork has the model picked, not that of the replies it copied')

await page.evaluate(() => window.kumi.newTab())
await deleteConversations(page)
await app.close()
