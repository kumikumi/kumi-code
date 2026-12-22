# Kumi Code — specification

What the code does, precisely. `README.md` is the short version.

## Layout

- `src/core/` — no Electron imports.
  - `conversation.ts` — `Conversation`: one Claude Code session driven through the Agent SDK.
  - `transcript.ts` — `TranscriptBuilder`: SDK output and stored sessions → `TranscriptItem[]`.
  - `session-file.ts` — `SessionFile`: Claude Code's file of a session, for the entries the SDK leaves out.
  - `context.ts` — which of those entries the model got, what each is called, and the text it got.
  - `sessions.ts` — past conversations, recent projects, scratch folders.
  - `store.ts` — `Store`: Kumi Code's own state file.
  - `auth.ts` — login status via the bundled CLI (`claude auth status`).
  - `environment.ts` — the environment Claude Code processes run with.
  - `input-queue.ts` — the streaming input of a `query()`.
  - `review.ts` — `Reviews`: code review loops, and the relayed messages' format.
  - `kumi-tools.ts` — Kumi Code's own MCP servers: `ccd_turn` (`wrap_up`) and `review` (the review
    tools).
  - `wrap-up.ts` — what a `wrap_up` call tells the agent.
  - `keys.ts` — key names and shortcuts → DevTools protocol key events.
  - `urls.ts` — local pages, typed URLs, origins, redaction.
  - `previews.ts` — `Previews`: dev servers from a project's `.claude/launch.json`.
  - `terminal-command.ts` — what `run_in_terminal` refuses to type, and the shell's parse check.
  - `terminal-input.ts` — `send_to_terminal`'s steps, checked, and key names → terminal bytes.
  - `repo.ts` — the code view's git: status, staging, committing, pushing, files at a revision, the log,
    blame.
  - `files.ts` — the code view's files: folder listings, contents, and ripgrep for quick open and search.
