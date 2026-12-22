import { app, BrowserWindow, dialog, ipcMain, Menu } from 'electron'
import type { IpcMainEvent, IpcMainInvokeEvent, MenuItemConstructorOptions } from 'electron'
import { join } from 'node:path'
import { getAuthStatus } from '../core/auth'
import { listConversations, recentProjects } from '../core/sessions'
import { Store } from '../core/store'
import type { ThemeId } from '@shared/themes'
import { IPC } from '@shared/types'
import type { BrowserAction, BrowserInput, EffortLevel, ImageData, ImageMenuTarget, PermissionMode, RequestResponse, TabStripGeometry, TerminalAction, TranscriptEntry } from '@shared/types'
import type { GitOp, MenuItem, SearchQuery, Source } from '@shared/code'
import { ask, Code, showMenu } from './code'
import { TabDrag } from './drag'
import { popupImageMenu } from './image-menu'
import { Workspace } from './workspace'

// A separate state directory, for running a second instance in development.
if (process.env.KUMI_USER_DATA) app.setPath('userData', process.env.KUMI_USER_DATA)
// Tests download into their own state directory, not the user's Downloads folder.
if (import.meta.env.MODE === 'e2e') app.setPath('downloads', join(app.getPath('userData'), 'Downloads'))

app.whenReady().then(() => {
  const dataDir = app.getPath('userData')
  const store = new Store(join(dataDir, 'state.json'))
  const scratchRoot = join(dataDir, 'scratch')
  const workspace = new Workspace({
    store,
    scratchRoot,
    preload: join(import.meta.dirname, '../preload/index.cjs'),
    rendererUrl: process.env.ELECTRON_RENDERER_URL,
    rendererFile: join(import.meta.dirname, '../renderer/index.html'),
  })
  const drag = new TabDrag(workspace)
  const code = new Code()
  const win = (e: IpcMainInvokeEvent | IpcMainEvent) => workspace.winOf(BrowserWindow.fromWebContents(e.sender))

  ipcMain.handle(IPC.getWindowState, (e) => workspace.windowState(win(e)))
  ipcMain.handle(IPC.newTab, (e) => workspace.newTab(win(e)))
  ipcMain.handle(IPC.closeTab, (e, tabId: string) => workspace.closeTab(win(e), tabId))
  ipcMain.handle(IPC.activateTab, (e, tabId: string) => workspace.activateTab(win(e), tabId))
  ipcMain.handle(IPC.moveTab, (e, tabId: string, index: number) => workspace.moveTab(win(e), tabId, index))
  ipcMain.handle(IPC.startConversation, (e, tabId: string, cwd: string | null) => workspace.startConversation(win(e), tabId, cwd))
  ipcMain.handle(IPC.openConversation, async (e, tabId: string, conversationId: string) => {
    const summary = (await listConversations(store.get(), scratchRoot, true)).find((c) => c.id === conversationId)
    if (!summary) throw new Error(`No session ${conversationId}`)
    workspace.openConversation(win(e), tabId, conversationId, summary.cwd)
  })
  ipcMain.on(IPC.reportTabStrip, (e, geometry: TabStripGeometry) => workspace.setStrip(win(e), geometry))
  ipcMain.on(IPC.dragStart, (e, tabId: string, grabX: number, grabY: number) => drag.start(win(e), tabId, grabX, grabY))
  ipcMain.on(IPC.dragMove, () => drag.move())
  ipcMain.on(IPC.dragEnd, () => drag.end())

  ipcMain.handle(IPC.getAuthStatus, () => getAuthStatus())
  ipcMain.handle(IPC.getUsage, () => workspace.currentUsage)
  ipcMain.handle(IPC.pickFolder, async (e) => {
    const res = await dialog.showOpenDialog(win(e).win, { properties: ['openDirectory', 'createDirectory'] })
    return res.canceled ? null : (res.filePaths[0] ?? null)
  })
  ipcMain.handle(IPC.listConversations, (_e, all: boolean) => listConversations(store.get(), scratchRoot, all))
  ipcMain.handle(IPC.listRecentProjects, () => recentProjects(store.get(), scratchRoot))
  ipcMain.handle(IPC.renameConversation, (_e, id: string, title: string) => workspace.renameConversation(id, title))
  ipcMain.handle(IPC.deleteConversation, (_e, id: string) => workspace.deleteConversation(id))
  ipcMain.handle(IPC.forkConversation, (e, id: string, upTo: string | null, model: string | null) => workspace.forkConversation(win(e), id, upTo, model))

  ipcMain.handle(IPC.getConversation, (_e, id: string) => workspace.snapshot(id))
  ipcMain.handle(IPC.send, (_e, id: string, text: string, images: ImageData[]) => workspace.conversation(id).send(text, images))
  ipcMain.handle(IPC.interrupt, (_e, id: string) => workspace.conversation(id).interrupt())
  ipcMain.handle(IPC.respond, (_e, id: string, requestId: string, response: RequestResponse) => workspace.conversation(id).respond(requestId, response))
  ipcMain.handle(IPC.setModel, (_e, id: string, model: string) => workspace.conversation(id).setModel(model))
  ipcMain.handle(IPC.setEffort, (_e, id: string, effort: EffortLevel) => workspace.conversation(id).setEffort(effort))
  ipcMain.handle(IPC.setPermissionMode, (_e, id: string, mode: PermissionMode) => workspace.conversation(id).setPermissionMode(mode))
  ipcMain.handle(IPC.setMemory, (_e, id: string, on: boolean) => workspace.conversation(id).setMemory(on === true))
  ipcMain.handle(IPC.readEntry, (_e, id: string, entry: TranscriptEntry) => workspace.conversation(id).readEntry(entry))
  ipcMain.handle(IPC.setTheme, (_e, id: string, theme: ThemeId) => workspace.setTheme(id, theme))
  ipcMain.on(IPC.setDraft, (_e, id: string, draft: string) => workspace.conversation(id).setDraft(draft))
  ipcMain.handle(IPC.showConversation, (e, id: string) => workspace.showConversation(win(e), id))
  ipcMain.on(IPC.imageMenu, (e, target: ImageMenuTarget) => popupImageMenu(win(e).win, target))

  ipcMain.handle(IPC.listReviews, () => workspace.reviewList())
  ipcMain.handle(IPC.startReview, (_e, reviewerId: string, toolUseId: string, implementerId: string) => workspace.startReview(reviewerId, toolUseId, implementerId))
  ipcMain.handle(IPC.relayFinding, (e, reviewId: string, rank: number, note: string) => workspace.relayFinding(win(e), reviewId, rank, note))
  ipcMain.handle(IPC.setFindingClosed, (_e, reviewId: string, rank: number, closed: boolean) => workspace.setFindingClosed(reviewId, rank, closed))
  ipcMain.handle(IPC.endReview, (_e, reviewId: string) => workspace.endReview(reviewId))

  ipcMain.handle(IPC.getBrowser, (_e, id: string) => workspace.browserState(id))
  ipcMain.handle(IPC.browserAction, (_e, id: string, action: BrowserAction) => workspace.browserAction(id, action))
  ipcMain.on(IPC.browserInput, (_e, id: string, tabId: string, input: BrowserInput) => workspace.browserInput(id, tabId, input))
  ipcMain.on(IPC.watchBrowser, (e, id: string, watching: boolean) => workspace.watchBrowser(e.sender.id, id, watching))

  ipcMain.handle(IPC.getTerminals, (_e, id: string) => workspace.terminalState(id))
  ipcMain.handle(IPC.terminalAction, (_e, id: string, action: TerminalAction) => workspace.terminalAction(id, action))
  ipcMain.handle(IPC.terminalSnapshot, (_e, id: string, tabId: string) => workspace.terminalSnapshot(id, tabId))
  ipcMain.on(IPC.terminalInput, (_e, id: string, tabId: string, data: string) => workspace.terminalInput(id, tabId, data))
  ipcMain.on(IPC.terminalResize, (_e, id: string, tabId: string, cols: number, rows: number) => workspace.terminalResize(id, tabId, cols, rows))
  ipcMain.on(IPC.watchTerminals, (e, id: string, watching: boolean) => workspace.watchTerminals(e.sender.id, id, watching))

  ipcMain.on(IPC.watchFolder, (e, cwd: string, watching: boolean) => code.watchFolder(e.sender.id, cwd, watching))
  ipcMain.handle(IPC.gitStatus, (_e, cwd: string) => code.gitStatus(cwd))
  ipcMain.handle(IPC.listDir, (_e, cwd: string, dir: string) => code.listDir(cwd, dir))
  ipcMain.handle(IPC.readSource, (_e, source: Source) => code.readSource(source))
  ipcMain.handle(IPC.writeFile, (_e, path: string, text: string) => code.writeFile(path, text))
  ipcMain.handle(IPC.createFile, (_e, path: string, dir: boolean) => code.createFile(path, dir))
  ipcMain.handle(IPC.renamePath, (_e, from: string, to: string) => code.renamePath(from, to))
  ipcMain.handle(IPC.trashPath, (e, path: string) => code.trashPath(win(e).win, path))
  ipcMain.on(IPC.revealPath, (_e, path: string) => code.revealPath(path))
  ipcMain.handle(IPC.listFiles, (_e, cwd: string) => code.listFiles(cwd))
  ipcMain.handle(IPC.search, (e, cwd: string, query: SearchQuery) => code.search(e.sender.id, cwd, query))
  ipcMain.handle(IPC.git, (e, cwd: string, op: GitOp) => code.git(win(e).win, cwd, op))
  ipcMain.handle(IPC.gitLog, (_e, cwd: string, count: number) => code.gitLog(cwd, count))
  ipcMain.handle(IPC.commitChanges, (_e, cwd: string, hash: string) => code.commitChanges(cwd, hash))
  ipcMain.handle(IPC.branches, (_e, cwd: string) => code.branches(cwd))
  ipcMain.handle(IPC.blame, (_e, root: string, path: string, text: string | null, rev: string | null) => code.blame(root, path, text, rev))
  ipcMain.handle(IPC.commitMessage, (_e, root: string, hash: string) => code.commitMessage(root, hash))
  ipcMain.handle(IPC.showMenu, (e, items: MenuItem[]) => showMenu(win(e).win, items))
  ipcMain.handle(IPC.ask, (e, message: string, detail: string, buttons: string[]) => ask(win(e).win, message, detail, buttons))
  app.on('browser-window-created', (_e, created) => {
    const contentsId = created.webContents.id
    created.on('closed', () => code.forget(contentsId))
  })

  // The end-to-end tests drive the browser tools without a model.
  if (import.meta.env.MODE === 'e2e') Object.assign(globalThis, { kumiWorkspace: workspace })

  Menu.setApplicationMenu(buildMenu(workspace))
  workspace.restore()

  app.on('activate', () => {
    if (workspace.allWindows().length === 0) workspace.newWindow()
  })
  app.on('before-quit', () => {
    workspace.beginQuit()
    code.destroy()
  })
})

