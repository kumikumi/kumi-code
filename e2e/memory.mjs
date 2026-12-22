// The Memory switch in the header: Claude Code's auto memory, on or off for one
// conversation. Claude Code reads the setting only when it starts, so a change
// restarts the conversation's idle process. The setting lasts across restarts, and a
// new conversation starts with memory on. Sends no messages.
import { check, deleteConversations, launch, newUserData } from './launch.mjs'

const userData = newUserData()
let { app, page } = await launch(userData)
const pane = () => page.locator('.tab-pane:not([hidden])')
const toggle = () => pane().getByRole('switch', { name: 'Memory' })
const shown = async () => `${await toggle().getAttribute('aria-checked')} ${await toggle().locator('.memory-state').innerText()}`
const activeConversation = async () => {
  const state = await page.evaluate(() => window.kumi.getWindowState())
  return state.tabs.find((t) => t.id === state.activeTabId)?.conversationId
}

/**
 * The system prompt's size in the conversation's running Claude Code process, in tokens:
 * the auto-memory section makes it larger. Reads the process's query object, which the
 * workspace does not expose, so the check sees what Claude Code itself applies.
 */
const systemPromptTokens = (id) =>
  app.evaluate(async (_e, id) => {
    const q = globalThis.kumiWorkspace.conversation(id).q
    if (!q) return null
    const usage = await q.getContextUsage({ detail: 'summary' })
    return usage.categories.find((c) => /system prompt/i.test(c.name))?.tokens ?? null
  }, id)

/** Waits until the conversation is idle with a process whose system prompt size `ok` accepts. */
async function waitForPrompt(id, ok, timeoutMs = 60000) {
  const t0 = Date.now()
  let tokens = null
  while (Date.now() - t0 < timeoutMs) {
    const { meta } = await page.evaluate((id) => window.kumi.getConversation(id), id)
    if (meta.status === 'error') throw new Error(`Conversation failed: ${meta.error}`)
    if (meta.status === 'idle') {
      tokens = await systemPromptTokens(id)
      if (tokens !== null && ok(tokens)) return tokens
    }
    await page.waitForTimeout(300)
  }
  return tokens
}

async function start() {
  await pane().getByText('No project', { exact: true }).click()
  await pane().locator('.conversation-header').waitFor()
}

await start()
const id = await activeConversation()
check((await shown()) === 'true ON', `a new conversation starts with memory on (${await shown()})`)
const on = await waitForPrompt(id, () => true)
check(on !== null, `its Claude Code process starts (system prompt ${on} tokens)`)

const header = await pane().locator('.conversation-header').boundingBox()
const switchBox = await toggle().boundingBox()
const palette = await pane().getByRole('button', { name: 'Color theme' }).boundingBox()
check(switchBox && palette && header && switchBox.x + switchBox.width <= palette.x && palette.x - (switchBox.x + switchBox.width) < 12 && switchBox.y >= header.y && switchBox.y + switchBox.height <= header.y + header.height, 'the switch sits in the header, just left of the theme button')

await toggle().click()
check((await shown()) === 'false OFF', `clicking it turns memory off (${await shown()})`)
const off = await waitForPrompt(id, (t) => t < on)
check(off !== null && off < on, `the process restarts without the memory section (${on} → ${off} tokens)`)

await toggle().click()
const again = await waitForPrompt(id, (t) => t > off)
check((await shown()) === 'true ON' && again === on, `turning it back on restores it (${off} → ${again} tokens)`)
await toggle().click()
await waitForPrompt(id, (t) => t < on)

await page.evaluate(() => window.kumi.newTab())
await start()
check((await shown()) === 'true ON', 'another new conversation starts with memory on')
await page.evaluate((id) => window.kumi.showConversation(id), id)

await app.close()
;({ app, page } = await launch(userData))
await toggle().waitFor()
check((await shown()) === 'false OFF', `memory stays off across a restart (${await shown()})`)
const restored = await waitForPrompt(id, (t) => t < on)
check(restored === off, `and the restored conversation's process runs without it (${restored} tokens)`)

await deleteConversations(page)
await app.close()
