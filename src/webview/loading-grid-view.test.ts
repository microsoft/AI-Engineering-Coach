/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * @vitest-environment jsdom
 *
 * Characterization tests for the loading-screen workspace grid view. These pin the observable DOM
 * behavior (cell count, data-slot wiring, done-state flipping, empty-plan hiding) so the extraction
 * from app.ts is provably behavior-preserving.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderWorkspaceGrid, updateWorkspaceCell, layoutWorkspaceGrid, disposeWorkspaceGrid } from './loading-grid-view';
import { computeGridDimensions } from './loading-grid-model';

function planKey(order: number, workspaceKey: string, size: number): string {
  return JSON.stringify({ order, date: `2026-01-0${order + 1}`, wsId: `WS ${workspaceKey}`, workspaceKey, size });
}

beforeEach(() => {
  document.body.innerHTML = '<div id="loading-tile-bg"></div>';
  // jsdom does not implement requestAnimationFrame deterministically; run callbacks synchronously.
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 0; }) as typeof requestAnimationFrame;
});

describe('renderWorkspaceGrid', () => {
  it('hides the container when the plan is empty', () => {
    renderWorkspaceGrid([]);
    const container = document.getElementById('loading-tile-bg')!;
    expect(container.style.display).toBe('none');
  });

  it('is a no-op when the host element is absent', () => {
    document.body.innerHTML = '';
    expect(() => renderWorkspaceGrid([planKey(0, 'a', 1024)])).not.toThrow();
  });

  it('paints one pending cell per planned workspace, wired by data-slot', () => {
    renderWorkspaceGrid([planKey(0, 'a', 2048), planKey(1, 'a', 4096), planKey(2, 'b', 1024)]);
    const container = document.getElementById('loading-tile-bg')!;
    const cells = container.querySelectorAll('.cal-workspace-cell');
    expect(cells.length).toBe(3);
    expect(container.style.display).toBe('');
    expect(document.querySelector('[data-slot="0"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="2"]')).not.toBeNull();
    cells.forEach(c => expect(c.classList.contains('cal-workspace-pending')).toBe(true));
  });
});

describe('updateWorkspaceCell', () => {
  beforeEach(() => {
    renderWorkspaceGrid([planKey(0, 'a', 2048), planKey(1, 'a', 4096), planKey(2, 'b', 1024)]);
  });

  it('flips every slot of a finished workspace to the done state', () => {
    updateWorkspaceCell('a', 'done detail');
    const done = document.querySelectorAll('.cal-workspace-done');
    expect(done.length).toBe(2);
    done.forEach(c => expect((c as HTMLElement).title).toBe('done detail'));
    // The other workspace stays pending.
    expect(document.querySelectorAll('.cal-workspace-pending').length).toBe(1);
  });

  it('is idempotent and ignores unknown workspace keys', () => {
    updateWorkspaceCell('a');
    updateWorkspaceCell('a');
    updateWorkspaceCell('does-not-exist');
    expect(document.querySelectorAll('.cal-workspace-done').length).toBe(2);
  });

  it('resolves sparse, unsorted slot numbers without scanning the document', () => {
    renderWorkspaceGrid([planKey(100, 'a', 10), planKey(20, 'b', 10), planKey(50, 'a', 10)]);
    const query = vi.spyOn(document, 'querySelector');
    updateWorkspaceCell('a', 'Finished A');
    expect(query).not.toHaveBeenCalled();
    query.mockRestore();
    expect([...document.querySelectorAll('.cal-workspace-done')].map(cell => cell.getAttribute('data-slot'))).toEqual(['50', '100']);
    expect(document.querySelector<HTMLElement>('[data-slot="100"]')?.title).toBe('Finished A');
  });

  it('completes a large plan with no per-tile selector searches', () => {
    const count = 2000;
    renderWorkspaceGrid(Array.from({ length: count }, (_, order) => planKey(order, `ws-${order}`, 10)));
    const query = vi.spyOn(document, 'querySelector');
    for (let index = 0; index < count; index++) updateWorkspaceCell(`ws-${index}`);
    expect(query).not.toHaveBeenCalled();
    query.mockRestore();
    expect(document.querySelectorAll('.cal-workspace-done')).toHaveLength(count);
  });

  it('does not keep completion state after the grid has been replaced', () => {
    document.body.innerHTML = '<div id="loading-tile-bg"></div>';
    updateWorkspaceCell('a');
    renderWorkspaceGrid([planKey(0, 'a', 10)]);
    updateWorkspaceCell('a');
    expect(document.querySelectorAll('.cal-workspace-done')).toHaveLength(1);
  });
});