app.on('window-all-closed', () => {
  app.quit()
})

function buildMenu(workspace: Workspace): Menu {
  const inFocused = (fn: (entry: NonNullable<ReturnType<Workspace['focused']>>) => void) => () => {
    const entry = workspace.focused()
    if (entry) fn(entry)
  }
  const tabItems: MenuItemConstructorOptions[] = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({
    label: `Tab ${n}`,
    accelerator: `CmdOrCtrl+${n}`,
    visible: false,
    click: inFocused((entry) => workspace.activateIndex(entry, n - 1)),
  }))
  const template: MenuItemConstructorOptions[] = [
    { role: 'appMenu' },
    {
      label: 'File',
      submenu: [
        { label: 'New Tab', accelerator: 'CmdOrCtrl+T', click: () => (workspace.focused() ? workspace.newTab(workspace.focused()!) : workspace.newWindow()) },
        { label: 'New Window', accelerator: 'CmdOrCtrl+N', click: () => workspace.newWindow() },
        { label: 'Reopen Closed Tab', accelerator: 'CmdOrCtrl+Shift+T', click: inFocused((entry) => workspace.reopenClosedTab(entry)) },
        { type: 'separator' },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: inFocused((entry) => workspace.closeTab(entry, entry.activeTabId)) },
        { label: 'Close Window', accelerator: 'CmdOrCtrl+Shift+W', click: inFocused((entry) => entry.win.close()) },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        {
          id: 'show-unsent',
          label: 'Show Entries Not Sent to the Model',
          type: 'checkbox',
          checked: workspace.showUnsent,
          click: (item) => workspace.setShowUnsent(item.checked),
        },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { label: 'Next Tab', accelerator: 'Ctrl+Tab', click: inFocused((entry) => workspace.cycleTab(entry, 1)) },
        { label: 'Previous Tab', accelerator: 'Ctrl+Shift+Tab', click: inFocused((entry) => workspace.cycleTab(entry, -1)) },
        { label: 'Next Tab', accelerator: 'CmdOrCtrl+Shift+]', visible: false, click: inFocused((entry) => workspace.cycleTab(entry, 1)) },
        { label: 'Previous Tab', accelerator: 'CmdOrCtrl+Shift+[', visible: false, click: inFocused((entry) => workspace.cycleTab(entry, -1)) },
        ...tabItems,
        { label: 'Last Tab', accelerator: 'CmdOrCtrl+9', visible: false, click: inFocused((entry) => workspace.activateIndex(entry, -1)) },
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ]
  return Menu.buildFromTemplate(template)
}
