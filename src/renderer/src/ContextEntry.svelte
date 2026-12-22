<!-- An entry of Claude Code's session file: opened, it shows the text the model got from it, or, when that is nothing or on request, the entry as it is in the file. -->
<script lang="ts">
  import type { EntryContent, TranscriptEntry } from '@shared/types'
  import { api, app } from './state.svelte'
  import { cutString, errorMessage, formatValue, longestString } from './util'

  let { entry, conversationId, label = entry.context ?? entry.type }: { entry: TranscriptEntry; conversationId: string; label?: string } = $props()

  /** Longer strings are cut until the entry is shown whole: some hold whole images as base64. */
  const CUT = 20_000

  let open = $state(false)
  let content = $state.raw<EntryContent | null>(null)
  let error = $state<string | null>(null)
  let rawPicked = $state(false)
  let whole = $state(false)

  const raw = $derived(content !== null && (content.text === null || (rawPicked && app.window?.showUnsent === true)))
  const text = $derived.by(() => {
    if (!content) return ''
    const max = whole ? Infinity : CUT
    return raw ? formatValue(content.raw, max) : cutString(content.text ?? '', max)
  })
  const cut = $derived(content !== null && !whole && (raw ? longestString(content.raw) : (content.text?.length ?? 0)) > CUT)

  function toggle(): void {
    open = !open
    if (!open || content) return
    error = null
    api.readEntry(conversationId, entry).then(
      (read) => (content = read),
      (err: unknown) => (error = errorMessage(err)),
    )
  }
</script>

<div class={['context-entry', entry.context === null && 'unsent']}>
  <button class="context-entry-head" aria-expanded={open} onclick={toggle}>
    <span class="caret">{open ? '▾' : '▸'}</span>{label}
    {#if entry.context === null}<span class="context-unsent">not sent</span>{/if}
  </button>
  {#if open}
    {#if error}<div class="notice error">{error}</div>{/if}
    {#if content}
      <pre class="context-entry-text">{text}</pre>
      <div class="context-entry-actions">
        {#if cut}<button class="ghost small" onclick={() => (whole = true)}>Show all of it</button>{/if}
        {#if app.window?.showUnsent && content.text !== null}
          <button class="ghost small" onclick={() => (rawPicked = !rawPicked)}>{raw ? 'Show the text sent' : `Show the file’s entry (${entry.type})`}</button>
        {/if}
      </div>
    {/if}
  {/if}
</div>
