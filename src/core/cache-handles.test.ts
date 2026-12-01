/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest';
import { panelCache } from '../webview/panel-cache';
import { Analyzer } from './analyzer';
import { clearCache, flushCacheWrites, getMemoryCache, loadCacheData, saveCacheData, setMemoryCache, type ParseResult } from './cache';
import { createSession } from './parser-shared';

const signedIn = vi.hoisted(() => ({ handles: [] as string[] }));
vi.mock('./session-workspace-meta', async importOriginal => ({
  ...await importOriginal<typeof import('./session-workspace-meta')>(),
  localScrubContext: () => ({ names: [], handles: signedIn.handles }),
}));

async function saveOneSession(): Promise<void> {
  const session = createSession({ sessionId: 's', workspaceId: 'ws', workspaceName: 'octo-dev-shop', harness: 'GitHub Copilot App', requests: [] });
  const result: ParseResult = { workspaces: new Map(), sessions: [session], editLocIndex: new Map(), sessionSourceIndex: new Map() };
  await saveCacheData(result, { '/logs/ws': { chatCount: 1, chatMaxMtime: 1, editCount: 0, editMaxMtime: 0 } });
  await flushCacheWrites();
}

afterEach(() => {
  signedIn.handles = [];
  clearCache();
});

describe('cache and signed-in GitHub handles', () => {
  it('re-parses a cache written before signing in, whose workspace names kept the handle', async () => {
    await saveOneSession();
    expect((await loadCacheData())?.result.sessions.length).toBe(1);
    signedIn.handles = ['octo-dev'];
    expect(await loadCacheData()).toBeNull();
  });

  it('keeps a cache written under the same handles, in any order or case', async () => {
    signedIn.handles = ['octo-dev', 'Other'];
    await saveOneSession();
    signedIn.handles = ['other', 'OCTO-DEV'];
    expect((await loadCacheData())?.result.sessions.length).toBe(1);
  });

  it('drops the parse kept in memory when the signed-in handles change', () => {
    setMemoryCache({ workspaces: new Map(), sessions: [], editLocIndex: new Map(), sessionSourceIndex: new Map() }, {});
    expect(getMemoryCache()).not.toBeNull();
    signedIn.handles = ['octo-dev'];
    expect(getMemoryCache()).toBeNull();
  });

  it('keeps the handles a parse started with, so signing in during it parses again next time', async () => {
    const result: ParseResult = { workspaces: new Map(), sessions: [], editLocIndex: new Map(), sessionSourceIndex: new Map() };
    // Signed in after the parse started (signed out) and before it saved.
    signedIn.handles = ['octo-dev'];
    await saveCacheData(result, { '/logs/ws': { chatCount: 1, chatMaxMtime: 1, editCount: 0, editMaxMtime: 0 } }, '');
    await flushCacheWrites();
    expect(await loadCacheData()).toBeNull();
    setMemoryCache(result, {}, '');
    expect(getMemoryCache()).toBeNull();
    panelCache.store(result, new Analyzer([]), Promise.resolve(), { handles: '' });
    expect(panelCache.current).toBe(false);
    panelCache.clear();
  });
});