- `src/main/` — Electron main process: `workspace.ts` (windows, tabs, open conversations and
  their browsers and terminals), `drag.ts` (tabs dragged out of a strip), `index.ts` (IPC, menu,
  startup), `browser.ts` (`Browser`, `BrowserTab`: a conversation's offscreen tabs),
  `browser-tools.ts` (the `browser` MCP server), `browser-page.ts` (the helper the tools run inside
  a page), `terminal.ts` (`Terminals`, `TerminalTab`: a conversation's shells),
  `terminal-tools.ts` (the `terminal` MCP server), `code.ts` (`Code`: the code view's watched folders,
  file and git commands, native menus and dialogs).
- `src/preload/` — the `window.kumi` bridge (`KumiApi` in `src/shared/types.ts`).
- `src/shared/` — `types.ts` (everything that crosses IPC), `code.ts` (the code view's part of it), `review.ts` (review rules the main
  process and the renderer share), `wrap-up.ts` (reading a `wrap_up` call), `themes.ts` (the color
  themes; their colors are in the renderer's `styles.css`).
- `src/renderer/` — Svelte 5 UI: `App.svelte` (a window), `TabStrip.svelte`, `NewTabPage.svelte`,
  `Conversation.svelte`, `Item.svelte` (a transcript item), `ContextEntries.svelte` and `ContextEntry.svelte`
  (what else is in the context), `ToolInput.svelte`, `Requests.svelte`,
  `Composer.svelte`, `Rich.svelte` (markdown or a code block), `Todos.svelte`, `FindingsCard.svelte`,
  `FindingDetails.svelte`, `RelayCard.svelte`, `ReviewPanel.svelte`, `Dock.svelte` (the pane beside
  the transcript), `BrowserPane.svelte`, `TerminalPane.svelte`, `NextStep.svelte`, `Icon.svelte` (line
  icons), `ThemePicker.svelte`; `state.svelte.ts`
  (window and conversation state), `markdown.ts`, `tools.ts`, `util.ts`. `code/`: the code view —
  `CodeView.svelte`, `Explorer.svelte`, `SearchPane.svelte`, `ScmPane.svelte`, `ScmGraph.svelte`,
  `EditorArea.svelte`, `QuickOpen.svelte`, `FileIcon.svelte`, `code.css`; `view.svelte.ts` (a
  conversation's view), `folder.svelte.ts` (a folder's status and changes), `docs.svelte.ts` (the
  editor's models), `monaco.ts` (loading Monaco, highlighting, themes), `annotations.ts` (the
  gutter's changes and the line's blame), `changes.ts`, `fuzzy.ts`, `graph.ts`.
- `resources/icon.svg` — the app icon; `scripts/icon.mjs` renders it in Electron into
  `resources/icon.icns`. `scripts/brand-electron.mjs`, run by `postinstall` on macOS, renames the
  development `Electron.app` to `Kumi Code.app` (the Dock titles a running app after its bundle's
  folder name), sets its `CFBundleName` and `CFBundleDisplayName` to Kumi Code, swaps in the icon
  and points `node_modules/electron/path.txt`, where `electron` and electron-vite look for the
  executable, at it.

## Auth

- Kumi Code never authenticates and has no sign-in. The SDK's bundled CLI uses the credentials
  `claude auth login` stored on this machine.
- `getAuthStatus()` runs `<bundled claude> auth status` (non-zero exit still yields JSON). It must
  report `apiProvider: firstParty` and, when logged in, an OAuth method; anything else is an error.
- The new tab page shows the status; when logged out it shows `<bundled claude> auth login` with
  *Copy command* and *Check again*. A request that fails with `authentication_failed` shows the same
  command in the conversation.
- `agentEnvironment()`: `process.env` without any `CLAUDE*` or `ANTHROPIC_*` variable except
  `CLAUDE_CONFIG_DIR`, plus `CLAUDE_AGENT_SDK_CLIENT_APP=kumi-code/<version>` and
  `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` (the task list tools TaskCreate/TaskUpdate/TaskList/TaskGet,
  which the interactive CLI has and an SDK session otherwise lacks). Used for every CLI process,
  including `auth status`.
- Tools: the `claude_code` preset. With `canUseTool` set it includes AskUserQuestion,
  EnterPlanMode and ExitPlanMode; Glob and Grep are absent as in native Claude Code builds.

## Conversations

- A conversation is a Claude Code session; its id is the session id, chosen by Kumi Code (UUID)
  and passed as `sessionId` to the first process, or `resume` once the session has a transcript
  (`getSessionInfo` finds it). History is read with `getSessionMessages`.
- One `query()` per running conversation, in streaming input mode (an `InputQueue`), so messages
  can be sent while a turn runs (see Interrupt). Options:
  `tools` and `systemPrompt` = the `claude_code` preset; `settingSources: ['user','project','local']`;
  `skills: 'all'`; `permissionMode` from the conversation's settings;
  `allowDangerouslySkipPermissions: true` (so bypass can be chosen mid-session);
  `includePartialMessages: true`; `thinking: { type: 'adaptive', display: 'summarized' }`;
  `effort` when set, and `model` when set and resuming (Claude Code lists the model it starts on
  whether or not it is offered, so a new session starts on the default and switches once the
  list shows its model); `canUseTool`; `env: agentEnvironment()`; `spawnClaudeCodeProcess`:
  Kumi Code starts the process itself (`child_process.spawn` with the SDK's command, arguments,
  folder, environment and abort signal) to know when it has exited, and keeps the last 50 chunks
  of its stderr for error messages.
- After `initializationResult()` the meta carries the model list (value, the model it resolves
  to, name, efforts, auto mode support) and the slash commands (Claude Code's own, skills,
  plugins, custom commands). A model, effort or `auto` mode the list does not offer for the
  model falls back to Claude Code's default, as after each model change.
- The menus offer no "Default": the model menu leaves out Claude Code's Default row and shows
  the row it resolves to, and without an effort of its own the effort menu shows the effort
  Claude Code applies (the SDK's untyped `getSettings().applied.effort`).
- Status: `cold` (no process) → `starting` → `idle` ⇄ `running`; `error` when the process fails
  (the error and the tail of stderr are shown; the next message starts a new process). A `result`
  ends a turn unless `queued_turn_count > 0`; stream or assistant output while idle (a turn Claude
  Code started by itself) sets `running`.
- The process starts when its tab is first shown (and on send), and stops when its tab closes,
  after 15 minutes idle with no pending request, or on quit. Stopping closes its input; Claude
  Code then finishes writing the transcript (the turn it was in, cost totals, the title) and
  exits, and the SDK force-kills it after about 2 s. `stop()` resolves when it has exited.
- Settings (model, effort, permission mode) are stored per conversation and applied live:
  `setModel`, `applyFlagSettings({ effortLevel })`, `setPermissionMode`. Mode changes Claude Code
  reports (`init`, `status`) are adopted. What the user picks (in the menus, with ⇧⇥, by
  approving a plan, or by forking with another model) once Claude Code accepts it is
  remembered, and a new conversation starts with the last picks.
- The model is fixed once the conversation has a message (`meta.hasMessages`): a reply on
  another model would run without the earlier replies' reasoning (the API drops, without saying
  so, thinking blocks the new model cannot read; e.g. no model but Fable reads Opus 5.5's) and
  without the prompt cache, which is per model. `setModel` is then an error, `/model` is refused
  and left out of the commands, and a model the list no longer offers is kept (Claude Code runs
  the model it is started on). The model menu shows the model and, under *Fork with another
  model*, the others: picking one forks the whole conversation with that model.
- The menu's `opus`, `sonnet`, ... and the default stand for the newest model of their kind, and an
  update of Claude Code moves them. So the first message pins the conversation to the model its pick
  stands for then (`resolvedModel`), and that id is what is stored and what Claude Code starts on; a fork
  with another model stores the id, too. A conversation with messages but no id (from before
  this, or a session from elsewhere) takes the model of its last main-thread reply when it is
  loaded. New conversations start with the pick itself, so they get the newest.
- Fork (`forkConversation`): `forkSession` copies the session, whole or up to a message
  (`upToMessageId`, the last message of a turn), into a new session in the same folder, titled
  `<title> (fork)` by the SDK; the copy gets the source's settings (or the model picked) and opens
  in a tab after the active one. A whole copy is refused while a turn runs or compaction runs.
  The store keeps `forkedFrom` (source id and title, the time of the fork, and the time of the
  copy's last message, read from the source first: `forkSession` stamps that message with the
  time of the fork). The transcript shows *Forked from <title>* (a link to the source) after the
  copy. Entry points: *Fork from here* on a turn's footer, the header's fork button (whole), and
  the model menu.
- Requests (`canUseTool`): `AskUserQuestion` → a question form, answered with
  `updatedInput.answers` (question → label(s) joined by `, `, or the typed text);
  `ExitPlanMode` → plan approval (approve with `acceptEdits`, `auto` when the model supports it,
  or `default`, which also switches the mode; or keep planning with feedback, a deny);
  anything else → a permission prompt: *Allow*, *Always allow* (returns the CLI's suggestions as
  `updatedPermissions`; only when it offered some), *Deny* (denies and interrupts), or deny with a
  note (the note goes to the agent, the turn continues). A request whose signal aborts is removed.
- Interrupt: `query.interrupt()`; the turn's result shows as *Interrupted*. Claude Code stops the
  reply being written and the tools running (a command is killed, a subagent stopped).
- A message the user sends while a turn runs interrupts it and, once that turn's result is in,
  starts the next turn, so Claude reads it at once; the status stays `running` throughout, so the
  review loop does not take it for a turn that ended. Messages sent meanwhile wait for the same
  result. If the result does not come within 5 s, the message goes anyway and joins the turn.
  Left alone: while compacting (the next request would compact again first), and relayed review
  messages (the agent may be mid-way through the work the finding is about). Such a message goes
  to Claude Code during the turn, which hands it to the model with the next tool results, as soon
  as the step in progress (a command, a subagent, a reply being written) ends; it shows as
  *Queued* until Claude Code reports it delivered or the turn ends. (Claude Code's own `priority:
  'now'` is not used: it cuts a reply being written but lets a running command finish, then ends
  the turn without the model seeing its result.)
- Title: the session's custom title or summary (`getSessionInfo`, refreshed after each turn);
  before that, the first line of the first message. Rename uses `renameSession`.
- Context meter: input + cache + output tokens of the last main-thread assistant message over the
  `contextWindow` of that message's model in the turn's `modelUsage` (which also lists models used
  on the side, e.g. for titles). Cleared by compaction.
- The 5-hour usage window comes from `rate_limit_event`s: `unifiedWindows.five_hour` (utilization
  0-1, reset in epoch seconds), and is shown on the new tab page.
- Task list: built from the task tools' calls and results (`TaskCreate` ids from the structured
  output, or from the result text `Task #<id> created…` in stored sessions; `TaskUpdate` status,
  subject and active form, `deleted` removes; `TaskList` replaces). It is in the meta and shows
  above the composer while a task is not completed; the task tools' own calls are not shown in the
  transcript unless they fail.

## Transcript

- Items: `user` (text, images, `queued`, `relay` for a relayed review message, `at` = when it was sent), `text`, `thinking`, `tool` (name, input, `partialInput`
  while it streams, `result`, `children` = what a subagent started by it did), `compact`,
  `command_output`, `notice` (info or error), `turn` (the end of a turn that got a reply:
  `startedAt`, `finishedAt`, `messageId`), `fork` (the end of a fork's copy), `prompt` and `entries`
  (see Context).
- Turns: a turn starts with a user message sent while none runs or that interrupted one (one
  relayed, or sent while compacting, joins the turn), when Claude Code starts one by itself, or
  with the next queued turn; it ends at the
  `result` (or when the process stops or fails). Its main-thread assistant messages and tool
  results move its finish time and `messageId` (the message's uuid). A turn with none gets no
  `turn` item. Stored sessions use the messages' `timestamp`s (in `getSessionMessages`' results,
  not its types): a prompt or a background task's notification ends the turn before and starts
  one, an interruption does not; the history's last turn ends with it. Live and stored times
  differ by milliseconds. `meta.turnStartedAt` is the running turn's start.
- Times in the UI are relative to the local day (`app.today`, updated at midnight): the clock
  time today, `Yesterday 14:05`, the weekday this week, then the date (with the year when it is
  not this one); hovering shows the full date and time. A user message shows when it was sent
  under its bubble; a turn ends with *Worked for 2m 5s · 14:05* and, on hover, *Fork from here*
  before it; both times sit at the transcript's right edge;
  *Working…* counts the running turn's seconds.
- Stream events create `text`/`thinking`/`tool` items and grow them; the complete assistant
  message (one per content block) settles them by API message id and kind, in order. Tool results
  attach by `tool_use_id`. Output with a `parent_tool_use_id` nests under that tool.
- Every change is reported against its top-level item; the main process sends changed top-level
  items, throttled to 40 ms, with a per-conversation revision number. A renderer fetches a snapshot
  (with its revision) when it first shows a conversation and ignores older events. It keeps the
  items as raw (unproxied) Svelte state and replaces the changed ones, so rows of unchanged items
  are left alone; rows take the folder as a derived string, so meta updates leave them alone too
  (`e2e/rows.mjs` counts the calls). If the snapshot cannot be fetched, the view shows the error and ignores the
  conversation's later events.
- Markdown: `marked` (GitHub-flavoured) to HTML, sanitized with DOMPurify (it is model output).
  Code blocks get a language label and a copy button, and are highlighted with Shiki (JavaScript
  regex engine, `github-dark-default`) once the text stops streaming. Links open in the browser,
  but those to files, which open in the code view (see Code view).
- Callbacks the main process calls through the context bridge return nothing: the bridge clones a
  return value back, and a Svelte state proxy cannot be cloned.
- Stored user messages that Claude Code injected are classified: `<command-name>` → the command as
  a user message, `<local-command-stdout>` → command output, `<system-reminder>` and
  `<local-command-caveat>` → no message (their entry shows them, see Context), `<task-notification>` → its summary as a notice,
  `[Request interrupted by user…` → *Interrupted*, the compaction summary → a compaction divider,
  with the summary itself in the entries after it.
- A failed model request (an assistant message with `error`) shows as one error notice; the
  turn's result does not repeat it.

### Context

- The transcript also shows what the model gets besides the messages. The SDK leaves it out, so it is
  read from Claude Code's file of the session: when the conversation is opened, and live at each
  `message_start`, user message and `result`, and before a message is sent. Claude Code writes what it
  adds to a request before sending it, so it lands before the reply.
- What was sent (`context.ts`): attachments with a `rendered` text; user messages with `isMeta`, a
  compaction's summary and other injected ones, but not those with `queueTranscriptOnly` (an attachment
  carries them); `local_command` output; the system prompt and tools of a request (`api-request-shape`,
  or in sessions without those records the `prompt_snapshot`), once, and later only what changed.
  Everything else is bookkeeping, and so is any entry it does not know: the format is not documented.
- `prompt`: the first system prompt and tools, which the view puts above the first message. `entries`: a
  run of the other entries, one collapsed row *Added to context* that names what was sent. An entry opens
  to the text as the model got it: Claude Code takes the `<system-reminder>` tags off system messages.
- Items hold where each entry is in the file, not what it says; `readEntry` reads that when the user opens it.
  Entries can hold megabytes, and long sessions have tens of thousands.
- After a compaction `getSessionMessages` returns the summary, the messages kept and what followed.
  Everything in the file from before those is one `entries` item with `compacted`.
- *View → Show Entries Not Sent to the Model* (`showUnsent`, the same in every window, kept across
  restarts, off at first) also shows the bookkeeping, marked *not sent*, and the `compacted` item, 200
  entries at a time; an entry that was sent can then also show itself as it is in the file.

## Windows and tabs

- The main process owns the layout: windows, each with ordered tabs and an active tab. A tab is a
  new tab page or one conversation; a conversation is in at most one tab (opening it again
  switches to that tab).
- The renderer of a window draws its tab strip and keeps a conversation's view mounted once shown.
- Color themes (`themes.ts`): Kumi (the default: the icon's dark blue, the duck's yellow), Anuja,
  Pine, Moss, Ember, Rose, Plum and Graphite (Kumi Code's first colors, near-neutral with Claude's
  orange). Each sets the same CSS variables under `[data-theme]`: one hue over the same lightness
  ramp, with only a trace of it in the surfaces (a little more in Kumi), and an accent. A new
  conversation gets a random theme (`randomTheme`), never that of the conversation that came to Kumi
  Code last (the newest `createdAt`); a fork, never its source's. A conversation's theme is in the
  store (`setTheme`) and on its `TabInfo`; a new tab page has the default, and so does a
  conversation without a theme in the store (one from before themes, or a Claude Code session opened
  from elsewhere). It applies to the conversation's view (the terminal too), its tab and, while that
  tab is active, the window (the tab strip). The header's palette button opens a menu of the themes
  in miniature; pointing at one previews it on the conversation, clicking one picks it.
- A conversation's unsent draft lives in the main process: the composer sends every change at
  once, so a tab moved to another window, whose composer starts from that copy, keeps all of it.
- A pending request's form (a permission note, question answers, plan feedback) is cleared only
  when a request with another id takes its place, not when the conversation's meta updates.
- Shortcuts: ⌘T new tab, ⌘N new window, ⌘W close tab, ⇧⌘W close window, ⇧⌘T reopen closed
  conversation tab, ⌘1–8 tab n, ⌘9 last tab, ⌃Tab / ⌃⇧Tab and ⇧⌘] / ⇧⌘[ next / previous tab.
  Middle click closes a tab. Closing a window's only tab closes the window.
- Dragging (`TabStrip.tsx`, `drag.ts`): within the strip a drag reorders (others slide aside).
  When the pointer leaves the strip by 28 px, or immediately for a window's only tab, the renderer
  calls `dragStart` and then `dragMove` per pointer move and `dragEnd` on release; the main process
  reads the cursor itself (`screen.getCursorScreenPoint()`). The tab gets a window that follows
  the cursor with the tab under it: a new window of the source's size, or the source window
  itself when it was the only tab. Over another window's strip (hit-tested against the tab
  geometry each renderer reports), that window shows a placeholder at the insertion index and the
  dragged window hides (fades to 35 % when it is the source window, which must keep receiving the
  pointer). Releasing there moves the tab and closes the emptied window; elsewhere the dragged
  window stays where it is.
- Layout persistence: windows (bounds, conversation per tab, active index) are saved on every
  change. Closing the last window keeps it saved, so the next launch restores it; closing it by
  closing its only tab does not. Stored bounds off every display are dropped.

## New tab page

- Login status and 5-hour usage.
- Recency is the time of a session's last message: the timestamp of the last `user` or
  `assistant` record of its transcript (`~/.claude/projects/*/<id>.jsonl`, read from the end).
  Not the file's modification time: Claude Code appends bookkeeping records (cost totals, tool
  latches) whenever a process for the session exits. Sessions without a message are left out, and
  so are sessions deleted between listing them and reading their file.
- *New conversation*: recent projects (Kumi Code's own recents, then the folders of other Claude
  Code sessions by their last message; existing folders only, not under Kumi Code's scratch root
  or `~/Library/Application Support/`; at most 12), *Open folder…*, *No project* (a new folder
  `<userData>/scratch/scratch-YYYY-MM-DD-<6 hex>`, mode 0700, like Claude Code's desktop app).
- *Conversations*: Kumi Code's conversations (or, with the toggle, every Claude Code session on
  this machine), most recently active first, grouped by local calendar date: Today, Yesterday,
  Previous 7 days, Previous 30 days, then by month (with the year when it is not this one). Each
  row shows the time this week and the date before. Search over title, project and folder keeps
  the grouping. Rename; delete (with confirmation) stops the conversation's process and waits
  until it has exited (an error after 10 s), so it cannot write the file back, then removes the
  transcript with `deleteSession` and closes the conversation's tab.
  Opening a session from elsewhere adds it to Kumi Code's conversations.

## Code review

- A review links one `ReportFindings` call of a *reviewer* conversation to the *implementer*
  conversation that wrote the code. Its id is the tool use id. A conversation is the implementer
  of at most one review and the reviewer of at most one: starting a review replaces the reviews
  either conversation has the same role in. A conversation cannot review itself.
- Findings keep the reviewer's order (most severe first) as their rank, and the reviewer's fields:
  file, line, short summary (the title; the summary when absent), summary, failure scenario,
  category, verdict (`CONFIRMED`/`PLAUSIBLE`).
- A finding's status: `open` → (sent) `implementing` → the implementer answers `fixed` or
  `pushed_back` → (sent at once) `verifying` → the reviewer accepts (`resolved` after a fix,
  `withdrawn` after a push-back) or reopens (`reopened` → sent back to the implementer). `closed`:
  the user closed it, from any status; reopening returns it to that status. Resolved, withdrawn
  and closed findings are settled.
- The user picks any finding and sends it to the implementer (open and reopened findings), with
  an optional note. The implementer's answer goes to the reviewer as soon as it is given, from
  the tool call; the user sends a fixed or pushed-back finding only when that failed or when
  they reopen one they closed in that state. A finding is with its agent from the moment it is
  sent: one whose message could not be delivered, whose agent ended a turn (running →
  anything else) without answering, or that was with an agent when Kumi Code last quit, is
  *stalled* and can be sent again. Sending to a
  conversation no tab shows opens it in a new tab after the active one (for the implementer's
  answer: after the implementer's tab).
- A relayed message is a user message: `<code-review>`, one line of JSON (`RelayMessage`: the
  finding, the other agent's latest answer, the user's note), `</code-review>`, then instructions.
  The implementer is told the reviewer has a fresh context and can be wrong, to check the claim,
  fix it or push back, that the user's note outranks both agents, and to answer only when the
  code is final, since the reviewer checks it at once. The reviewer is told the
  implementer has context it lacks, to verify a fix or weigh a push-back, not to reopen only to
  restate the finding, and not to change the code. The transcript shows these messages, live and
  stored, as relay cards.
- The agents answer with tools of Kumi Code's MCP server `review` (see Next step):
  `respond_to_finding({ finding, outcome: fixed | no_change_needed, reply })` for the implementer,
  `resolve_finding({ finding, verdict: accept | reopen, reply })` for the reviewer, who may also
  reopen a finding it settled (resolved or withdrawn): it goes back to the implementer, say to undo
  a fix for a finding that was wrong, which the implementer is told to answer as needing no change.
  Every
  conversation has both, always loaded; a call
  from a conversation that is not that review's implementer or reviewer, or about a finding that
  is not waiting on that agent, is a tool error, and one about a finding the user closed says so.
- UI: a `ReportFindings` call shows as a findings card (ranked rows that expand to details, the
  review's status per finding, and *Start review loop…*, which picks the implementer among Kumi
  Code's conversations, this folder's first). A conversation in a review shows the review panel
  beside the transcript (the dock, see Browser): every finding with its status, *Close* / *Reopen* per row, and the
  current finding (the one picked, else the first that can be sent) with its thread (each entry
  headed by its speaker, colored by role), a note field and the send button (⌘↵). Sending a finding picks it, and a picked finding stays the current one, settled or not, until
  the user picks another. *Reviewer* /
  *Implementer* switches to the other conversation; *End* removes the review.
- The reviewer can say at any time what became of its findings, as Claude Code's agents do: by
  calling `ReportFindings` again with an `outcome` on findings. Kumi Code sees the call finish
  (`onToolDone`) and, when it comes from a review's reviewer and is not the call the review came
  from, matches each finding to the review's (same file and summary, else file and title, else
  file and line; each once) and applies its outcome in any status but closed: `fixed` → resolved,
  `no_change_needed` and `skipped` → withdrawn, each with a thread entry ("Reviewer · withdrew it").
  The reviewer's relayed instructions and `resolve_finding`'s description tell it so. The call's
  card shows as *Findings reported again*, each outcome with the finding it went to, and offers no
  new review.
- Deleting a conversation ends its reviews.

## Next step

- Every conversation gets Kumi Code's in-process MCP servers `ccd_turn`, `review` and `browser`,
  made for each Claude Code process and the same while it runs (Claude Code keeps a server it has
  by its name, so swapping one mid-session would not change its tools). The tools of `ccd_turn`
  and `review` are always loaded, so an agent has their schemas without a tool search, and are in
  `allowedTools`.
- Nothing an agent reads names Kumi Code: not the server or tool names, the relayed messages, the
  tool descriptions and results, the browser's instructions or the system prompt section (which
  says "the app"). An agent told that Kumi Code relayed something took Kumi Code for one more
  party in the work.
- `ccd_turn` serves `wrap_up`, so the agent sees `mcp__ccd_turn__wrap_up`: the Claude desktop app's
  tool that fills the next-step box at the end of a turn, with its name, input schema (`recap`;
  optional `ask`, `actions` of up to two buttons, `blocked`) and description. The description
  leaves out the desktop app's sentence about its `update_plan` tool, which Kumi Code does not
  have.
- A section appended to Claude Code's system prompt (`KUMI_INSTRUCTIONS`) says when to call it, as
  the desktop app's own instructions do: at the end of every turn that changed files, ran
  commands or did multi-step work, before the closing message. It also says that the app's one
  action is `commit`, which holds while the project is a git repository with uncommitted changes:
  the desktop app reports available actions in its `update_plan` results, which Kumi Code does not
  have.
- App actions: `commit` holds while `git status --porcelain` in the conversation's folder lists
  anything (checked when `wrap_up` is called); its button is *Commit* and a click sends "Commit the
  changes." for the agent to do. The schema's other actions are not actions Kumi Code has.
- The result tells the agent whether the box shows its question. It refuses (a tool error) a
  call without a recap, with an app action that does not hold right now or that Kumi Code does not
  have (saying which are available), with more than two buttons, with buttons but no `ask`, or
  with a button that starts with `/` or `!` (it would run as a command). Fields that run long get
  advice for the next call.
- The box: the last successful `wrap_up` call with an `ask` and no user message after it shows,
  below the transcript, as its recap, its question and its buttons in the agent's order, the first
  as the primary one. A click sends the button's `message` (a reply's label when it has none) as
  the user's message, which ends the box. A call without an `ask` draws no box. `wrap_up` calls do not show
  in the transcript unless they fail. A `blocked` call marks the conversation as waiting
  (`meta.waiting`): its tab shows the attention dot until the next message.