describe('layoutWorkspaceGrid', () => {
  it('does not throw when the grid is absent', () => {
    document.body.innerHTML = '<div id="loading-tile-bg"></div>';
    expect(() => layoutWorkspaceGrid()).not.toThrow();
  });
});

/** A ResizeObserver stand-in that lets the tests fire the callback by hand. */
class FakeResizeObserver implements ResizeObserver {
  static instances: FakeResizeObserver[] = [];
  readonly observed = new Set<Element>();
  disconnected = false;
  constructor(private readonly callback: ResizeObserverCallback) { FakeResizeObserver.instances.push(this); }
  observe(el: Element): void { this.observed.add(el); }
  unobserve(el: Element): void { this.observed.delete(el); }
  disconnect(): void { this.observed.clear(); this.disconnected = true; }
  fire(): void { this.callback([], this); }
}

function sizeContainer(width: number, height: number): void {
  const container = document.getElementById('loading-tile-bg')!;
  Object.defineProperty(container, 'clientWidth', { configurable: true, value: width });
  Object.defineProperty(container, 'clientHeight', { configurable: true, value: height });
}
const gridCols = () => document.getElementById('loading-bg-grid')!.style.getPropertyValue('--bg-cols');
const largePlan = Array.from({ length: 600 }, (_, order) => planKey(order, `ws-${order}`, 10));

describe('container resizes', () => {
  beforeEach(() => {
    FakeResizeObserver.instances = [];
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    disposeWorkspaceGrid();
  });
  afterEach(() => {
    disposeWorkspaceGrid();
    vi.unstubAllGlobals();
  });

  it('re-lays the grid out when its container widens without a window resize', () => {
    // The sidebar animates its width as loading mode starts, so the tile field widens after the
    // first layout while the window keeps its size.
    sizeContainer(800, 900);
    renderWorkspaceGrid(largePlan);
    const narrowCols = gridCols();
    sizeContainer(1900, 900);
    for (const observer of FakeResizeObserver.instances) observer.fire();
    expect(Number(gridCols())).toBeGreaterThan(Number(narrowCols));
    expect(gridCols()).toBe(String(computeGridDimensions(largePlan.length, 1900, 900)!.cols));
  });

  it('watches a replacement container and stops watching once disposed', () => {
    sizeContainer(800, 900);
    renderWorkspaceGrid(largePlan);
    const first = document.getElementById('loading-tile-bg')!;
    document.body.innerHTML = '<div id="loading-tile-bg"></div>';
    sizeContainer(800, 900);
    renderWorkspaceGrid(largePlan);
    const second = document.getElementById('loading-tile-bg')!;
    const [observer] = FakeResizeObserver.instances;
    expect(FakeResizeObserver.instances).toHaveLength(1);
    expect([...observer.observed]).toEqual([second]);
    expect(observer.observed.has(first)).toBe(false);
    disposeWorkspaceGrid();
    expect(observer.disconnected).toBe(true);
  });
});

describe('frontier tile', () => {
  const nowSlots = () => [...document.querySelectorAll('.cal-workspace-now')].map(cell => cell.getAttribute('data-slot'));

  it('highlights the first pending tile in plan order and moves it as tiles are read', () => {
    renderWorkspaceGrid([planKey(0, 'a', 10), planKey(1, 'b', 10), planKey(2, 'c', 10), planKey(3, 'a', 10)]);
    expect(nowSlots()).toEqual(['0']);
    updateWorkspaceCell('b');
    expect(nowSlots()).toEqual(['0']);
    updateWorkspaceCell('a');
    expect(nowSlots()).toEqual(['2']);
    updateWorkspaceCell('c');
    expect(nowSlots()).toEqual([]);
  });

  it('fades tiles in instead of the old scale pop', () => {
    renderWorkspaceGrid([planKey(0, 'a', 10)]);
    updateWorkspaceCell('a');
    expect(document.querySelector('.cal-pop')).toBeNull();
  });
});
