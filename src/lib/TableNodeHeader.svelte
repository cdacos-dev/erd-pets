<script>
  /**
   * Header of a table or view node: its name, and a badge for views.
   * Its height must stay in step with HEADER_HEIGHT in TableNode.svelte.
   * @type {{
   *   label: string,
   *   kind?: import('./parser/types.js').RelationKind,
   *   color?: string
   * }}
   */
  let { label, kind = 'table', color } = $props();

  let headerStyle = $derived(color ? `background-color: ${color};` : '');
  let badge = $derived(kind === 'materialized_view' ? 'MAT VIEW' : kind === 'view' ? 'VIEW' : '');
</script>

<div class="table-header" style={headerStyle}>
  <span class="label">{label}</span>
  {#if badge}
    <span class="kind-badge" title={kind === 'materialized_view' ? 'Materialized view' : 'View'}>{badge}</span>
  {/if}
</div>

<style>
  .table-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    background: var(--color-table-header-bg);
    color: var(--color-table-header-text);
    padding: 6px 10px;
    font-weight: 600;
    border-radius: 2px 2px 0 0;
  }

  .kind-badge {
    flex-shrink: 0;
    /* Overhang the padding rather than grow the header: column handles assume its height */
    margin-block: -4px;
    font-size: var(--font-size-xs);
    font-weight: 600;
    line-height: 1;
    letter-spacing: 0.04em;
    padding: 2px 4px;
    border: 1px solid currentColor;
    border-radius: 3px;
    opacity: 0.85;
  }
</style>
