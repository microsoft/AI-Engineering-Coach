import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { test, expect, type Page } from '@playwright/test';
import { Analyzer } from '../../src/core/analyzer';
import { createRequest, createSession } from '../../src/core/parser-shared';
import type { SessionRequest } from '../../src/core/types';
import { harnessUrl } from './harness-url';

const HARNESS_URL = harnessUrl();
const HOME = os.homedir();
const ACCOUNT = path.basename(HOME);
const ROOT = path.join(HOME, 'work', 'shop');
const TIME = new Date('2026-03-11T10:00:00').getTime();

/* The two file lists as the real analyzer builds them, for files under this machine's home folder: an editor chat
 * whose folder only the parse result knows, and a CLI session that logs its own. */
function analyzed() {
  const request = (id: string, files: Partial<Pick<SessionRequest, 'editedFiles' | 'referencedFiles'>>) =>
    createRequest({ requestId: id, timestamp: TIME, messageText: 'Fix the cart', responseText: 'Done', ...files });
  const editorChat = createSession({
    sessionId: 'chat', workspaceId: 'ws-1', workspaceName: 'shop', harness: 'Local Agent', creationDate: TIME, lastMessageDate: TIME,
    requests: [
      request('r1', { editedFiles: [path.join(ROOT, 'src', 'core', 'cart.ts'), path.join(ROOT, 'src', 'ui', 'cart.ts')],
        referencedFiles: [path.join(ROOT, 'src', 'core', 'cart.ts'), path.join(HOME, 'notes', 'todo.md')] }),
      request('r2', { editedFiles: [path.join(ROOT, 'src', 'core', 'cart.ts')], referencedFiles: [pathToFileURL(path.join(ROOT, 'README.md')).href] }),
    ],
  });
  const cli = createSession({
    sessionId: 'cli', workspaceId: 'ws-2', workspaceName: 'api', harness: 'GitHub Copilot CLI', creationDate: TIME, lastMessageDate: TIME,
    workspaceRootPath: `\\\\?\\${path.join(HOME, 'work', 'api')}`,
    requests: [request('r3', { editedFiles: [path.join(HOME, 'work', 'api', 'src', 'server.ts')], referencedFiles: [path.join(HOME, 'work', 'api', 'src', 'server.ts')] })],
  });
  const analyzer = new Analyzer([editorChat, cli], new Map(), undefined, new Map([['chat', ROOT]]));
  return { overview: analyzer.getProjectOverview(), provision: analyzer.getConfigHealth().contextProvisionByHarness };
}

/** Text and attribute values (title, data-tip, aria-label) inside `selector` that show the home path or the account name. */
async function leaks(page: Page, selector: string): Promise<string[]> {
  return page.locator(selector).evaluateAll((elements, { home, account }) => {
    const found: string[] = [];
    const norm = (s: string) => s.replaceAll('\\', '/').toLowerCase();
    const check = (s: string | null) => {
      if (s && (norm(s).includes(norm(home)) || norm(s).includes(account.toLowerCase()))) found.push(s);
    };
    for (const element of elements) {
      check(element.textContent);
      for (const node of [element, ...element.querySelectorAll('*')]) {
        for (const attribute of ['title', 'data-tip', 'aria-label']) check(node.getAttribute(attribute));
      }
    }
    return found;
  }, { home: HOME, account: ACCOUNT });
}

test.describe('File lists never show the home folder or the user name', () => {
  test.beforeEach(async ({ page }) => {
    const { overview, provision } = analyzed();
    await page.addInitScript(({ overview, provision }) => {
      (window as unknown as { mockProjectOverview: unknown }).mockProjectOverview = overview;
      (window as unknown as { mockContextProvision: unknown }).mockContextProvision = provision;
    }, { overview, provision });
    await page.goto(HARNESS_URL);
    await page.waitForFunction(() => {
      const content = document.getElementById('content');
      return content && content.innerHTML.length > 200 && !content.querySelector('.error-boundary');
    }, { timeout: 10000 });
  });

  test('Patterns: hot files and busiest files are relative to the workspace folder', async ({ page }) => {
    await page.locator('[data-page="patterns"]').first().click();
    await page.locator('#patternTabs [data-tab="projects"]').click();
    const card = page.locator('#tabProjects .project-card').filter({ hasText: 'shop' });
    await expect(card.locator('.proj-top-files code')).toHaveText(['src/core/cart.ts', 'src/ui/cart.ts']);
    await expect(page.locator('#tabProjects .project-card').filter({ hasText: 'api' }).locator('.proj-top-files code')).toHaveText(['src/server.ts']);
    await card.locator('.proj-explore-btn').click();
    await expect(card.locator('.explore-file-list code')).toHaveText(['src/core/cart.ts', 'src/ui/cart.ts']);
    expect(await leaks(page, '#tabProjects')).toEqual([]);
  });

  test('Context Health: top referenced files are relative to the workspace folder or from ~', async ({ page }) => {
    await page.locator('[data-page="config-health"]').first().click();
    await page.locator('[data-tab="config-quality"]').click();
    const rows = page.locator('.ctx-provision-row');
    await expect(rows).toHaveCount(2);
    for (const [index, files] of [[0, ['src/core/cart.ts', '~/notes/todo.md', 'README.md']], [1, ['src/server.ts']]] as const) {
      await rows.filter({ hasText: index === 0 ? 'Local Agent' : 'GitHub Copilot CLI' }).click();
      for (const file of files) await expect(page.locator(`#ctxProvisionDetailPanel [data-tip="${file}"]`)).toHaveAttribute('aria-label', file);
      expect(await leaks(page, '#ctxProvisionDetailPanel')).toEqual([]);
    }
  });
});
