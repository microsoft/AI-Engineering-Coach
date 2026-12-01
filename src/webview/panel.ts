/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Webview panel manager -- creates and manages the dashboard webview shell */

import { fork } from 'child_process';
import * as os from 'os';
import * as vscode from 'vscode';
import { Analyzer } from '../core/analyzer';
import { saveSidebarStats } from '../core/cache';
import { currentWorkspaceName } from '../core/display-path';
import { signedInHandles, signedInHandlesKey } from '../core/parser-shared';
import { clearCache, findLogsDirs, parseAllLogsViaWorker, ParseResult, type LoadProgress } from '../core/parser';
import { hasExternalHarnessSources } from '../core/parser-harnesses';
import { runtimeDebug } from '../core/runtime-debug';
import { WebviewMessage, type HostCapabilitiesMessage } from '../core/types';
import { panelCache } from './panel-cache';
import { createProgressThrottle, pickProgressTotals } from './panel-progress-throttle';
import { clearCatalogCache } from './panel-catalog';
import { getDashboardHtml, getErrorHtml } from './panel-html';
import { isCopilotModelAvailable } from './panel-llm-model';
import { getRpcHandler } from './panel-rpc';
import { PanelRequestService } from './panel-request-service';
import { DashboardSidebarProvider } from './panel-sidebar';
import { isRequestMessage, isSafeExternalHttpsUrl, postResponse, errorResult } from './panel-shared';

export { DashboardSidebarProvider } from './panel-sidebar';

/** Upper bound for the Copilot availability probe; the webview's first page render waits for it. */
const CAPABILITY_PROBE_TIMEOUT_MS = 3_000;

/** The open window's workspace name as its sessions are named, for the Current filter: from its folder when it has
 *  one (not a multi-root `.code-workspace`), else from the window name. */
function openWorkspaceName(): string {
  const folders = vscode.workspace.workspaceFolders;
  const folder = !vscode.workspace.workspaceFile && folders?.length === 1 ? folders[0].uri : undefined;
  const root = folder ? (folder.scheme === 'file' ? folder.fsPath : folder.path) : undefined;
  return currentWorkspaceName(vscode.workspace.name ?? '', os.homedir(), signedInHandles(), root);
}

export class DashboardPanel {
  private static instance: DashboardPanel | undefined;
  private static readonly viewType = 'aiEngineerCoach';

  private readonly panel: vscode.WebviewPanel;
  private readonly extensionUri: vscode.Uri;
  private readonly requestService: PanelRequestService;
  private readonly globalState: vscode.Memento;
  private readonly disposables: vscode.Disposable[] = [];

  private analyzer: Analyzer | undefined;
  private parseResult: ParseResult | undefined;
  private pendingMessages: Extract<WebviewMessage, { type: 'request' }>[] = [];
  private dataReady = false;
  /** The dashboard page posted `ready`: until then a replacement page waits (`showPage`). */
  private pageLoaded = false;
  private pendingPage?: string;
  private pendingPageTimer?: NodeJS.Timeout;
  private disposed = false;
  private loading = false;
  private loadCompletedAt = 0;
  private lastProgress: LoadProgress | undefined;
  /** `llm` capability last delivered to the webview; undefined until it asks. */
  private sentLlm: boolean | undefined;
  /** Serializes availability probes so a later answer always reflects newer model state. */
  private probeChain: Promise<unknown> = Promise.resolve();

  private constructor(panel: vscode.WebviewPanel, extensionUri: vscode.Uri, context: vscode.ExtensionContext, forceReload = false) {
    this.panel = panel;
    this.extensionUri = extensionUri;
    this.globalState = context.globalState;
    this.requestService = new PanelRequestService(
      this.panel.webview,
      () => this.analyzer,
      () => this.parseResult,
    );

    runtimeDebug('panel', 'constructor');
    this.loadDashboardPage();
    this.panel.onDidChangeViewState((e) => {
      runtimeDebug('panel', 'view-state', `visible=${e.webviewPanel.visible} active=${e.webviewPanel.active}`);
    }, null, this.disposables);
    this.panel.onDidDispose(() => {
      runtimeDebug('panel', 'disposed');
      this.dispose();
    }, null, this.disposables);
    this.panel.webview.onDidReceiveMessage((msg: unknown) => this.handleMessage(msg), null, this.disposables);
    vscode.lm.onDidChangeChatModels(() => this.refreshCapabilities(), null, this.disposables);

    void this.loadData(forceReload);
  }

