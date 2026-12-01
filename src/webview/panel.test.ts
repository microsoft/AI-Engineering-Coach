/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { Analyzer } from '../core/analyzer';
import type { ParseResult } from '../core/parser';
import { createRequest } from '../core/parser-shared';
import { DashboardPanel } from './panel';
import { panelCache } from './panel-cache';

const mocks = vi.hoisted(() => ({
  receive: (_message: unknown) => {},
  disposed: () => {},
  modelsChanged: () => {},
  html: '',
  dirs: ['test-logs'],
  post: vi.fn<(message: unknown) => Promise<boolean>>().mockResolvedValue(true),
  parse: vi.fn<() => Promise<ParseResult>>(),
  clearCache: vi.fn<() => void>(),
  warmUp: vi.fn<Analyzer['warmUp']>(),
  probe: vi.fn<(timeoutMs: number) => Promise<boolean>>(),
  heavy: vi.fn(() => ({ kind: 'heavy' })),
  light: vi.fn(() => ({ kind: 'light' })),
}));

vi.mock('vscode', () => ({
  window: { createWebviewPanel: () => ({
    webview: {
      get html() { return mocks.html; },
      set html(value: string) { mocks.html = value; },
      postMessage: mocks.post,
      onDidReceiveMessage: (listener: typeof mocks.receive) => { mocks.receive = listener; },
    },
    onDidChangeViewState: () => {},
    onDidDispose: (listener: typeof mocks.disposed) => { mocks.disposed = listener; },
    dispose: () => {},
    reveal: () => {},
  }) },
  lm: {
    onDidChangeChatModels: (listener: typeof mocks.modelsChanged) => {
      mocks.modelsChanged = listener;
      return { dispose: () => {} };
    },
  },
  workspace: { name: 'test-workspace' },
  ViewColumn: { One: 1 },
  Uri: { joinPath: (uri: { fsPath: string }, segment: string) => ({ fsPath: `${uri.fsPath}/${segment}` }) },
}));
vi.mock('../core/analyzer', () => ({ Analyzer: class { warmUp = mocks.warmUp; } }));
vi.mock('../core/parser', () => ({
  clearCache: mocks.clearCache, findLogsDirs: () => mocks.dirs, parseAllLogsViaWorker: mocks.parse,
}));
vi.mock('../core/parser-harnesses', () => ({ hasExternalHarnessSources: () => false }));
vi.mock('../core/cache', () => ({ saveSidebarStats: () => {} }));
vi.mock('../core/runtime-debug', () => ({ runtimeDebug: () => {} }));
vi.mock('./panel-catalog', () => ({ clearCatalogCache: () => {} }));
vi.mock('./panel-html', () => ({
  getDashboardHtml: () => '<html></html>',
  getErrorHtml: (message: string) => `<html>Error: ${message}</html>`,
}));
vi.mock('./panel-llm-model', () => ({ isCopilotModelAvailable: mocks.probe }));
vi.mock('./panel-request-service', () => ({ PanelRequestService: class { tryHandle() { return false; } } }));
vi.mock('./panel-sidebar', () => ({ DashboardSidebarProvider: class {} }));
vi.mock('./panel-rpc', () => ({
  getRpcHandler: (method: string) => method === 'getAntiPatterns' || method === 'getConfigHealth' ? mocks.heavy : mocks.light,
}));

const result: ParseResult = {
  sessions: [], workspaces: new Map(), editLocIndex: new Map(), sessionSourceIndex: new Map(),
  parseWarnings: { skippedFiles: 2, skippedLines: 3 },
};
const context = {
  extensionUri: { fsPath: '/test-extension' },
  globalState: {},
} as vscode.ExtensionContext;

beforeEach(() => {
  panelCache.clear();
  vi.clearAllMocks();
  mocks.parse.mockResolvedValue(result);
  mocks.warmUp.mockResolvedValue(undefined);
  mocks.probe.mockResolvedValue(true);
  mocks.dirs = ['test-logs'];
});

afterEach(() => {
  mocks.disposed();
  panelCache.clear();
});

