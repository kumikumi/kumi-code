<!-- What went into the model's context between two messages, besides them: one collapsed row, like thinking, that names what it holds. With the View menu's switch on, also the entries of Claude Code's session file that were not sent. -->
<script lang="ts">
  import type { TranscriptEntry } from '@shared/types'
  import ContextEntry from './ContextEntry.svelte'
  import { app } from './state.svelte'

  let { entries, compacted, conversationId }: { entries: TranscriptEntry[]; compacted: boolean; conversationId: string } = $props()

  /** How many entries the collapsed row names before counting the rest. */
  const NAMED = 4
  /** A long conversation has tens of thousands of entries before its last compaction. */
  const PAGE = 200

  let open = $state(false)
  let limit = $state(PAGE)

  const showUnsent = $derived(app.window?.showUnsent === true)
  const sent = $derived(compacted ? [] : entries.filter((e) => e.context !== null))
  const shown = $derived(showUnsent ? entries : sent)
  const unsent = $derived(shown.length - sent.length)

  function names(all: (string | null)[]): string {
    const distinct = [...new Set(all)]
    return distinct.length > NAMED ? `${distinct.slice(0, NAMED).join(', ')}, +${distinct.length - NAMED} more` : distinct.join(', ')
  }
</script>

{#if shown.length > 0}
  <div class="item context-entries">
    <button class="thinking-toggle" aria-expanded={open} onclick={() => (open = !open)}>
      <span class="caret">{open ? '▾' : '▸'}</span>
      {#if compacted}
        From before the last compaction <span class="context-summary">{entries.length.toLocaleString()} entries the model no longer has</span>
      {:else if sent.length > 0}
        Added to context <span class="context-summary">{names(sent.map((e) => e.context))}{unsent > 0 ? ` · ${unsent} not sent` : ''}</span>
      {:else}
        Not sent to the model <span class="context-summary">{names(shown.map((e) => e.type))}</span>
      {/if}
    </button>
    {#if open}
      <div class="context-list">
        {#each shown.slice(0, limit) as entry (entry.at)}<ContextEntry {entry} {conversationId} />{/each}
        {#if shown.length > limit}<button class="ghost small" onclick={() => (limit += PAGE)}>Show {Math.min(PAGE, shown.length - limit)} more</button>{/if}
      </div>
    {/if}
  </div>
{/if}