## Terminal

- Each open conversation may have a Terminal panel: tabs that each run the user's login shell
  (`$SHELL -l`, in a pseudo-terminal from `node-pty`, with the user's environment less Kumi Code's
  own `ELECTRON_*` and `KUMI_*` variables, and `TERM=xterm-256color`). The user types in them in
  the terminal pane; the agent runs commands in them, types and presses keys in any of them, and
  reads them. Shells end with their conversation's tab, or on quit.
- Each tab keeps its screen in a headless terminal (`@xterm/headless`, 5000 lines of scrollback),
  so the tools read it whether or not the pane shows it. Whether a command runs is whether the
  pseudo-terminal's foreground process is the shell. Tab ids count from "0" per conversation; the
  primary tab is the first one open. `node-pty` ships prebuilt binaries whose `spawn-helper` an
  install leaves without its execute bit; `postinstall` sets it.
- Tools: the `terminal` in-process MCP server copies the tool set of the Claude desktop app's
  Terminal panel, with its names (`mcp__terminal__…`), schemas (`_consent` included, and ignored)
  and descriptions: `read_terminal`, `list_terminal_tabs`, `open_terminal_tab`, `run_in_terminal`,
  `stop_terminal_tab`. One more tool is Kumi Code's own: `send_to_terminal`.
  - The screen the tools return (`read_terminal`, `send_to_terminal`): a line naming the tab, a
    bracketed note, and the tab's last lines. The note says when a full-screen program shows (the
    alternate screen, with its size), where the cursor is among the lines (the lines run at least
    to it), and that highlighted (reverse-video) text, as menus show the selected item, is between
    `⟦` and `⟧` (spaces alone are not marked; a highlight running to the line's end loses its
    trailing spaces).
  - `read_terminal` returns a tab's last lines (200 by default, at most 1000), after waiting for
    new output to arrive and settle when asked.
  - `run_in_terminal` opens a tab (in the conversation's folder, or a folder inside it), waits for
    the shell's startup files (output quiet for 400 ms), types the line and Enter, and does not
    show the pane. Before anything is typed it refuses lines `terminal-command.ts` refuses (more
    than one line, control or non-ASCII characters, a line the prompt would wait on, here-documents,
    history expansions and commands, `$_`, comments, prompt, history and startup parameters, shell
    hooks, traps) and lines the user's shell cannot parse (`$SHELL -n -c`), a subset of what its
    description lists.
  - `open_terminal_tab` opens a tab and shows the pane at it.
  - `stop_terminal_tab` sends Ctrl-C (or closes the tab) only for tabs the agent opened and the
    user has not typed in.
  - `send_to_terminal` {`tab_id`, `input`} types into any tab, one the user opened or typed in
    included (a shell they logged in to over SSH, a REPL, a full-screen program). `input` is an
    ordered list of steps, each exactly one of `text` (typed as given; control characters are
    refused, to be pressed as keys), `keys` (key names separated by spaces: Enter, Escape, Tab,
    Backspace, Delete, Space, arrows, Home, End, PageUp, PageDown, Insert, F1–F12 or one
    character, with ctrl, alt and shift joined by +; cmd is refused) and `wait_for_output_ms`
    (new output, then half a second of quiet, at most 60 s). Every step is checked before
    anything is sent. Keys are xterm's bytes; arrows, Home and End follow the application cursor
    keys mode the program set, read from the headless terminal once its output is parsed, and
    the keys of one step go 25 ms apart. Nothing is sent while the user typed in the tab within
    the last 2 s or another call types in it, and the steps stop when the user types. While it
    types, the tab is marked as the agent typing, and the pane switches to it unless the user is
    typing in the tab it shows. When the steps are done it waits for the program to redraw
    (300 ms without output after the last input, at most 2 s) and returns the screen, as many
    lines as the tab has rows.
- Permission: `read_terminal`, `list_terminal_tabs` and `stop_terminal_tab` are in `allowedTools`;
  `run_in_terminal`, `open_terminal_tab` and `send_to_terminal` go through the permission prompt,
  as Bash does, so the user approves the exact line, the folder, or the steps (shown one per
  line: type, press, wait).
- The pane (the dock's third kind; the header's terminal icon, 560 px by default, its width kept as
  `terminalPanelWidth`): tabs (a running dot, or a quicker accent dot while the agent types in it;
  close, new shell), and the active tab in xterm.js, with a *Claude is typing* badge over it
  (over, so the shell keeps its size) while the agent types in it. A
  tab starts from a snapshot of its screen (`@xterm/addon-serialize`) and continues with its
  output after it: output is numbered, sent only to windows that show the pane, and chunks the
  snapshot already holds are skipped. The shell takes the pane's size. A link
  `[title](#terminal/<tab_id>)` in the agent's text shows the pane at that tab. The system prompt
  section tells the agent that every tab is open to it through `send_to_terminal`, and asks it to
  link tabs that way.

## Code view

- Each conversation has a code view of its folder, left of the transcript: the side pane, under tabs
  for Explorer, Search and Source Control (level with the editor's tabs; each named while the names
  fit, else the inactive ones lose their names from the right, and the active one last), and the
  editor. The code toggle (`</>`), leftmost in the header (left of the title, above the view), opens
  and closes it; the first time, the view opens on Source Control when there are changes, else on
  Explorer; its badge counts the changes git sees in the folder's repository (`GitStatus.count`:
  staged, unstaged and untracked entries and conflicts, so a file both staged and changed counts
  twice, as in VS Code's badge), as does the Source Control tab. Widths are kept in `localStorage`,
  shared by a window's views: the view's (`codeViewWidth`; 60 % of the window by default, at least
  360 px; the transcript keeps 320 px) and the side pane's (`codeSideWidth`, 260 px); the graph's
  height as `codeGraphHeight`. ⌘B hides the side bar; a button in the editor's tab strip shows it
  again.
- Watching (`src/main/code.ts`): a folder is watched while a window shows a conversation in it
  (`watchFolder`, counted per renderer, released when its window closes). The repository's top
  folder (the folder itself outside one), and a git folder outside it, are watched recursively with
  `fs.watch`; changes in git's `objects/`, `logs/` and `*.lock` are ignored. Changes settle for 250 ms
  (at most 1 s after the first), then `git status --porcelain=v2 -z --branch --untracked-files=all`
  runs (one at a time, once more if files changed meanwhile), and the changed paths (null past 1000)
  and the status go to the folder's windows. Git runs with `GIT_OPTIONAL_LOCKS=0`, so reading the
  status never rewrites the index (which would wake the watcher), and `GIT_TERMINAL_PROMPT=0`. The
  repository's folder is reached from the conversation's (`rev-parse --show-cdup`), through its
  symlinks, so its paths match the explorer's. Each list of changes stops at 5000.
- Explorer: the folder's tree, a folder loaded when opened (folders first, in natural order; VS Code's
  `files.exclude` left out), git's letter and color on changed files (the working tree's over the
  index's), a dot and the color on folders holding changes (the most serious), and files git ignores
  dimmed (`git check-ignore`). Folders that change on disk are listed again. A click opens a file in
  a preview tab, a double click keeps it. New file and new folder (a name with slashes makes the
  folders on the way), rename (F2), delete to the Trash (⌘⌫, after confirming), reveal in Finder,
  copy path; arrow keys, Enter and Space. The active editor's file is revealed and selected
  (VS Code's `explorer.autoReveal`).
- Search (⇧⌘F, seeded with the editor's selection on one line): ripgrep, as in VS Code — the SDK's
  bundled Claude Code binary, which is ripgrep when started as `rg` (`argv0`) — with VS Code's
  defaults: hidden files in, symlinks followed, ignore files respected, `files.exclude` and
  `search.exclude` (`node_modules`, `bower_components`) out; match case, whole word, regular
  expression (`--engine=auto`); files to include and exclude (comma-separated globs; a plain name
  matches a file or folder anywhere). It searches 300 ms after typing; a new search kills the
  window's previous one in the folder. At most 10 000 matches; ripgrep's byte offsets become UTF-16
  columns. Results group by file; a match opens its file at it in a preview tab.
- Quick open (⌘P): the files ripgrep lists (`rg --files`, the same filters; at most 200 000; listed
  again after files change), ranked by a fuzzy score after VS Code's (characters in order; runs,
  starts of words and path segments, and the same case score; a match in the name beats one over
  the path; words separated by spaces each match; a query with a slash matches the path). Empty, it
  lists the files opened in this view, latest first. `name:line:column` goes there. `>` lists
  commands (⇧⌘P: save, close, the side panes, git's commands), `:` goes to a line of the active
  editor (⌃G), and a pick list (branches for *Checkout to…*) uses the same box.
- Source Control (⌃⇧G), after VS Code's, with pull and push where VS Code syncs: the branch, with
  buttons for the commits it is behind (↓, pulls) and ahead (↑, pushes) by, as of the last fetch;
  the commit message (⌘Enter commits) and the Commit button, whose menu has Commit (Amend) and
  Commit & Push. With nothing to commit the button says what it does instead: *Pull N commits* while
  the branch is behind (a push is refused until then), *Push N commits* while it is ahead, *Push
  <branch> to <remote>* for a branch without an upstream when there is a remote (origin, else the
  first; `GitStatus.remote`). Merge Changes, Staged Changes and Changes, each file with
  open-file, discard, stage or unstage buttons and a context menu; the groups' buttons act on all.
  Committing with nothing staged offers to stage everything first. Discarding asks first; tracked
  files go back to the index (`git checkout --`), untracked ones to the Trash. Unstaging is `git
  reset` (`git rm --cached` before the first commit), with a rename's old path. Pushing a branch
  without an upstream pushes it to that remote with `-u`. Pulling is `git pull`, so the user's git
  settings (`pull.rebase`) apply. The pane's menu: pull, push, fetch, amend, checkout to a branch,
  stage, unstage and discard all. Outside a repository it
  offers Initialize Repository. A command's failure shows its stderr in the pane, which opens for it.
- Graph (below the changes; its edge resizes it): the latest 100 commits of HEAD and its upstream
  (`git log --topo-order --decorate=full`), more on request, in lanes (`graph.ts`): a commit on the
  leftmost lane reaching it, its first parent continuing that lane unless a lane to its left already
  goes there, other parents branching off; VS Code's lane colors; HEAD as a ring, a merge hollow;
  local branches, remote ones and tags as badges; the author after the subject. Which commits are open,
  and how many the graph lists, last as long as the view. A commit opens to the
  files it changed against its first parent (`git diff-tree -M`), and a file to that diff.
- Editor: Monaco, loaded when a code view first opens, without language services: Shiki's TextMate
  grammars (its JavaScript regex engine, forgiving) tokenize each line into tokens named after
  Dark+'s colors and font styles, which the Monaco theme colors; the theme's surfaces come from the
  conversation's theme. Monaco's own language definitions give comments, brackets and indentation.
  A model is a file (`file:` URI) or a file at a revision (`git:` URI, read with `git cat-file`),
  shared by the window's tabs and disposed with the last one. A file opens as text, an image, or a
  notice (binary: a NUL byte in its first 8000 bytes; over 20 MB). Diffs ignore changes of leading and
  trailing whitespace and show inline when the editor is narrower than 900 px. A tab shows already
  at its place, never at the top or empty for a frame: as in VS Code, a diff's view model is computed
  (`createViewModel`, `waitForDiff`) before it replaces what shows, and is scrolled and drawn
  (`render(true)`) at once; the editor not shown stays laid out (transparent, behind, `inert`), and a
  closed tab's models are disposed only once another tab shows.
- Tabs, as VS Code's: preview tabs (italic) are replaced by the next file opened for a look and kept
  once edited or double-clicked; a new tab opens right of the active one; closing one shows the most
  recently active; ⌘W, middle click, and Close Others, to the Right, Saved and All. They reorder by
  dragging within the strip and never leave it. A tab shows its folder too when another tab has the
  same label. A change opens as a diff: an unstaged one the index
  against the working tree (whose side is editable, and shares the file's model), a staged one HEAD
  against the index, a commit's against its first parent; an added or deleted file as its one
  version; an untracked or conflicted file as the file. Opening a change (from Source Control, the
  graph or a blame) shows its diff at the first change, with the cursor there, also when its tab
  was open; switching back to a tab finds it where it was left, and a closed tab forgets its place.
- Gutter (VS Code's quick diff, `annotations.ts`, `changes.ts`): a file in the repository shown in
  a file tab (not a diff, which shows the changes itself) marks how its text, unsaved edits included, differs from its version in the index
  (so staging a change clears its mark): a green bar on added lines, a blue bar on modified ones, a
  red triangle where lines were deleted, in VS Code's Dark Modern colors, and the same in the overview
  ruler. A line diff (`diff`'s `diffLines`, trailing CRs and a missing last newline ignored) runs
  100 ms after an edit; past 5000 changed lines nothing is marked. The index's text is read again
  with every status the folder reports. A file the index does not have (untracked, ignored) is not
  marked.
- Blame (as GitLens's current line blame): the cursor's line ends with who last changed it, when
  (relative: *just now*, *3 minutes ago*, *yesterday*) and the commit's subject; *You* for commits
  whose author email is the repository's `user.email`, and *Uncommitted changes* for lines no commit
  has. Every editor is blamed as what it shows: a file's text, unsaved edits included, or the
  index's version as the file on top of HEAD (`git blame --porcelain --contents -`), and a
  revision's version (HEAD's, a commit's, its parent's) as of that revision (`git blame <rev>`);
  so file tabs, both sides of a diff and a commit's version of a file each have it. In a diff it
  shows on the side the user works in, the right one until the left is clicked. Blame runs 500 ms
  after an edit and when the file or HEAD changes; until then the annotation is hidden. Hovering it shows the author, the relative and full date, the whole commit message
  (`git log -1 --format=%B`, read once per commit) and the short hash. A file HEAD does not have is
  not blamed. The annotation itself is no link; in the hover, the short hash opens the file as its
  commit changed it (the tab the graph opens for it, against the commit's first parent) and shows
  the commit in Source Control's graph: the graph lists more history until it reaches the commit
  (twice as much each time, at most 6400 commits), opens it and brings the file, highlighted, into
  sight. For an uncommitted line *Open Changes* opens the file's unstaged changes, else its staged
  ones, and shows them in Source Control. The links
  run an editor command (`kumi.openBlamedChange`) that the hover's markdown is trusted to run, and
  no other.
- The side pane highlights the row whose tab shows, as VS Code does, and follows the tabs: the file
  in the explorer (revealed), the change in Source Control and the file under its commit in the
  graph whose diff it is, and the search result opened last while its file shows.
- Saving: an unsaved file's tab shows a dot; ⌘S saves it (⌥⌘S all), asking first when the file
  changed on disk since it was read. A file without unsaved changes follows the disk, by line edits,
  so its cursor and scroll stay; one gone from disk is struck through. Closing an editor tab, or the
  conversation's tab (its ×, a middle click, ⌘W), with unsaved files only it holds asks to save them.
- File references in the transcript (`filerefs.ts`), as Claude Code writes them, open in the code
  view: a markdown link whose href names a file (no scheme, `file:`, or a file name before a line,
  `README.md:12`), and inline code naming a file the folder has (a path with an extension, maybe a
  line: `src/foo.ts:42`; checked against quick open's file list, so ignored files are not linked).
  A path is relative to the conversation's folder or absolute; `:line`, `:line:column`, `:line-line`
  and `#L12C3` give the place. A click opens the file there in a preview tab, or shows a folder in
  the explorer, opened.
- Shortcuts while the conversation shows, in the capture phase: ⌘P, ⇧⌘P, ⇧⌘F, ⇧⌘E and ⌃⇧G, which
  open the view; in the view, ⌘S, ⌥⌘S, ⌘W (the active editor's tab: a key the renderer handles never
  reaches the menu's ⌘W), ⌘B (the side bar) and ⌃G.

## Browser

- Each open conversation may have a browser: tabs the agent drives with the browser tools and
  the user watches, and can use, in the browser pane. It is created on first use and closes
  with the conversation's tab (and on quit).
- A tab is an offscreen `BrowserWindow` that is never shown (`offscreen`, `backgroundThrottling:
  false`, 30 frames a second at most). It renders at its own viewport whether or not anyone
  looks, so the pane's size, whether the conversation's tab shows, and anything else on the
  screen change nothing the page sees. The DevTools protocol (`webContents.debugger`, attached
  once the tab has loaded `about:blank`) carries input, evaluation, emulation, dialogs and the
  network log; console messages come from `console-message`. Tabs share the persistent profile
  `persist:browser`, with Electron and Kumi Code left out of its user agent; downloads and
  permission requests (camera, location, …) are refused. A page's new windows open as tabs;
  JavaScript dialogs are accepted and logged as console messages.
- Viewport: width × height in CSS pixels at device scale 1 (default 1280 × 800), set by sizing the
  window. A width under 768 also emulates a phone (mobile metrics, an Android Chrome user agent,
  5 touch points); a color scheme emulates `prefers-color-scheme`. Both last across navigation.
- Tools: the `browser` in-process MCP server copies the tool set of the Claude desktop app's
  browser pane (`Claude_Browser`): `browser_batch`, `computer`, `find`, `form_input`,
  `get_page_text`, `javascript_tool`, `navigate`, `preview_list`, `preview_logs`, `preview_start`,
  `preview_stop`, `read_console_messages`, `read_network_requests`, `read_page`, `resize_window`,
  `tabs_close`, `tabs_context`, `tabs_create`, `tabs_select`, with the same parameters. Notes:
  - Without a `tabId` a tool acts on the active tab. `navigate` (with no tab open) and
    `preview_start` open one.
  - Screenshots are JPEG at page pixels scaled down to a frame of at most 1568 px on the long
    side, and further by `scale`; coordinates are in that frame, refs click the element's center
    (scrolled into view; visual viewport scale and offset applied).
  - `read_page`/`find` use a helper in an isolated world (`browser-page.ts`): an accessibility-style
    tree with `ref_N` for every element listed (text lines carry their parent's ref), hidden
    elements left out, open shadow roots included, iframes not. Refs last until navigation.
  - `javascript_tool` evaluates in the page's own world with REPL semantics.
  - `browser_batch` runs steps in order, stops at the first error, cannot nest, refuses
    `preview_start`, and refuses a step that would need the user's permission.
  - Network: the last 500 requests, secrets in URLs replaced with REDACTED; console: the last 1000
    messages.
- Permission: every browser tool is in `allowedTools` except `navigate`, `javascript_tool` and
  `preview_start`, which go through `canUseTool`. Kumi Code allows them without asking for
  local pages (`about:blank`, `localhost`, `127.0.0.1`, `[::1]`, `*.localhost`, `*.test`), for
  origins the user allowed in this conversation (by allowing such a call, or by opening the page
  in the pane), for `javascript_tool` on such a page, and for a `preview_start` name the user
  allowed before; anything else shows the permission card.
- Dev servers (`previews.ts`): a configuration of `<project>/.claude/launch.json` (`name`,
  `runtimeExecutable`, `runtimeArgs`, `port`, optional `url`, `cwd`, `env`) starts in a process
  group of its own; `preview_start` waits until its port takes connections (90 s at most, or an
  error with the output's tail if it exits), then opens it in the tab that has its origin, a
  blank tab or a new one. A configuration with a `url` and no command attaches. Starting a
  running one reuses it; starting one whose port something else answers on is an error. The last
  5000 output lines are kept. Servers are shared by the conversations of a project.
- `preview_stop` stops everything the server started, such as the JVM `mvn spring-boot:run`
  forks: the processes of its group and every descendant of its first process (`ps`), also those
  that left the group. It sends SIGTERM, waits for all of them to exit, sends SIGKILL to what
  still runs after 15 s, and reports which happened and whether the port is free. On quit
  (also on SIGTERM to Kumi Code) every server gets SIGTERM, without waiting.
- The pane: the dock, beside the transcript, shows the review panel or the browser. The header's
  *Review* button and its browser and terminal icons (labelled on hover, with a dot while the
  browser works or a command runs) toggle it; it opens by itself for a new review and for a
  browser's first tab when it is closed. Its left edge resizes it (drag, or ← / → when focused; a
  double-click restores the default: 340 px for the review, 560 px for the browser), between a
  minimum (280 / 320 px) and the window's width less 400 px. Widths are kept per kind in the
  renderer's `localStorage` (`reviewPanelWidth`, `browserPanelWidth`), shared by a window's panes.
- The browser pane: browser tabs (select, close, new), back / forward / reload, the URL field
  (opening a page there also allows its origin for the agent), the viewport (presets Desktop,
  Laptop 1440 × 900, Tablet, Mobile; width and height; color scheme) and DevTools for the tab. While
  a tool runs it shows what the tool does (its `action_summary`, or the tool). The page is a canvas
  drawn from JPEG frames of the active tab, which the main process sends only to windows that
  show the pane (`watchBrowser`), coalesced to 30 a second, and after viewport changes; it scales
  to fit. The user's mouse (with click counts), wheel and keys go back as DevTools protocol input
  in page pixels; ⌘ shortcuts for select all, copy, cut, paste, undo and redo become editing
  commands.

## State

`<userData>/state.json` (`~/Library/Application Support/Kumi Code/`, or `KUMI_USER_DATA`), mode
0600, written atomically 300 ms after a change and on quit: `{ version: 2, windows, conversations:
{ [id]: { cwd, scratch, createdAt, model, effort, permissionMode, forkedFrom?, theme? } }, recents, reviews: { [id]:
Review }, lastPicked?: { model?, effort?, permissionMode? }, showUnsent? }`. Another version is an error. Transcripts live where Claude Code keeps them, under `~/.claude/projects/`.

## Not yet

Packaging (and with it a login-shell `PATH` for apps started from Finder), @-file mentions, rewind,
settings and MCP screens, worktrees, notifications, light theme, non-Anthropic models. For code
review: relaying without a click per step, starting a reviewer from the implementer, and review
rounds after the fixes. For the browser: tabs restored after a restart, iframes in `read_page`, file
uploads and downloads. For the terminal: tabs restored after a restart, and terminal snippets
attached to messages. For the code view: staging or reverting selected lines, replace in files,
language services (go to definition, IntelliSense, diagnostics), a merge editor, image diffs, the
diff of a gutter mark in place, editor tabs restored after a restart, and saving before the window
closes or the app quits.
