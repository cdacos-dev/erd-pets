<script>
  import { Handle, Position } from '@xyflow/svelte';
  import TableNodeHeader from './TableNodeHeader.svelte';

  let { data } = $props();

  // Views have no keys: their columns take no part in relationship editing
  let isView = $derived(data.kind === 'view' || data.kind === 'materialized_view');

  // Layout constants (must match CSS)
  const HEADER_HEIGHT = 29; // 6px padding * 2 + ~17px text
  const COLUMNS_TOP_PADDING = 4;
  const COLUMN_HEIGHT = 22; // 3px padding * 2 + ~16px text

  /**
   * Calculate vertical offset for a column handle.
   * @param {number} index - Column index (0-based)
   * @returns {number} - Pixel offset from top of node
   */
  function getColumnTop(index) {
    return HEADER_HEIGHT + COLUMNS_TOP_PADDING + index * COLUMN_HEIGHT + COLUMN_HEIGHT / 2;
  }

  /**
   * Calculate vertical offset for center handles (used for arrows).
   * @returns {number} - Pixel offset from top of node (center of table body)
   */
  function getCenterTop() {
    const columnsHeight = data.columns.length * COLUMN_HEIGHT;
    return HEADER_HEIGHT + COLUMNS_TOP_PADDING + columnsHeight / 2;
  }
</script>

<!-- Per-column handles on left and right edges -->
{#each data.columns as column, index}
  <Handle
    id="left-{column.name}-source"
    type="source"
    position={Position.Left}
    style="top: {getColumnTop(index)}px"
  />
  <Handle
    id="left-{column.name}-target"
    type="target"
    position={Position.Left}
    style="top: {getColumnTop(index)}px"
  />
  <Handle
    id="right-{column.name}-source"
    type="source"
    position={Position.Right}
    style="top: {getColumnTop(index)}px"
  />
  <Handle
    id="right-{column.name}-target"
    type="target"
    position={Position.Right}
    style="top: {getColumnTop(index)}px"
  />
{/each}

<!-- Center handles for arrow connections -->
<Handle
  id="left-center-source"
  type="source"
  position={Position.Left}
  style="top: {getCenterTop()}px"
/>
<Handle
  id="left-center-target"
  type="target"
  position={Position.Left}
  style="top: {getCenterTop()}px"
/>
<Handle
  id="right-center-source"
  type="source"
  position={Position.Right}
  style="top: {getCenterTop()}px"
/>
<Handle
  id="right-center-target"
  type="target"
  position={Position.Right}
  style="top: {getCenterTop()}px"
/>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="table-node"
  class:view-node={isView}
  class:arrow-linking-target={data.isArrowLinking}
  onclick={(e) => {
    if (data.isArrowLinking) {
      e.stopPropagation();
      data.onTableClick?.(data.label);
    }
  }}
>
  <TableNodeHeader label={data.label} kind={data.kind} color={data.color} />
  <div class="table-columns">
    {#each data.columns as column}
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="column"
        class:linking-target={data.isLinking && !isView}
        oncontextmenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (isView) return;
          data.onColumnContextMenu?.(e, data.label, column.name, column.isPrimaryKey);
        }}
        onclick={(e) => {
          if (data.isLinking && !isView) {
            e.stopPropagation();
            data.onColumnClick?.(data.label, column.name);
          }
        }}
      >
        <span class="column-name">
          {#if column.isPrimaryKey}<span class="pk">PK</span>{/if}
          {#if column.isForeignKey}<span class="fk">FK</span>{/if}
          {column.name}
        </span>
        <span class="column-type">{column.type}</span>
      </div>
    {/each}
  </div>
</div>

<style>
  :global(.svelte-flow .svelte-flow__handle) {
    opacity: 0;
    pointer-events: none;
  }

  .table-node {
    background: var(--color-surface);
    border: 2px solid var(--color-table-border);
    border-radius: 4px;
    min-width: 150px;
    font-size: var(--font-size-sm);
    box-shadow: var(--shadow-sm);
  }

  .table-node.view-node {
    border-style: dashed;
  }

  .table-columns {
    padding: 4px 0;
  }

  .column {
    display: flex;
    justify-content: space-between;
    padding: 3px 10px;
    gap: 12px;
  }

  .column:hover {
    background: var(--color-surface-hover);
  }

  .column.linking-target {
    cursor: crosshair;
  }

  .column.linking-target:hover {
    background: var(--color-primary);
    color: white;
  }

  .column.linking-target:hover .column-name,
  .column.linking-target:hover .column-type {
    color: white;
  }

  .column-name {
    color: var(--color-text-primary);
  }

  .column-type {
    color: var(--color-text-secondary);
  }

  .pk, .fk {
    font-size: var(--font-size-xs);
    font-weight: 600;
    padding: 1px 3px;
    border-radius: 2px;
    margin-right: 4px;
  }

  .pk {
    background: var(--color-pk-bg);
    color: var(--color-pk-text);
  }

  .fk {
    background: var(--color-fk-bg);
    color: var(--color-fk-text);
  }

  .table-node.arrow-linking-target {
    cursor: crosshair;
  }

  .table-node.arrow-linking-target:hover {
    border-color: var(--color-primary);
    box-shadow: 0 0 0 2px var(--color-primary);
  }
</style>