  public static createOrShow(extensionUri: vscode.Uri, context: vscode.ExtensionContext, forceReload = false): void {
    const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;

    if (DashboardPanel.instance) {
      runtimeDebug('panel', 'reveal-existing');
      DashboardPanel.instance.panel.reveal(column);
      if (forceReload) DashboardPanel.instance.reload(true);
      return;
    }

    runtimeDebug('panel', 'create-new');

    const panel = vscode.window.createWebviewPanel(
      DashboardPanel.viewType,
      'AI Engineer Coach',
      column,
      {
        enableScripts: true,
        // Retaining context prevents expensive re-parse on tab switch.
        // Trade-off: ~10-20MB extra memory when tab is hidden.
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist')],
      },
    );

    DashboardPanel.instance = new DashboardPanel(panel, extensionUri, context, forceReload);
  }

  public static get current(): DashboardPanel | undefined {
    return DashboardPanel.instance;
  }

  public reload(force = false): void {
    if (this.loading) {
      runtimeDebug('panel', 'reload-skipped-loading');
      return;
    }
    // Suppress watcher-triggered reloads within 10s of a completed load
    if (!force && Date.now() - this.loadCompletedAt < 10_000) {
      runtimeDebug('panel', 'reload-skipped-cooldown');
      return;
    }
    runtimeDebug('panel', 'reload');
    this.analyzer = undefined;
    this.parseResult = undefined;
    this.pendingMessages = [];
    this.dataReady = false;
    this.lastProgress = undefined;
    this.sentLlm = undefined;
    this.disposed = false;
    this.loadDashboardPage();
    void this.loadData(true);
  }

  private loadDashboardPage(): void {
    [this.pageLoaded, this.pendingPage] = [false, undefined];
    clearTimeout(this.pendingPageTimer);
    this.panel.webview.html = getDashboardHtml(this.panel.webview, this.extensionUri);
  }

  /** Shows an error page once the dashboard page posted `ready` (or after 10 s): earlier, that page's load can undo it. */
  private showPage(html: string): void {
    this.pendingPage = html;
    clearTimeout(this.pendingPageTimer);
    if (this.pageLoaded) this.replacePage();
    else this.pendingPageTimer = setTimeout(() => this.replacePage(), 10_000);
  }

  private replacePage(): void {
    clearTimeout(this.pendingPageTimer);
    if (this.pendingPage !== undefined && !this.disposed) try { this.panel.webview.html = this.pendingPage; } catch { /* disposed */ }
    this.pendingPage = undefined;
  }

  private updateSidebarStats(): void {
    if (!this.parseResult) return;
    const harnesses = new Set<string>();
    for (const session of this.parseResult.sessions) {
      harnesses.add(session.harness);
    }
    saveSidebarStats({
      harnesses: Array.from(harnesses).sort(),
      savedAt: Date.now(),
    });
    DashboardSidebarProvider.instance?.refresh();
  }

  /** Authoritative skipped-file/line counts from the parse, sent with `dataReady` so the webview
   *  banner does not depend on a throttled progress tick (which never fires on a cache hit). */
  private skippedCounts(): { skippedFiles: number; skippedLines: number } {
    const w = this.parseResult?.parseWarnings;
    return { skippedFiles: w?.skippedFiles ?? 0, skippedLines: w?.skippedLines ?? 0 };
  }

