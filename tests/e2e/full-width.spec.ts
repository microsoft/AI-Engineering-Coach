import { test, expect, Page } from '@playwright/test';
import { harnessUrl } from './harness-url';

/* The dashboard fills its editor tab or canvas: the loading screen's tile field is full-bleed and
 * every page's content reaches the right padding, with nothing scrolling sideways at 560 px. */

/** Content padding plus a little slack for the vertical scrollbar. */
const RIGHT_SLACK_PX = 40;
/** The sidebar's CSS width outside loading mode. */
const SIDEBAR_PX = 220;

const PAGES: { page: string; tab?: string; name: string }[] = [
  { page: 'dashboard', name: 'Dashboard' },
  { page: 'timeline', name: 'Timeline' },
  { page: 'output', name: 'Output' },
  { page: 'patterns', name: 'Patterns' },
  { page: 'curiosity', name: 'Curiosity' },
  { page: 'github-app', name: 'GitHub App productivity' },
  { page: 'github-app-issue-credits', name: 'Issue credits' },
  { page: 'anti-patterns', name: 'Anti-Patterns' },
  { page: 'skills', name: 'Skill Finder' },
  { page: 'config-health', name: 'Context Health' },
  { page: 'config-health', tab: '#ctxSubTabMgmt', name: 'Context Management' },
  { page: 'config-health', tab: '#ctxSubTabCache', name: 'Prompt Cache' },
  { page: 'config-health', tab: '#ctxSubTabTokenTypes', name: 'Token Types' },
  { page: 'level-up', tab: '[data-lab-tab="learning"]', name: 'Learning' },
  { page: 'level-up', tab: '[data-lab-tab="achievements"]', name: 'Achievements' },
  { page: 'level-up', tab: '[data-lab-tab="sdlc"]', name: 'SDLC' },
];

async function waitForSettledPage(page: Page): Promise<void> {
  await page.waitForFunction((sidebarPx) => {
    const content = document.getElementById('content');
    const sidebar = document.getElementById('sidebar');
    // The router's placeholder, an error boundary or the loading screen: the page hasn't drawn yet.
    if (!content || !sidebar || content.querySelector(':scope > .loading-screen, .error-boundary')) return false;
    if (content.innerHTML.length < 200) return false;
    // The sidebar animates its width when loading mode ends; wait for it to finish.
    return sidebar.getBoundingClientRect().width === sidebarPx;
  }, SIDEBAR_PX, { polling: 'raf', timeout: 10_000 });
}

async function openPage(page: Page, spec: { page: string; tab?: string }): Promise<void> {
  // Dispatched, not clicked: below 700 px Curiosity moves the sidebar behind a toggle.
  await page.locator(`#sidebar [data-page="${spec.page}"]`).first().dispatchEvent('click');
  await waitForSettledPage(page);
  if (spec.tab) {
    await page.locator(`#content ${spec.tab}`).first().click();
    await page.waitForTimeout(300);
    await waitForSettledPage(page);
  }
}

/** Right edge of what #content actually draws: painted boxes and text, not invisible wrappers. */
function drawnRight(page: Page): Promise<{ viewport: number; right: number; docOverflow: number }> {
  return page.evaluate(() => {
    const content = document.getElementById('content')!;
    const clear = (v: string) => !v || v === 'transparent' || /rgba\(.*,\s*0\)$/.test(v);
    let right = 0;
    for (const el of content.querySelectorAll<HTMLElement | SVGElement>('*')) {
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.opacity === '0' || cs.position === 'fixed') continue;
      const sides = (['Top', 'Right', 'Bottom', 'Left'] as const)
        .filter(s => parseFloat(cs.getPropertyValue(`border-${s.toLowerCase()}-width`)) > 0
          && !clear(cs.getPropertyValue(`border-${s.toLowerCase()}-color`))).length;
      const painted = ['canvas', 'svg', 'img', 'input', 'select', 'button'].includes(el.tagName.toLowerCase())
        || !clear(cs.backgroundColor) || sides >= 2;
      if (painted) right = Math.max(right, r.right);
      for (const node of el.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || !node.nodeValue?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const t of range.getClientRects()) if (t.width > 0) right = Math.max(right, t.right);
      }
    }
    const box = content.getBoundingClientRect();
    return {
      viewport: window.innerWidth,
      right: Math.min(right, box.right),
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
}

async function startLoading(page: Page, tiles: number): Promise<void> {
  await page.goto(harnessUrl('tests/e2e/harness?mode=manual-loading'));
  await expect(page.locator('#loading-tile-bg')).toBeAttached();
  await page.evaluate((count) => {
    const workspacePlan = Array.from({ length: count }, (_, order) => JSON.stringify({ order, workspaceKey: `ws-${order % 40}`, size: 1000 + (order % 7) * 900 }));
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'progress', phase: 2, pct: 30, workspacePlan } }));
  }, tiles);
  await expect(page.locator('.cal-workspace-cell')).toHaveCount(tiles);
}