describe('dashboard startup', () => {
  it('shows the no-logs page only once the dashboard page has loaded, so the dashboard can’t replace it', async () => {
    mocks.dirs = [];
    DashboardPanel.createOrShow(context.extensionUri, context);
    await vi.waitFor(() => expect(DashboardPanel.current).toBeDefined());
    await new Promise(resolve => setTimeout(resolve, 20));
    // Replacing a page that is still loading can be undone by that page finishing its load.
    expect(mocks.html).toBe('<html></html>');
    mocks.receive({ type: 'ready' });
    expect(mocks.html).toContain('No AI coding session logs found');
  });

  it('keeps all requests behind the progress screen until analytics finish', async () => {
    let finish = () => {};
    mocks.warmUp.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
    DashboardPanel.createOrShow(context.extensionUri, context);
    mocks.receive({ type: 'request', id: 'stats', method: 'getStats' });
    mocks.receive({ type: 'request', id: 'patterns', method: 'getAntiPatterns' });
    await vi.waitFor(() => expect(mocks.warmUp).toHaveBeenCalled());
    expect(mocks.post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'dataReady' }));
    expect(mocks.post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'response' }));
    mocks.receive({ type: 'ready' });
    expect(mocks.post).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'progress', phase: 4 }));
    const onProgress = mocks.warmUp.mock.calls[0][0]!;
    onProgress(4, 'Computing analytics', 10);
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({
      type: 'progress', phase: 4, pct: 91,
    })));
    onProgress(5, 'Cache ready', 100);
    expect(mocks.post).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'progress', phase: 4, pct: 100 }));
    expect(mocks.post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'progress', phase: 5 }));
    expect(mocks.heavy).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith({ type: 'response', id: 'patterns', data: { kind: 'heavy' } }));
    expect(mocks.post).toHaveBeenCalledWith({ type: 'response', id: 'stats', data: { kind: 'light' } });
    expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'dataReady' }));
    expect(mocks.warmUp).toHaveBeenCalledWith(expect.any(Function), expect.any(Function));
  });

  it('replays ready state after cached data loaded before the webview listener', async () => {
    panelCache.store(result, new Analyzer([]));
    DashboardPanel.createOrShow(context.extensionUri, context);
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'dataReady' })));
    mocks.post.mockClear();
    mocks.receive({ type: 'ready' });
    expect(mocks.post).toHaveBeenCalledWith({
      type: 'dataReady', currentWorkspace: 'test-workspace', skippedFiles: 2, skippedLines: 3,
    });
    expect(mocks.parse).not.toHaveBeenCalled();
    expect(mocks.warmUp).not.toHaveBeenCalled();
  });

  it('names a window opened on the home folder "~", as its sessions are named, so the Current filter finds them', async () => {
    const workspace = (await import('vscode')).workspace as { name?: string };
    workspace.name = path.basename(os.homedir());
    try {
      panelCache.store(result, new Analyzer([]));
      DashboardPanel.createOrShow(context.extensionUri, context);
      await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'dataReady', currentWorkspace: '~' })));
    } finally {
      workspace.name = 'test-workspace';
    }
  });

  it('names a window opened on another account\'s home from its folder, as its sessions are named', async () => {
    const workspace = (await import('vscode')).workspace as { name?: string; workspaceFolders?: unknown };
    workspace.name = 'alex';
    workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: '/mnt/c/Users/alex', path: '/mnt/c/Users/alex' } }];
    try {
      panelCache.store(result, new Analyzer([]));
      DashboardPanel.createOrShow(context.extensionUri, context);
      await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'dataReady', currentWorkspace: '~' })));
    } finally {
      workspace.name = 'test-workspace';
      workspace.workspaceFolders = undefined;
    }
  });

  it('parses again when the dashboard reopens after signing in, so kept workspace names lose the handle', async () => {
    const saved = process.env.HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aec-panel-sign-in-'));
    process.env.HOME = home;
    try {
      panelCache.store(result, new Analyzer([]));
      fs.mkdirSync(path.join(home, '.copilot'));
      fs.writeFileSync(path.join(home, '.copilot', 'config.json'), JSON.stringify({ lastLoggedInUser: { login: 'octo-dev' } }));
      DashboardPanel.createOrShow(context.extensionUri, context);
      await vi.waitFor(() => expect(mocks.parse).toHaveBeenCalled());
    } finally {
      process.env.HOME = saved;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('starts a fresh sync after closing a cached dashboard', async () => {
    panelCache.store(result, new Analyzer([]));
    DashboardPanel.createOrShow(context.extensionUri, context);
    mocks.disposed();
    mocks.post.mockClear();
    let finish = (_result: ParseResult) => {};
    mocks.parse.mockReturnValue(new Promise<ParseResult>(resolve => { finish = resolve; }));

    DashboardPanel.createOrShow(context.extensionUri, context, true);
    await vi.waitFor(() => expect(mocks.parse).toHaveBeenCalledTimes(1));
    expect(mocks.clearCache).toHaveBeenCalledTimes(1);
    expect(panelCache.result).toBeUndefined();
    expect(mocks.post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'dataReady' }));
    mocks.receive({ type: 'ready' });
    expect(mocks.post).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'progress', phase: 0 }));

    finish(result);
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'dataReady' })));
  });

  it('forces an existing dashboard to sync without replacing it', async () => {
    DashboardPanel.createOrShow(context.extensionUri, context);
    await vi.waitFor(() => expect(panelCache.result).toBe(result));
    const panel = DashboardPanel.current;
    DashboardPanel.createOrShow(context.extensionUri, context, true);
    expect(DashboardPanel.current).toBe(panel);
    await vi.waitFor(() => expect(mocks.parse).toHaveBeenCalledTimes(2));
    expect(mocks.clearCache).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(panelCache.result).toBe(result));
  });

  it('reuses in-flight analytics after reopening and releases every queued request together', async () => {
    let finish = () => {};
    mocks.warmUp.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
    DashboardPanel.createOrShow(context.extensionUri, context);
    await vi.waitFor(() => expect(mocks.warmUp).toHaveBeenCalledTimes(1));
    mocks.disposed();
    mocks.post.mockClear();
    DashboardPanel.createOrShow(context.extensionUri, context);
    mocks.receive({ type: 'request', id: 'health', method: 'getConfigHealth' });
    mocks.receive({ type: 'request', id: 'stats', method: 'getStats' });
    expect(mocks.heavy).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'dataReady' }));
    expect(mocks.post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'response' }));
    mocks.receive({ type: 'ready' });
    expect(mocks.post).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'progress', phase: 4 }));
    finish();
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith({
      type: 'response', id: 'health', data: { kind: 'heavy' },
    }));
    expect(mocks.post).toHaveBeenCalledWith({ type: 'response', id: 'stats', data: { kind: 'light' } });
    expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'dataReady' }));
    expect(mocks.parse).toHaveBeenCalledTimes(1);
    expect(mocks.warmUp).toHaveBeenCalledTimes(1);
  });

  it('shows a loading error and clears failed analytics instead of publishing partial readiness', async () => {
    let fail = (_error: Error) => {};
    mocks.warmUp.mockReturnValue(new Promise<void>((_resolve, reject) => { fail = reject; }));
    DashboardPanel.createOrShow(context.extensionUri, context);
    await vi.waitFor(() => expect(mocks.warmUp).toHaveBeenCalled());
    mocks.receive({ type: 'ready' });
    mocks.receive({ type: 'request', id: 'patterns', method: 'getAntiPatterns' });
    fail(new Error('Worker unavailable'));
    await vi.waitFor(() => expect(mocks.html).toContain('Worker unavailable'));
    expect(mocks.post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'dataReady' }));
    expect(panelCache.result).toBeUndefined();
    expect(mocks.heavy).not.toHaveBeenCalled();
  });

  it('reports a failed cached job and removes it from the cache', async () => {
    panelCache.store(result, new Analyzer([]), Promise.reject(new Error('Cached worker failed')));
    DashboardPanel.createOrShow(context.extensionUri, context);
    // The page loaded only after the failure: the error replaces it then.
    await new Promise(resolve => setTimeout(resolve, 20));
    mocks.receive({ type: 'ready' });
    await vi.waitFor(() => expect(mocks.html).toContain('Cached worker failed'));
    expect(mocks.post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'dataReady' }));
    expect(panelCache.result).toBeUndefined();
    expect(mocks.parse).not.toHaveBeenCalled();
    expect(mocks.warmUp).not.toHaveBeenCalled();
  });

  it('does not clear a newer cache when a disposed panel analytics job fails', async () => {
    let fail = (_error: Error) => {};
    mocks.warmUp.mockReturnValue(new Promise<void>((_resolve, reject) => { fail = reject; }));
    DashboardPanel.createOrShow(context.extensionUri, context);
    await vi.waitFor(() => expect(mocks.warmUp).toHaveBeenCalled());
    mocks.disposed();
    const newerAnalyzer = new Analyzer([]);
    panelCache.store(result, newerAnalyzer);
    DashboardPanel.createOrShow(context.extensionUri, context);
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'dataReady' })));
    fail(new Error('Old worker failed'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(panelCache.analyzerInstance).toBe(newerAnalyzer);
    expect(mocks.html).not.toContain('Old worker failed');
  });
});