  private async loadData(forceReload = false): Promise<void> {
    this.loading = true;
    const t0 = Date.now();
    // The handles names are parsed without from now on; a sign-in during the load must not mark them current.
    const handles = signedInHandlesKey();
    runtimeDebug('panel', 'loadData-start');
    const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

    // Throttle progress messages to the webview: at most once per 250ms, structural ones at once.
    const sendRaw = (progress: { phase: number; detail?: string; pct: number; sessions?: number; linesOfCode?: number; toolCalls?: number; imagesAnalyzed?: number; filesEdited?: number; requests?: number; workspacePlan?: string[]; workspaceDone?: string }) => {
      if (this.disposed) return;
      // Keep the latest totals with the replayed message, so a reloaded webview shows them even
      // when the last update (such as an analytics step) only carries the phase.
      this.lastProgress = { ...pickProgressTotals(this.lastProgress), ...progress };
      try {
        this.panel.webview.postMessage({ type: 'progress', ...progress });
      } catch {
        // Webview may have been disposed between the flag check and the call.
      }
    };
    const throttle = createProgressThrottle(sendRaw);
    const sendProgress = (progress: Parameters<typeof sendRaw>[0]) => {
      if (this.disposed) {
        throttle.dispose();
        return;
      }
      throttle.push(progress);
    };

    const safePost = (msg: Record<string, unknown>) => {
      if (this.disposed) return;
      try {
        this.panel.webview.postMessage(msg);
      } catch {
        // Webview disposed between check and call.
      }
    };

    const publishReady = () => {
      this.updateSidebarStats();
      this.dataReady = true;
      safePost({ type: 'dataReady', currentWorkspace: openWorkspaceName(), ...this.skippedCounts() });
      const pendingMessages = this.pendingMessages;
      this.pendingMessages = [];
      for (const message of pendingMessages) this.handleMessage(message);
    };

    try {
      if (forceReload) {
        clearCache();
        clearCatalogCache();
        panelCache.clear();
      } else if (!panelCache.current) {
        // Signed in or out since: kept workspace names may hold a handle, so parse again (the disk cache is re-checked).
        panelCache.clear();
      }
      if (panelCache.analyzerInstance && panelCache.result) {
        runtimeDebug('panel', 'loadData-cache-hit');
        this.parseResult = panelCache.result;
        this.analyzer = panelCache.analyzerInstance;
        // Reopened during or after analytics: no parse runs, so send the totals the parse reported
        // (stored with the cache, so nothing is recounted here).
        const totals = { ...panelCache.totals, sessions: this.parseResult.sessions.length };
        sendProgress({ phase: 4, detail: 'Computing analytics', pct: 90, ...totals });
        await panelCache.analyticsReady;
        if (this.disposed) return;
        sendProgress({ phase: 5, detail: 'Ready', pct: 100, ...totals });
        publishReady();
        runtimeDebug('panel', 'sync-timing',
          `result=warm-cache totalMs=${Date.now() - t0} sessions=${this.parseResult.sessions.length}`);
        return;
      }

      sendProgress({ phase: 0, detail: 'Discovering log directories', pct: 0 });
      await flush();
      if (this.disposed) return;

      const tDiscover = Date.now();
      const dirs = findLogsDirs();
      const discoverMs = Date.now() - tDiscover;
      const hasExternal = hasExternalHarnessSources();
      runtimeDebug('panel', 'logs-dirs-found', `count=${dirs.length} external=${hasExternal}`);
      // External harnesses (Claude Code, Codex, OpenCode) are collected by the
      // parse worker independently of `dirs`, so only abort when no source of
      // any kind is present. Otherwise a host with e.g. only Claude Code logs
      // (and no VS Code/Copilot directories) would never load.
      if (dirs.length === 0 && !hasExternal) {
        runtimeDebug('panel', 'loadData-no-dirs');
        if (!this.disposed) {
          this.showPage(getErrorHtml('No AI coding session logs found. Looked for VS Code, GitHub Copilot (CLI and Xcode), Claude Code, Codex, and OpenCode sessions.'));
        }
        return;
      }

      const tParse = Date.now();
      this.parseResult = await parseAllLogsViaWorker(dirs, progress => sendProgress(progress));
      const parseMs = Date.now() - tParse;
      if (this.disposed) return;
      runtimeDebug('panel', 'parse-complete', `sessions=${this.parseResult.sessions.length} workspaces=${this.parseResult.workspaces.size}`);
      const sessionCount = this.parseResult.sessions.length;

      sendProgress({ phase: 4, detail: 'Building analyzer', pct: 90, sessions: sessionCount });
      await flush();
      if (this.disposed) return;

      const tAnalyzer = Date.now();
      this.analyzer = new Analyzer(this.parseResult.sessions, this.parseResult.editLocIndex, this.parseResult.workspaces);
      const analyzerMs = Date.now() - tAnalyzer;
      runtimeDebug('panel', 'analyzer-built', `elapsedMs=${Date.now() - t0}`);

      const tWarmUp = Date.now();
      const analyticsReady = this.analyzer.warmUp((_phase, detail, pct) => {
        sendProgress({
          phase: 4, detail, pct: 90 + pct / 10, sessions: sessionCount,
        });
      }, fork);
      const { sessions: _sessions, ...parseTotals } = pickProgressTotals(this.lastProgress);
      panelCache.store(this.parseResult, this.analyzer, analyticsReady, { totals: parseTotals, handles });
      await analyticsReady;
      const warmUpMs = Date.now() - tWarmUp;
      runtimeDebug('panel', 'warmUp-done', `elapsedMs=${Date.now() - t0}`);
      if (this.disposed) return;

      sendProgress({ phase: 5, detail: 'Ready', pct: 100, sessions: sessionCount });
      publishReady();
      const dataReadyMs = Date.now() - t0;
      runtimeDebug('panel', 'data-ready-sent', `elapsedMs=${dataReadyMs}`);

      // Local-only sync timing summary (issue #106 follow-up). Surfaces a single, parseable
      // breakdown of where a cold Sync spends wall-clock time in the "AI Engineer Coach"
      // output channel. Never leaves the machine — routed through the same runtimeDebug hook.
      runtimeDebug('panel', 'sync-timing',
        `result=cold totalMs=${Date.now() - t0} dataReadyMs=${dataReadyMs} ` +
        `discoverMs=${discoverMs} parseMs=${parseMs} analyzerMs=${analyzerMs} warmUpMs=${warmUpMs} ` +
        `sessions=${sessionCount} dirs=${dirs.length}`);
      if (this.disposed) return;

    } catch (error: unknown) {
      runtimeDebug('panel', 'loadData-error', error);
      if (this.analyzer && panelCache.analyzerInstance === this.analyzer) panelCache.clear();
      if (!this.disposed) {
        this.showPage(getErrorHtml(error instanceof Error ? error.message : 'Failed to load data'));
      }
    } finally {
      throttle.dispose();
      this.loading = false;
      this.loadCompletedAt = Date.now();
    }
  }