/** The grid's columns match the layout for the tile field's current size. */
function gridMatchesContainer(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const container = document.getElementById('loading-tile-bg')!;
    const grid = document.getElementById('loading-bg-grid')!;
    const n = grid.children.length;
    const rows = Math.max(1, Math.ceil(Math.sqrt(n / (container.clientWidth / container.clientHeight))));
    return grid.style.getPropertyValue('--bg-cols') === String(Math.max(1, Math.ceil(n / rows)));
  });
}

for (const width of [1440, 1920]) {
  test.describe(`full width at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 } });

    test('the loading tile field is full-bleed and the card is centred in the panel', async ({ page }) => {
      await startLoading(page, 2400);
      await page.waitForFunction(() => document.getElementById('sidebar')!.getBoundingClientRect().width === 0, null, { polling: 'raf' });
      await expect.poll(() => gridMatchesContainer(page)).toBe(true);
      const geometry = await page.evaluate(() => {
        const field = document.getElementById('loading-tile-bg')!.getBoundingClientRect();
        const card = document.getElementById('loading-card')!.getBoundingClientRect();
        return { left: field.left, right: field.right, cardCentre: (card.left + card.right) / 2, viewport: window.innerWidth };
      });
      expect(geometry.left).toBe(0);
      expect(geometry.right).toBe(geometry.viewport);
      expect(Math.abs(geometry.cardCentre - geometry.viewport / 2)).toBeLessThanOrEqual(1);
    });

    test('every page reaches the right edge once the sidebar has settled', async ({ page }) => {
      test.setTimeout(120_000);
      await page.goto(harnessUrl());
      await waitForSettledPage(page);
      const gaps: Record<string, number> = {};
      for (const spec of PAGES) {
        await openPage(page, spec);
        const m = await drawnRight(page);
        gaps[spec.name] = Math.round(m.viewport - m.right);
      }
      const tooWide = Object.entries(gaps).filter(([, gap]) => gap > RIGHT_SLACK_PX);
      expect(tooWide, `empty px on the right per page: ${JSON.stringify(gaps)}`).toEqual([]);
    });

    test('the share card keeps its width and is centred', async ({ page }) => {
      await page.goto(harnessUrl());
      await waitForSettledPage(page);
      await openPage(page, { page: 'level-up', tab: '[data-lab-tab="share"]' });
      const gaps = await page.evaluate(() => {
        const content = document.getElementById('content')!;
        const share = content.querySelector('.share-page')!.getBoundingClientRect();
        const styles = getComputedStyle(content);
        const box = content.getBoundingClientRect();
        const left = share.left - (box.left + parseFloat(styles.paddingLeft));
        const right = box.left + content.clientWidth - parseFloat(styles.paddingRight) - share.right;
        return { left, right, width: share.width };
      });
      expect(gaps.width).toBeLessThanOrEqual(700);
      expect(Math.abs(gaps.left - gaps.right)).toBeLessThanOrEqual(1);
    });
  });
}

test.describe('loading grid without a window resize', () => {
  test.use({ viewport: { width: 1024, height: 800 } });

  test('re-lays the tiles out when the sidebar changes the tile field width', async ({ page }) => {
    await startLoading(page, 2400);
    await page.waitForFunction(() => document.getElementById('sidebar')!.getBoundingClientRect().width === 0, null, { polling: 'raf' });
    await expect.poll(() => gridMatchesContainer(page)).toBe(true);
    const wideCols = await page.locator('#loading-bg-grid').evaluate(el => el.style.getPropertyValue('--bg-cols'));
    // Leaving loading mode brings the sidebar back (as onDataReady does during the ready summary),
    // narrowing the tile field while the window keeps its size.
    await page.evaluate(() => document.getElementById('app')!.classList.remove('loading-mode'));
    await page.waitForFunction((px) => document.getElementById('sidebar')!.getBoundingClientRect().width === px, SIDEBAR_PX, { polling: 'raf' });
    await expect.poll(() => gridMatchesContainer(page)).toBe(true);
    const narrowCols = await page.locator('#loading-bg-grid').evaluate(el => el.style.getPropertyValue('--bg-cols'));
    expect(Number(narrowCols)).toBeLessThan(Number(wideCols));
  });
});

test.describe('narrow panel', () => {
  test.use({ viewport: { width: 560, height: 800 } });

  test('nothing scrolls the panel sideways on the loading screen or any page', async ({ page }) => {
    test.setTimeout(120_000);
    await startLoading(page, 600);
    const loading = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      fieldRight: document.getElementById('loading-tile-bg')!.getBoundingClientRect().right,
      viewport: window.innerWidth,
    }));
    expect(loading.overflow).toBeLessThanOrEqual(0);
    expect(loading.fieldRight).toBeLessThanOrEqual(loading.viewport);

    await page.goto(harnessUrl());
    await waitForSettledPage(page);
    const overflowing: string[] = [];
    for (const spec of PAGES) {
      await openPage(page, spec);
      if ((await drawnRight(page)).docOverflow > 0) overflowing.push(spec.name);
    }
    expect(overflowing).toEqual([]);
  });
});