describe('host capabilities', () => {
  const capabilityPushes = () => mocks.post.mock.calls
    .map(([message]) => message)
    .filter(message => (message as { type?: string }).type === 'capabilities');

  it('answers getCapabilities from the Copilot probe before data is ready', async () => {
    mocks.warmUp.mockReturnValue(new Promise<void>(() => {}));
    mocks.probe.mockResolvedValue(false);
    DashboardPanel.createOrShow(context.extensionUri, context);
    mocks.receive({ type: 'request', id: 'caps', method: 'getCapabilities' });
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith({
      type: 'response', id: 'caps', data: { host: 'vscode', llm: false },
    }));
    expect(mocks.probe).toHaveBeenCalledWith(3000);
    expect(mocks.post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'dataReady' }));
  });

  it('pushes a capabilities update only when Copilot availability flips', async () => {
    mocks.probe.mockResolvedValue(false);
    DashboardPanel.createOrShow(context.extensionUri, context);
    mocks.receive({ type: 'request', id: 'caps', method: 'getCapabilities' });
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({ id: 'caps' })));

    mocks.probe.mockResolvedValue(true);
    mocks.modelsChanged();
    await vi.waitFor(() => expect(capabilityPushes()).toEqual([{ type: 'capabilities', host: 'vscode', llm: true }]));

    mocks.modelsChanged();
    await vi.waitFor(() => expect(mocks.probe).toHaveBeenCalledTimes(3));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(capabilityPushes()).toHaveLength(1);
  });

  it('does not push before the webview has asked for capabilities', async () => {
    DashboardPanel.createOrShow(context.extensionUri, context);
    mocks.probe.mockResolvedValue(false);
    mocks.modelsChanged();
    await vi.waitFor(() => expect(mocks.probe).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(capabilityPushes()).toHaveLength(0);
  });

  it('stops pushing once the panel is disposed', async () => {
    DashboardPanel.createOrShow(context.extensionUri, context);
    mocks.receive({ type: 'request', id: 'caps', method: 'getCapabilities' });
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({ id: 'caps' })));
    mocks.disposed();
    mocks.probe.mockResolvedValue(false);
    mocks.modelsChanged();
    await vi.waitFor(() => expect(mocks.probe).toHaveBeenCalledTimes(2));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(capabilityPushes()).toHaveLength(0);
  });
});

