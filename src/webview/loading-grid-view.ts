/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Loading-screen workspace background grid: a self-contained UI widget that paints one tile per
 * planned workspace, sizes the grid to its container (and re-sizes it whenever that container
 * changes size), and flips tiles to "done" as each workspace finishes parsing. Owns its own
 * render state; app.ts drives it via the exported entry points. The pure layout/intensity math
 * lives in ./loading-grid-model so it can be unit-tested. */

import { html, render } from './render';
import {
  percentile,
  sessionIntensityLevel,
  sessionTileOpacity,
  parseWorkspacePlanKey,
  computeGridDimensions,
} from './loading-grid-model';

let workspacePlan: string[] = [];
let workspaceDone = new Set<string>();
let workspaceRendered = false;
let workspaceSlotIndex = new Map<number, number>();
let loadingGridResizeBound = false;
/** Watches the tile field itself: its width also changes without a window resize, for example
 *  while the sidebar animates its width as loading mode starts or ends. */
let containerObserver: ResizeObserver | null = null;
let observedContainer: Element | null = null;
let layoutFrame = 0;
let workspaceGroupSlots = new Map<string, number[]>();
/** Done flag per grid position, and the first position still pending (the "now" tile). */
let positionDone = new Uint8Array(0);
let frontier = 0;

export function layoutWorkspaceGrid(): void {
  const container = document.getElementById('loading-tile-bg');
  const grid = document.getElementById('loading-bg-grid');
  if (!container || !grid) return;

  const dims = computeGridDimensions(workspacePlan.length, container.clientWidth, container.clientHeight);
  if (!dims) return;

  grid.style.setProperty('--bg-rows', String(dims.rows));
  grid.style.setProperty('--bg-cols', String(dims.cols));
  grid.style.setProperty('--bg-cell', `${dims.size}px`);
}

export function renderWorkspaceGrid(plan: string[]): void {
  workspacePlan = plan;
  workspaceDone = new Set();
  workspaceRendered = true;
  workspaceSlotIndex = new Map();
  workspaceGroupSlots = new Map();

  const container = document.getElementById('loading-tile-bg');
  if (!container) return;
  if (plan.length === 0) { container.style.display = 'none'; return; }

  const items = plan.map((key, index) => parseWorkspacePlanKey(key, index))
    .sort((a, b) => a.order - b.order);
  const sizes = items.map(item => item.size).filter(size => size > 0);
  const intensityBreakpoints = {
    q25: percentile(sizes, 0.25),
    q50: percentile(sizes, 0.5),
    q75: percentile(sizes, 0.75),
  };

  for (const [index, item] of items.entries()) {
    workspaceSlotIndex.set(item.order, index);
    const existingSlots = workspaceGroupSlots.get(item.workspaceKey) ?? [];
    existingSlots.push(item.order);
    workspaceGroupSlots.set(item.workspaceKey, existingSlots);
  }

  const gridCells = items.map((item, index) => {
    const level = sessionIntensityLevel(item.size, intensityBreakpoints);
    const titleParts = [item.date ? item.date : '', item.workspace, item.size > 0 ? `${Math.round(item.size / 1024)} KB session` : 'session'];
    const cls = `cal-cell cal-workspace-cell cal-workspace-pending${index === 0 ? ' cal-workspace-now' : ''}`;
    return html`<div class=${cls} data-slot=${item.order} title=${titleParts.filter(Boolean).join(' \u2014 ')} style=${`--done-opacity:${sessionTileOpacity(level)};`}></div>`;
  });
  positionDone = new Uint8Array(items.length);
  frontier = 0;
  render(html`<div class="loading-bg-grid" id="loading-bg-grid" aria-hidden="true">${gridCells}</div>`, container);
  container.style.display = '';

  scheduleGridLayout();
  observeContainer(container);
}

/** Lay the grid out on the next frame; several size changes in one frame cost one layout. */
function scheduleGridLayout(): void {
  if (layoutFrame) return;
  layoutFrame = requestAnimationFrame(() => {
    layoutFrame = 0;
    layoutWorkspaceGrid();
  });
}

function observeContainer(container: HTMLElement): void {
  if (typeof ResizeObserver === 'undefined') {
    if (!loadingGridResizeBound) {
      window.addEventListener('resize', scheduleGridLayout);
      loadingGridResizeBound = true;
    }
    return;
  }
  if (observedContainer === container) return;
  containerObserver ??= new ResizeObserver(() => scheduleGridLayout());
  if (observedContainer) containerObserver.unobserve(observedContainer);
  containerObserver.observe(container);
  observedContainer = container;
}

/** Stop watching the tile field (the dashboard replaced the loading screen). */
export function disposeWorkspaceGrid(): void {
  containerObserver?.disconnect();
  containerObserver = null;
  observedContainer = null;
  if (layoutFrame) cancelAnimationFrame(layoutFrame);
  layoutFrame = 0;
}

export function updateWorkspaceCell(workspaceKey: string, detail?: string): void {
  if (!workspaceRendered || workspaceDone.has(workspaceKey)) return;
  const slots = workspaceGroupSlots.get(workspaceKey);
  if (!slots || slots.length === 0) return;
  const grid = document.getElementById('loading-bg-grid');
  if (!grid) return;
  workspaceDone.add(workspaceKey);

  for (const slotIdx of slots) {
    const index = workspaceSlotIndex.get(slotIdx);
    const cell = index === undefined ? null : grid.children.item(index);
    if (!(cell instanceof HTMLElement) || index === undefined) continue;
    cell.className = 'cal-cell cal-workspace-cell cal-workspace-done';
    positionDone[index] = 1;
    if (detail) cell.title = detail;
  }
  advanceFrontier(grid);
}

/** Move the highlighted "now" tile to the first position that is still pending. */
function advanceFrontier(grid: HTMLElement): void {
  if (frontier >= positionDone.length || !positionDone[frontier]) return;
  while (frontier < positionDone.length && positionDone[frontier]) frontier++;
  const next = grid.children.item(frontier);
  if (next instanceof HTMLElement) next.classList.add('cal-workspace-now');
}