  private handleMessage(msg: unknown): void {
    if (this.disposed) return;
    if (typeof msg === 'object' && msg !== null && 'type' in msg && msg.type === 'ready') {
      runtimeDebug('panel', 'webview-ready', `dataReady=${this.dataReady}`);
      this.pageLoaded = true;
      if (this.pendingPage !== undefined) return this.replacePage();
      if (this.dataReady) {
        this.panel.webview.postMessage({ type: 'dataReady', currentWorkspace: openWorkspaceName(), ...this.skippedCounts() });
      } else if (this.lastProgress) {
        this.panel.webview.postMessage({ type: 'progress', ...this.lastProgress });
      }
      return;
    }
    if (!isRequestMessage(msg)) return;

    // Open external URLs from webview
    if (msg.method === 'openExternal') {
      this.handleOpenExternal(msg);
      return;
    }

    // Reveal the "AI Engineer Coach" output channel (e.g. from the skipped-history banner).
    if (msg.method === 'showOutput') {
      void vscode.commands.executeCommand('aiEngineerCoach.showOutput');
      postResponse(this.panel.webview, msg.id, { ok: true });
      return;
    }

    // Budget persistence — handled before data readiness check
    if (msg.method === 'saveModelBudgets' || msg.method === 'loadModelBudgets') {
      this.handleBudgetMessage(msg);
      return;
    }

    // Host capability probe — answered before data readiness so the webview can
    // gate AI features on whether GitHub Copilot's Auto model is usable.
    if (msg.method === 'getCapabilities') {
      void this.probeLlm().then((llm) => {
        if (this.disposed) return;
        this.sentLlm = llm;
        try { postResponse(this.panel.webview, msg.id, { host: 'vscode', llm }); } catch { /* disposed */ }
      });
      return;
    }

    if (this.requestService.tryHandle(msg)) return;

    if (!this.dataReady || !this.analyzer || !this.parseResult) {
      this.pendingMessages.push(msg);
      return;
    }

    const handler = getRpcHandler(msg.method);
    if (!handler) {
      if (!this.disposed) {
        try { postResponse(this.panel.webview, msg.id, errorResult(`Unknown method: ${msg.method}`)); } catch { /* disposed */ }
      }
      return;
    }

    try {
      const analyzer = this.analyzer;
      const parseResult = this.parseResult;
      const params = (msg.params ?? {}) as Record<string, unknown>;
      const result = handler(analyzer, parseResult, params);
      // Support async RPC handlers (e.g. getSessionDetail loads from disk)
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        (result as Promise<unknown>).then(
          (data) => {
            if (!this.disposed) {
              try { postResponse(this.panel.webview, msg.id, data); } catch { /* disposed */ }
            }
          },
          (error) => {
            if (!this.disposed) {
              try { postResponse(this.panel.webview, msg.id, errorResult(error instanceof Error ? error.message : 'Internal error')); } catch { /* disposed */ }
            }
          },
        );
      } else {
        if (!this.disposed) {
          try { postResponse(this.panel.webview, msg.id, result); } catch { /* disposed */ }
        }
      }
    } catch (error: unknown) {
      const data = errorResult(error instanceof Error ? error.message : 'Internal error');
      if (!this.disposed) {
        try { postResponse(this.panel.webview, msg.id, data); } catch { /* disposed */ }
      }
    }
  }

  private probeLlm(): Promise<boolean> {
    const probe = this.probeChain.then(() => isCopilotModelAvailable(CAPABILITY_PROBE_TIMEOUT_MS));
    this.probeChain = probe.catch(() => undefined);
    return probe;
  }

  /** Re-probe after a model change (e.g. Copilot sign-in/out) and push only real flips. */
  private refreshCapabilities(): void {
    void this.probeLlm().then((llm) => {
      if (this.disposed || this.sentLlm === undefined || llm === this.sentLlm) return;
      this.sentLlm = llm;
      runtimeDebug('panel', 'capabilities-changed', `llm=${llm}`);
      const message: HostCapabilitiesMessage = { type: 'capabilities', host: 'vscode', llm };
      try { void this.panel.webview.postMessage(message); } catch { /* disposed */ }
    });
  }

  private handleOpenExternal(msg: Extract<WebviewMessage, { type: 'request' }>): void {
    const url = (msg.params as Record<string, unknown> | undefined)?.url;
    if (isSafeExternalHttpsUrl(url)) {
      void vscode.env.openExternal(vscode.Uri.parse(url));
      try { postResponse(this.panel.webview, msg.id, { ok: true }); } catch { /* disposed */ }
    } else {
      try { postResponse(this.panel.webview, msg.id, errorResult('Invalid external URL')); } catch { /* disposed */ }
    }
  }

  private static readonly BUDGET_STATE_KEY = 'modelBudgets';

  private handleBudgetMessage(msg: Extract<WebviewMessage, { type: 'request' }>): void {
    if (msg.method === 'saveModelBudgets') {
      const budgets = (msg.params as Record<string, unknown>)?.budgets;
      this.globalState.update(DashboardPanel.BUDGET_STATE_KEY, budgets).then(
        () => { if (!this.disposed) try { postResponse(this.panel.webview, msg.id, { ok: true }); } catch { /* disposed */ } },
        () => { if (!this.disposed) try { postResponse(this.panel.webview, msg.id, errorResult('Failed to save budgets')); } catch { /* disposed */ } },
      );
    } else {
      const budgets = this.globalState.get<Record<string, number>>(DashboardPanel.BUDGET_STATE_KEY, {});
      if (!this.disposed) try { postResponse(this.panel.webview, msg.id, budgets); } catch { /* disposed */ }
    }
  }

  private dispose(): void {
    runtimeDebug('panel', 'dispose');
    this.disposed = true;
    clearTimeout(this.pendingPageTimer);
    DashboardPanel.instance = undefined;
    this.panel.dispose();
    for (const disposable of this.disposables) disposable.dispose();
    this.disposables.length = 0;
  }
}