describe('progress totals on reopen', () => {
  const withTotals: ParseResult = {
    ...result,
    sessions: [{
      sessionId: 's1', workspaceId: 'w1', workspaceName: 'api', location: '/x', harness: 'VS Code',
      creationDate: null, lastMessageDate: null, requestCount: 2,
      requests: [createRequest({ messageText: 'a', responseText: 'b' }), createRequest({ messageText: 'c', responseText: 'd' })],
    }],
  };

  it('sends the found-so-far totals when the panel reopens during analytics and when the webview reloads', async () => {
    let finish = () => {};
    // Totals the parse reported are stored with the cache; reopening reuses them instead of
    // counting every session again on the extension host.
    panelCache.store(withTotals, new Analyzer([]), new Promise<void>(resolve => { finish = resolve; }), { totals: { requests: 2, toolCalls: 0, linesOfCode: 0, filesEdited: 0 } });
    DashboardPanel.createOrShow(context.extensionUri, context);
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'progress', phase: 4 })));
    expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'progress', phase: 4, sessions: 1, requests: 2, toolCalls: 0 }));
    mocks.post.mockClear();
    mocks.receive({ type: 'ready' });
    expect(mocks.post).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'progress', phase: 4, requests: 2 }));
    finish();
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'dataReady' })));
  });

  it('reuses the stored totals on reopen rather than recounting sessions', async () => {
    // The stored totals differ from what a recount of these (empty) sessions would give.
    panelCache.store(result, new Analyzer([]), Promise.resolve(), { totals: { requests: 4210, toolCalls: 12004 } });
    DashboardPanel.createOrShow(context.extensionUri, context);
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'progress', phase: 4, requests: 4210, toolCalls: 12004 })));
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'dataReady' })));
  });
});
