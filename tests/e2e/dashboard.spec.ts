import { test, expect, Page } from '@playwright/test';
import { harnessUrl } from './harness-url';

const HARNESS_URL = harnessUrl();

async function waitForDashboard(page: Page) {
  await page.goto(HARNESS_URL);
  await page.waitForFunction(() => {
    const content = document.getElementById('content');
    return content && content.innerHTML.length > 200 && !content.querySelector('.loading-screen') && !content.querySelector('.loading-spinner') && !content.querySelector('.error-boundary');
  }, { timeout: 10000 });
}

test.describe('Dashboard', () => {
  test.beforeEach(async ({ page }) => {
    await waitForDashboard(page);
  });

  test('renders practice score cards', async ({ page }) => {
    const cards = page.locator('.ap-score-card');
    await expect(cards).toHaveCount(4);
    const content = await page.textContent('#content');
    // Scores: 72, 85, 68, 91
    expect(content).toContain('72');
    expect(content).toContain('85');
    expect(content).toContain('68');
    expect(content).toContain('91');
  });

  test('shows total workspaces stat', async ({ page }) => {
    const content = await page.textContent('#content');
    expect(content).toContain('12');
    expect(content).toContain('Workspaces');
  });

  test('shows session and request stats', async ({ page }) => {
    const content = await page.textContent('#content');
    expect(content).toContain('Requests');
    expect(content).toContain('Sessions');
  });

  test('renders daily activity chart area', async ({ page }) => {
    const canvas = page.locator('canvas#dailyChart');
    await expect(canvas).toBeAttached();
  });

  test('shows harness breakdown', async ({ page }) => {
    const content = await page.textContent('#content');
    expect(content).toContain('Local Agent');
    expect(content).toContain('Claude Code');
  });

  test('shows workspace breakdown chart', async ({ page }) => {
    const canvas = page.locator('canvas#wsChart');
    await expect(canvas).toBeAttached();
  });

  test('Top workspaces legend and tooltip show folder names and ~ paths, never a home folder', async ({ page }) => {
    // Chart.js draws legends and tooltips on the canvas, outside the DOM: record what it draws.
    await page.addInitScript(() => {
      const drawn: { canvas: string; text: string }[] = [];
      (window as unknown as { __drawn: typeof drawn }).__drawn = drawn;
      const fill = CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText = function (this: CanvasRenderingContext2D, text: string, x: number, y: number, maxWidth?: number) {
        drawn.push({ canvas: this.canvas.id, text: String(text) });
        if (maxWidth === undefined) fill.call(this, text, x, y);
        else fill.call(this, text, x, y, maxWidth);
      };
    });
    await waitForDashboard(page);
    const drawnOn = (id: string) => page.evaluate((canvasId) =>
      (window as unknown as { __drawn: { canvas: string; text: string }[] }).__drawn.filter(d => d.canvas === canvasId).map(d => d.text), id);
    const homeLike = /(^|[\s(])([A-Za-z]:)?[\\/](Users|home)[\\/]/i;

    await expect.poll(() => drawnOn('wsChart')).toEqual(expect.arrayContaining(['my-api', 'frontend-app', 'infra-tools']));

    // Hover the doughnut until a tooltip draws its hover path.
    await page.locator('canvas#wsChart').scrollIntoViewIfNeeded();
    const box = (await page.locator('canvas#wsChart').boundingBox())!;
    let hovered = false;
    for (let fx = 0.1; fx < 0.6 && !hovered; fx += 0.05) {
      for (let fy = 0.15; fy < 0.9 && !hovered; fy += 0.1) {
        await page.mouse.move(box.x + box.width * fx, box.y + box.height * fy);
        hovered = (await drawnOn('wsChart')).some(t => t.startsWith('~/') || t.startsWith('/srv/'));
      }
    }
    expect(hovered).toBe(true);
    const texts = await drawnOn('wsChart');
    expect(texts.filter(t => homeLike.test(t))).toEqual([]);

    await page.locator('canvas#wsChart').click({ position: { x: box.width - 4, y: 4 } });
    await expect.poll(() => drawnOn('wsChartFull')).toEqual(expect.arrayContaining(['my-api', 'infra-tools']));
    expect((await drawnOn('wsChartFull')).filter(t => homeLike.test(t))).toEqual([]);
  });

  test('navigation works to all pages', async ({ page }) => {
    const pages = ['timeline', 'output', 'burndown', 'patterns', 'anti-patterns'];
    for (const p of pages) {
      const link = page.locator(`[data-page="${p}"]`).first();
      if (p === 'burndown' && await link.count() === 0) continue;
      await link.click();
      await page.waitForTimeout(800);
      // Check no uncaught error boundary
      const hasError = await page.locator('.error-boundary').count();
      expect(hasError, `Page ${p} has error`).toBe(0);
      await page.locator('[data-page="dashboard"]').first().click();
      await page.waitForTimeout(800);
    }
  });

  test('shows AI LoC stat', async ({ page }) => {
    const content = await page.textContent('#content');
    expect(content).toContain('AI LoC');
  });

  test('marks a practice score as incomplete when one of its rules could not be evaluated', async ({ page }) => {
    await page.evaluate(() => {
      const root = window as unknown as { getMockData: (method: string, params: Record<string, unknown>) => unknown };
      const original = root.getMockData;
      const failure = { ruleId: 'broken-rule', ruleName: 'Broken Rule', group: 'tool-mastery', error: 'Parse error at position 0' };
      root.getMockData = (method, params) => {
        const base = original(method, params) as { groupScores: Array<{ group: string }> };
        if (method !== 'getAntiPatterns') return base;
        return {
          ...base,
          groupScores: base.groupScores.map(g => g.group === 'tool-mastery'
            ? { ...g, topIssue: null, improvements: [], patternCount: 0, failedRules: [failure] } : g),
          failedRules: [failure],
        };
      };
    });
    await page.locator('[data-page="timeline"]').first().click();
    await page.locator('[data-page="dashboard"]').first().click();

    const card = page.locator('.ap-score-card[data-nav-hint="tool-mastery"]');
    await expect(card).toContainText('Incomplete: 1 rule not evaluated (Broken Rule)');
    await expect(card).not.toContainText('No issues detected');
    await expect(page.locator('.ap-score-card[data-nav-hint="prompt-quality"]')).not.toContainText('Incomplete');
  });
});
