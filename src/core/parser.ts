/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Parser orchestration and cache-backed entry points. */

import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { Workspace } from './types';
import { ParseContext, prefetchCache, stripSingleSession, maybeForceGc, recordFailedFile, resetParseWarnings, resetParseTiming, getParseTiming, getParseWarningCounts, addParseTimingState, addParseWarningCounts, appendParseWarnings, signedInHandlesKey } from './parser-shared';
import { LOAD_PHASES, phasePct, SLOW_ITEM_MS, type LoadItem, type LoadItemKind } from './load-phases';
import { displayFolderName, hideAccountName, shortenHomePath } from './display-path';
import { EditLocIndex, replayEditLocOps } from './edit-loc-diff';
import { getMemoryCache, setMemoryCache, computeDirMetasAsync, loadCacheData, saveCacheData, findStaleDirs, clearCache, stripSessionsForMemory } from './cache';
import type { CacheData, DirMetas, ParseResult, SessionSource } from './cache';
import { isCopilotSessionStateDir } from './cache-fingerprint';
import { findVsCodeDirs, scanVsCodeDirs, processWorkspaceEntry, processWorkspaceEntryAsync, harnessFromPath } from './parser-vscode';
import { computeSessionTotals, createRunningTotals, type SessionTotals } from './session-totals';
import { findXcodeDirs, parseXcodeDatabases, parseXcodeDatabasesAsync } from './parser-xcode';
import { clearExternalSources, collectExternalHarnessesAsync, collectExternalHarnessesSync, EXTERNAL_HARNESS_NAMES, EXTERNAL_HARNESS_SET } from './parser-harnesses';
import { replayMapOps } from './parse-journal';
import type { ShardItem, ShardItemResult, ShardRunner } from './parse-shard';
import { warnCore } from './log';
import { runtimeDebug } from './runtime-debug';
import { sortParseResult } from './parse-order';

export type { ParseResult };
export { clearCache };

export interface LoadProgress {
  phase: number;
  detail?: string;
  pct: number;
  sessions?: number;
  /** Running total of AI-generated lines of code discovered so far. */
  linesOfCode?: number;
  /** Running total of tool calls discovered so far. */
  toolCalls?: number;
  /** Running total of images analyzed by the AI (from variableKinds.image). */
  imagesAnalyzed?: number;
  /** Running total of unique files edited by AI. */
  filesEdited?: number;
  /** Running total of requests (turns) discovered so far. */
  requests?: number;
  /** Sent once at the start of phase 2: ordered workspace keys for the loading grid. */
  workspacePlan?: string[];
  /** Sent after each workspace is processed so the loading grid can mark it complete. */
  workspaceDone?: string;
  /** The workspace or session being read (status `reading`) or just finished, for the loading
   *  screen's "Workspace N of T" line and activity table. Carries display paths only. */
  item?: LoadItem;
  /** Live runtime telemetry of the parse worker process (issue #106). Lets the loading UI
   *  surface the resource pressure that drives parse load: heap, RSS, file buffers, CPU. */
  telemetry?: ParseTelemetry;
}

/** A live snapshot of the parse worker's resource usage, surfaced on the loading screen. */
export interface ParseTelemetry {
  /** Resident set size (total process memory) in MB. */
  rssMB: number;
  /** V8 heap currently in use, in MB. */
  heapUsedMB: number;
  /** V8 heap ceiling (the `--max-old-space-size` cap) in MB; the OOM threshold. */
  heapLimitMB: number;
  /** Off-heap bytes — external + ArrayBuffers — in MB. This is dominated by the raw
   *  session-file text held in memory while parsing, so it tracks load directly. */
  fileBufMB: number;
  /** Worker CPU utilization since the previous sample, as a percentage (0–100). */
  cpuPct: number;
  /** Count of files that failed to parse entirely so far (read error / no usable content). */
  skippedFiles: number;
  /** Count of malformed lines skipped inside otherwise-readable files so far. */
  skippedLines: number;
}

export type ProgressCallback = (p: LoadProgress) => void;

export { LOAD_PHASES };

function yieldToLoop(): Promise<void> {
  return new Promise(r => setImmediate(r));
}

function withTimeout<T>(task: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([
    task,
    new Promise<null>(r => setTimeout(() => r(null), ms)),
  ]);
}

const pct = phasePct;

/** A display-safe progress item: home folder shortened to `~`, folder name split out. */
function loadItem(
  kind: LoadItemKind,
  position: { index: number; total: number },
  rawPath: string,
  done?: { ms: number; sessions: number; skipped: boolean },
): LoadItem {
  const { index, total } = position;
  const home = os.homedir();
  const shown = hideAccountName(shortenHomePath(rawPath, home), path.basename(home));
  const item: LoadItem = { kind, index, total, folder: displayFolderName(shown), path: shown, status: 'reading' };
  if (done) {
    item.ms = done.ms;
    item.sessions = done.sessions;
    item.status = done.skipped ? 'skipped' : done.ms > SLOW_ITEM_MS ? 'slow' : 'parsed';
  }
  return item;
}

/** The "workspace N/T: <path>" detail text, with the path in display form. */
function itemDetail(item: LoadItem, suffix = ''): string {
  return `${item.kind === 'cli-session' ? 'session' : 'workspace'} ${item.index}/${item.total}: ${item.path}${suffix}`;
}

export function findLogsDirs(): string[] {
  return [...findVsCodeDirs(), ...findXcodeDirs()];
}

function partitionDirs(logsDirs: string[]): { vsCodeDirs: string[]; xcodeDirs: string[] } {
  const vsCodeDirs: string[] = [];
  const xcodeDirs: string[] = [];
  for (const d of logsDirs) {
    if (d.includes(path.join('.config', 'github-copilot', 'xcode'))) xcodeDirs.push(d);
    else vsCodeDirs.push(d);
  }
  return { vsCodeDirs, xcodeDirs };
}

const PREFETCH_TIMEOUT_MS = 15_000;
const MAX_PREFETCH_FILES = 600;
// During a cold parse the growing sessions array competes with the prefetch buffer for heap.
// Cap look-ahead lower so prefetch can't add hundreds of MB of file contents on top of the
// session accumulation (issue #106). 100 still gives enough overlap for I/O pipelining.
const COLD_PARSE_MAX_PREFETCH_FILES = 100;
const MAX_PREFETCH_FILE_SIZE = 20 * 1024 * 1024;
// Cap the *total* bytes a single prefetch batch may hold in `prefetchCache`. Capping by file
// count alone is not enough: 100 files at up to 20 MB each is ~2 GB, and the next batch's
// prefetch runs concurrently (double-buffered), so file text alone could approach ~4 GB on top
// of the parse working set and OOM the worker (issue #106). A byte budget bounds the spike
// regardless of how large individual session files are.
const COLD_PARSE_MAX_PREFETCH_BYTES = 64 * 1024 * 1024;
const MAX_PREFETCH_BYTES = 1024 * 1024 * 1024;

async function prefetchBatch(
  workItems: { logsDir: string; wsId: string }[],
  maxFiles: number = MAX_PREFETCH_FILES,
  maxBytes: number = MAX_PREFETCH_BYTES,
): Promise<void> {
  const filePaths: string[] = [];

  await Promise.allSettled(workItems.map(async ({ logsDir, wsId }) => {
    const wsPath = path.join(logsDir, wsId);
    filePaths.push(path.join(wsPath, 'workspace.json'));

    try {
      const chatFiles = await fs.promises.readdir(path.join(wsPath, 'chatSessions'));
      for (const f of chatFiles) {
        if (filePaths.length >= maxFiles) break;
        if (f.endsWith('.json') || f.endsWith('.jsonl')) {
          filePaths.push(path.join(wsPath, 'chatSessions', f));
        }
      }
    } catch { /* no chatSessions dir */ }

    try {
      const editDirs = await fs.promises.readdir(path.join(wsPath, 'chatEditingSessions'));
      for (const d of editDirs) {
        if (filePaths.length >= maxFiles) break;
        filePaths.push(path.join(wsPath, 'chatEditingSessions', d, 'state.json'));
      }
    } catch { /* no editDir */ }
  }));

  if (filePaths.length === 0) return;

  // Stat first so we can enforce a total-byte budget before reading any content into memory.
  const sized = await Promise.all(
    filePaths.map(async fp => {
      const stat = await fs.promises.stat(fp).catch(() => null);
      return { fp, size: stat ? stat.size : -1 };
    }),
  );

  let budget = maxBytes;
  const toRead: string[] = [];
  for (const { fp, size } of sized) {
    if (size < 0 || size > MAX_PREFETCH_FILE_SIZE) continue;
    if (size > budget) continue;
    budget -= size;
    toRead.push(fp);
  }

  if (toRead.length === 0) return;

  const readPromise = Promise.allSettled(
    toRead.map(async fp => {
      const content = await fs.promises.readFile(fp, 'utf-8').catch(() => null);
      if (content !== null) prefetchCache.set(fp, content);
    }),
  );
  await withTimeout(readPromise, PREFETCH_TIMEOUT_MS);
}

const BATCH_SIZE = 32;

function toDateStr(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function makeWorkspaceGroupKey(harness: string, wsId: string): string {
  return `${harness}::${wsId}`;
}

function makeWorkspaceProgressKey(workspaceKey: string, wsId: string, order: number, date?: string, size = 0): string {
  return JSON.stringify({ order, date: date ?? null, wsId, workspaceKey, size });
}

async function collectWorkspaceSessionTiles(
  logsDir: string,
  wsId: string,
  fallbackMtime: number,
): Promise<Array<{ mtime: number; size: number; date?: string }>> {
  const tiles: Array<{ mtime: number; size: number; date?: string }> = [];
  const chatDir = path.join(logsDir, wsId, 'chatSessions');

  try {
    const entries = await fs.promises.readdir(chatDir, { withFileTypes: true });
    const files = entries.filter(entry => entry.isFile() && (entry.name.endsWith('.json') || entry.name.endsWith('.jsonl')));
    const stats = await Promise.allSettled(files.map(async entry => {
      const stat = await fs.promises.stat(path.join(chatDir, entry.name));
      return { mtime: stat.mtimeMs, size: stat.size, date: stat.mtimeMs > 0 ? toDateStr(stat.mtimeMs) : undefined };
    }));
    for (const result of stats) {
      if (result.status === 'fulfilled') tiles.push(result.value);
    }
  } catch { /* no chat sessions dir */ }

  if (tiles.length === 0) {
    tiles.push({ mtime: fallbackMtime, size: 0, date: fallbackMtime > 0 ? toDateStr(fallbackMtime) : undefined });
  }

  tiles.sort((a, b) => a.mtime - b.mtime || a.size - b.size);
  return tiles;
}

type ReportProgress = (p: Partial<LoadProgress> & { phase: number }) => void;

type WorkspaceEntryProgress = NonNullable<Parameters<typeof processWorkspaceEntryAsync>[4]>;

type CacheHitResult = { result: ParseResult; dirMetas: DirMetas };

function hasHostEditUri(files: Map<string, unknown>): boolean {
  return [...files.keys()].some(file =>
    /^[A-Za-z][A-Za-z0-9+.-]+:/.test(file) && !/^[A-Za-z]:[\\/]/.test(file),
  );
}

/**
 * External sessions are refreshed independently of the VS Code directory cache. Remove their
 * prior harness-derived deltas, but retain host-level URI deltas for correlated Claude turns.
 */
function removeRefreshableExternalEditLocs(
  sessions: import('./types').Session[],
  editLocIndex: EditLocIndex,
): void {
  for (const session of sessions) {
    if (!EXTERNAL_HARNESS_SET.has(session.harness)) continue;
    for (const request of session.requests) {
      const files = editLocIndex.get(request.requestId);
      if (!files) continue;
      if (session.harness !== 'Claude' || (files.size > 0 && !hasHostEditUri(files))) {
        editLocIndex.delete(request.requestId);
      }
    }
  }
}

/**
 * Remove the sessions that every load re-reads from disk instead of the cache: Xcode sessions,
 * and external Claude/Codex/OpenCode sessions. Their index entries go too, as do the workspace
 * entries that only they referenced, so re-collecting rebuilds them exactly as a cold parse would
 * and drops the ones whose source is gone. Copilot CLI/App sessions stay: the directory metadata
 * of their session folders tells which ones changed.
 */
function removeRecollectedSessions(result: ParseResult): void {
  removeRefreshableExternalEditLocs(result.sessions, result.editLocIndex);
  const kept: import('./types').Session[] = [];
  const recollectedWorkspaceIds = new Set<string>();
  for (const session of result.sessions) {
    const isXcode = session.harness === 'Xcode';
    if (!isXcode && !EXTERNAL_HARNESS_SET.has(session.harness)) {
      kept.push(session);
      continue;
    }
    recollectedWorkspaceIds.add(session.workspaceId);
    result.sessionSourceIndex.delete(session.sessionId);
    if (isXcode) {
      for (const request of session.requests) result.editLocIndex.delete(request.requestId);
    }
  }
  for (const session of kept) recollectedWorkspaceIds.delete(session.workspaceId);
  for (const id of result.workspaces.keys()) {
    if (recollectedWorkspaceIds.has(id)) result.workspaces.delete(id);
  }
  result.sessions = kept;
}

/** The changed Copilot CLI/App session folders to read again, and the Xcode dirs that every load reads again. */
interface VolatilePlan {
  items: Array<{ logsDir: string; name: string; harness: string; workspaceKey: string }>;
  xcodeDirs: string[];
}

function planVolatileHarnesses(logsDirs: string[], changedPaths: Iterable<string> = []): VolatilePlan {
  const items: VolatilePlan['items'] = [];
  for (const wsPath of changedPaths) {
    const logsDir = path.dirname(wsPath);
    if (!isCopilotSessionStateDir(logsDir)) continue;
    const name = path.basename(wsPath);
    const harness = harnessFromPath(logsDir);
    items.push({ logsDir, name, harness, workspaceKey: makeWorkspaceGroupKey(harness, name) });
  }
  return { items, xcodeDirs: partitionDirs(logsDirs).xcodeDirs };
}

function volatilePlanKeys(plan: VolatilePlan, startOrder: number): string[] {
  return plan.items.map((item, i) => makeWorkspaceProgressKey(item.workspaceKey, item.name, startOrder + i));
}

/** The path to show for a processed entry: the project folder of the sessions it added (CLI
 *  sessions carry it; VS Code chat sessions keep it in the source index), else the name the
 *  parser resolved. */
function entryDisplaySource(
  parsed: Pick<ParseContext, 'sessions' | 'sessionSourceIndex' | 'workspaceRoots'>,
  before: number,
  entry: { wsId: string; wsName: string },
): string {
  for (let i = before; i < parsed.sessions.length; i++) {
    const session = parsed.sessions[i];
    const root = session.workspaceRootPath ?? parsed.sessionSourceIndex.get(session.sessionId)?.workspaceRootPath;
    if (root) return root;
  }
  // No session named its folder (for example a workspace without sessions): the folder the
  // workspace was opened on, then the resolved name. The name alone would show a home-folder
  // workspace by the user name.
  return parsed.workspaceRoots?.get(entry.wsId) ?? entry.wsName;
}

/** Progress while one re-read session streams (a large `events.jsonl` can take seconds): a
 *  `reading` item, with the percentage moved within that session's share of the step. */
function readingReporter(
  onProgress: ProgressCallback | undefined,
  result: ParseResult,
  position: { index: number; total: number },
  at: (fraction: number) => number,
): WorkspaceEntryProgress | undefined {
  if (!onProgress) return undefined;
  return (progress) => {
    const item = loadItem('cli-session', position, progress.rootPath ?? progress.wsName);
    const within = progress.total > 0 ? progress.completed / progress.total : 0;
    onProgress({
      phase: 2,
      detail: `${itemDetail(item)} — ${progress.detail}`,
      pct: at((position.index - 1 + within) / position.total),
      sessions: result.sessions.length,
      item,
    });
  };
}

/** Re-read the volatile sessions with countable progress inside phase 2. `range` is the slice
 *  of phase 2 this step fills, so a step that follows other phase-2 work never moves the
 *  percentage backwards. */
async function collectVolatileHarnesses(
  plan: VolatilePlan,
  result: ParseResult,
  onProgress?: ProgressCallback,
  range: { from: number; to: number; announcePlan: boolean } = { from: 0, to: 1, announcePlan: true },
): Promise<void> {
  const ctx: ParseContext = { ...result, aiLoc: 0, workspaceRoots: new Map() };
  const total = plan.items.length;
  const at = (fraction: number): number => pct(2, range.from + (range.to - range.from) * fraction);
  const running = createRunningTotals(result.editLocIndex);
  for (const session of result.sessions) running.add(session);
  if (onProgress && total > 0) {
    onProgress({
      phase: 2,
      detail: `Re-reading ${total} Copilot CLI and App session${total === 1 ? '' : 's'}`,
      pct: at(0),
      sessions: result.sessions.length,
      ...running.snapshot(),
      ...(range.announcePlan ? { workspacePlan: volatilePlanKeys(plan, 0) } : {}),
    });
    await yieldToLoop();
  }
  for (let i = 0; i < total; i++) {
    const { logsDir, name, harness, workspaceKey } = plan.items[i];
    const start = Date.now();
    const before = result.sessions.length;
    const skippedBefore = getParseWarningCounts().skippedFiles;
    const wsName = await processWorkspaceEntryAsync(logsDir, name, harness, ctx, readingReporter(onProgress, result, { index: i + 1, total }, at));
    for (let s = before; s < result.sessions.length; s++) running.add(result.sessions[s]);
    if (onProgress) {
      const item = loadItem('cli-session', { index: i + 1, total }, entryDisplaySource(ctx, before, { wsId: name, wsName: wsName || name }), {
        ms: Date.now() - start,
        sessions: result.sessions.length - before,
        skipped: getParseWarningCounts().skippedFiles > skippedBefore,
      });
      onProgress({
        phase: 2,
        detail: itemDetail(item),
        pct: at((i + 1) / total),
        sessions: result.sessions.length,
        ...running.snapshot(),
        workspaceDone: workspaceKey,
        item,
      });
    }
    if (i % 8 === 7) await yieldToLoop();
  }
  await collectXcode(plan.xcodeDirs, result.workspaces, result.sessions, result.editLocIndex, onProgress, result.sessionSourceIndex);
}

async function collectCachedSources(
  plan: VolatilePlan,
  result: ParseResult,
  onProgress?: ProgressCallback,
  range: { from: number; to: number; announcePlan: boolean } = { from: 0, to: 1, announcePlan: true },
): Promise<void> {
  if (!coldParseRunner) {
    await collectVolatileHarnesses(plan, result, onProgress, range);
    await collectExternalHarnesses(result.workspaces, result.sessions, result.editLocIndex, onProgress, result.sessionSourceIndex);
    return;
  }

  const volatileWork: WorkspaceWorkItem[] = plan.items.map(item => ({
    logsDir: item.logsDir,
    wsId: item.name,
    harness: item.harness,
    mtime: 0,
    workspaceKey: item.workspaceKey,
    sessionTiles: [],
  }));
  const weights = await workItemWeights(volatileWork);
  const items: ShardItem[] = volatileWork.map((item, index) => ({
    kind: 'workspace',
    index,
    weight: weights[index],
    logsDir: item.logsDir,
    wsId: item.wsId,
    harness: item.harness,
  }));
  const externalStart = items.length;
  for (const [index, name] of EXTERNAL_HARNESS_NAMES.entries()) {
    items.push({ kind: 'harness', index: externalStart + index, weight: Number.MAX_SAFE_INTEGER, name });
  }

  const total = plan.items.length;
  const at = (fraction: number): number => pct(2, range.from + (range.to - range.from) * fraction);
  if (onProgress && total > 0) {
    onProgress({
      phase: 2,
      detail: `Re-reading ${total} Copilot CLI and App session${total === 1 ? '' : 's'}`,
      pct: at(0),
      sessions: result.sessions.length,
      ...computeSessionTotals(result.sessions, result.editLocIndex),
      ...(range.announcePlan ? { workspacePlan: volatilePlanKeys(plan, 0) } : {}),
    });
    await yieldToLoop();
  }

  const shardResults = new Array<ShardItemResult | undefined>(items.length);
  const progressEditLocIndex: EditLocIndex = new Map(
    [...result.editLocIndex].map(([requestId, files]) => [
      requestId,
      new Map([...files].map(([file, delta]) => [file, { ...delta }])),
    ]),
  );
  const running = createRunningTotals(progressEditLocIndex);
  for (const session of result.sessions) running.add(session);
  const ctx: ParseContext = { ...result, aiLoc: 0, workspaceRoots: new Map() };
  let completed = 0;
  let addedSessions = 0;
  await coldParseRunner(items, shardResult => {
    shardResults[shardResult.index] = shardResult;
    addParseWarningCounts(shardResult.warnings);
    if (shardResult.index >= total) return;

    replayEditLocOps(progressEditLocIndex, shardResult.editOps);
    for (const session of shardResult.sessions) running.add(session);
    addedSessions += shardResult.sessions.length;
    completed++;
    const item = plan.items[shardResult.index];
    const progressItem = loadItem('cli-session', { index: shardResult.index + 1, total }, shardResult.displaySource, {
      ms: shardResult.ms,
      sessions: shardResult.sessions.length,
      skipped: shardResult.failed || shardResult.warnings.failedFiles > 0,
    });
    onProgress?.({
      phase: 2,
      detail: itemDetail(progressItem),
      pct: at(completed / total),
      sessions: result.sessions.length + addedSessions,
      ...running.snapshot(),
      workspaceDone: item.workspaceKey,
      item: progressItem,
    });
  });

  for (let index = 0; index < total; index++) {
    const shardResult = shardResults[index];
    if (!shardResult) throw new Error(`cached parse shard result ${index} is missing`);
    applyShardResult(ctx, shardResult);
  }
  await collectXcode(plan.xcodeDirs, result.workspaces, result.sessions, result.editLocIndex, onProgress, result.sessionSourceIndex);
  clearExternalSources(result.sessionSourceIndex);
  for (let index = externalStart; index < items.length; index++) {
    const shardResult = shardResults[index];
    if (!shardResult) throw new Error(`cached parse shard result ${index} is missing`);
    const harnessIndex = index - externalStart;
    onProgress?.({
      phase: 3,
      detail: EXTERNAL_HARNESS_NAMES[harnessIndex],
      pct: pct(3, harnessIndex / EXTERNAL_HARNESS_NAMES.length),
      sessions: result.sessions.length,
    });
    await yieldToLoop();
    applyShardResult(ctx, shardResult);
    await yieldToLoop();
  }
}

async function reportWorkspaceProgress(
  onProgress: ProgressCallback | undefined,
  progress: { processed: number; totalDirs: number; displaySource: string; elapsed: number; sessions: number; added: number; skipped: boolean; workspaceKey: string },
  totals: SessionTotals,
): Promise<void> {
  const { processed, totalDirs, displaySource, elapsed, sessions, added, skipped, workspaceKey } = progress;
  const shouldYield = elapsed > 2000 || processed % 4 === 0 || processed === totalDirs;
  const suffix = elapsed > 2000 ? ` (${(elapsed / 1000).toFixed(1)}s)` : '';
  if (onProgress) {
    const item = loadItem('workspace', { index: processed, total: totalDirs }, displaySource, { ms: elapsed, sessions: added, skipped });
    onProgress({
      phase: 2,
      detail: itemDetail(item, suffix),
      pct: pct(2, processed / totalDirs),
      sessions,
      linesOfCode: totals.linesOfCode,
      toolCalls: totals.toolCalls,
      imagesAnalyzed: totals.imagesAnalyzed,
      filesEdited: totals.filesEdited,
      requests: totals.requests,
      workspaceDone: workspaceKey,
      item,
    });
  }
  if (shouldYield) await yieldToLoop();
}

/** Phase 1 is done once the cache is read: report it before the volatile re-read starts, so
 *  phases arrive in order and the percentage only moves forward. */
function reportCacheLoaded(report: ReportProgress, result: ParseResult, source: 'memory' | 'disk'): void {
  const count = result.sessions.length;
  report({
    phase: 1,
    detail: `Loaded ${count.toLocaleString('en-US')} cached session${count === 1 ? '' : 's'} from ${source}`,
    pct: pct(1, 1),
    sessions: count,
    ...computeSessionTotals(result.sessions, result.editLocIndex),
  });
}

/** Final totals over every session, sent once the parse is complete. The external-harness step
 *  reports counts only, so without this the loading screen's last counters would leave out
 *  Claude, Codex and OpenCode sessions. */
function reportParseTotals(report: ReportProgress, result: ParseResult): void {
  const count = result.sessions.length;
  report({
    phase: 3,
    detail: `Found ${count.toLocaleString('en-US')} session${count === 1 ? '' : 's'}`,
    pct: pct(3, 1),
    sessions: count,
    ...computeSessionTotals(result.sessions, result.editLocIndex),
  });
}

async function tryMemoryCache(
  logsDirs: string[],
  currentMetas: DirMetas,
  onProgress: ProgressCallback | undefined,
  report: ReportProgress,
): Promise<CacheHitResult | null> {
  const mem = getMemoryCache();
  if (!mem) return null;

  const { stale, removed } = findStaleDirs(currentMetas, mem.dirMetas);
  if (stale.size !== 0 || removed.size !== 0) return null;

  removeRecollectedSessions(mem.result);
  reportCacheLoaded(report, mem.result, 'memory');
  await collectCachedSources(planVolatileHarnesses(logsDirs), mem.result, onProgress);
  sortParseResult(mem.result);
  reportParseTotals(report, mem.result);
  return { result: mem.result, dirMetas: currentMetas };
}

async function tryDiskCache(
  logsDirs: string[],
  currentMetas: DirMetas,
  cached: CacheData,
  onProgress: ProgressCallback | undefined,
  report: ReportProgress,
): Promise<CacheHitResult | null> {
  const { stale, removed } = findStaleDirs(currentMetas, cached.dirMetas);
  if (stale.size !== 0 || removed.size !== 0) return null;

  removeRecollectedSessions(cached.result);
  reportCacheLoaded(report, cached.result, 'disk');
  await collectCachedSources(planVolatileHarnesses(logsDirs), cached.result, onProgress);
  sortParseResult(cached.result);
  setMemoryCache(cached.result, currentMetas);
  runtimeDebug('parser', 'disk-cache-hit', `sessions=${cached.result.sessions.length}`);
  reportParseTotals(report, cached.result);
  return { result: cached.result, dirMetas: currentMetas };
}

interface WorkspaceWorkItem {
  logsDir: string;
  wsId: string;
  harness: string;
  mtime: number;
  workspaceKey: string;
  sessionTiles: Array<{ mtime: number; size: number; date?: string }>;
}

/** Enumerate workspace folders, stat them for dates, and collect their session tiles, sorted chronologically. */
async function buildWorkspaceWorkList(
  entries: { logsDir: string; dirEntries: fs.Dirent[] }[],
): Promise<WorkspaceWorkItem[]> {
  const work: WorkspaceWorkItem[] = [];
  for (const { logsDir, dirEntries } of entries) {
    const harness = harnessFromPath(logsDir);
    for (const d of dirEntries) work.push({ logsDir, wsId: d.name, harness, mtime: 0, workspaceKey: makeWorkspaceGroupKey(harness, d.name), sessionTiles: [] });
  }

  // Stat workspace directories in parallel to get modification dates for the calendar view
  await Promise.allSettled(work.map(async (item) => {
    try {
      const stat = await fs.promises.stat(path.join(item.logsDir, item.wsId));
      item.mtime = stat.mtimeMs;
    } catch { /* leave as 0 */ }
  }));

  await Promise.allSettled(work.map(async (item) => {
    item.sessionTiles = await collectWorkspaceSessionTiles(item.logsDir, item.wsId, item.mtime);
  }));

  // Sort by date so the loading graph fills in chronologically
  work.sort((a, b) => a.mtime - b.mtime);
  return work;
}

/** Flatten the work list into the ordered loading-plan keys consumed by the webview grid. */
function buildWorkspacePlan(work: WorkspaceWorkItem[]): string[] {
  const planItems: string[] = [];
  let planOrder = 0;
  for (const item of work) {
    for (const tile of item.sessionTiles) {
      planItems.push(makeWorkspaceProgressKey(item.workspaceKey, item.wsId, planOrder++, tile.date, tile.size));
    }
  }
  return planItems;
}

async function processWorkspaces(
  entries: { logsDir: string; dirEntries: fs.Dirent[] }[],
  totalDirs: number,
  ctx: ParseContext,
  onProgress?: ProgressCallback,
  isColdParse = true,
): Promise<void> {
  const effectiveMaxPrefetch = isColdParse
    ? Math.min(COLD_PARSE_MAX_PREFETCH_FILES, MAX_PREFETCH_FILES)
    : MAX_PREFETCH_FILES;
  const effectiveMaxPrefetchBytes = isColdParse ? COLD_PARSE_MAX_PREFETCH_BYTES : MAX_PREFETCH_BYTES;
  const tWorkList = Date.now();
  const work = await buildWorkspaceWorkList(entries);
  const workListMs = Date.now() - tWorkList;
  const planItems = buildWorkspacePlan(work);

  // Phase-2 gap attribution (issue #106 follow-up). The cold-parse-breakdown showed the actual
  // file parsing is a small fraction of phase 2; these accumulators reveal where the rest of the
  // wall-clock goes (workspace listing vs prefetch I/O wait vs per-workspace processing).
  let prefetchWaitMs = 0;
  let entryWallMs = 0;

  // Build the workspace-level loading plan in processing order.
  if (onProgress && planItems.length > 0) {
    onProgress({
      phase: 2,
      detail: `Scanning ${totalDirs} workspace folders for sessions`,
      pct: pct(2, 0),
      sessions: ctx.sessions.length,
      workspacePlan: planItems,
    });
    await yieldToLoop();
  }

  let processed = 0;
  let lastLocIndex = 0;
  let strippedUpTo = 0;
  const running = createRunningTotals(ctx.editLocIndex);

  function foldNewSessions(): void {
    for (; lastLocIndex < ctx.sessions.length; lastLocIndex++) running.add(ctx.sessions[lastLocIndex]);
  }

  try {
    for (let i = 0; i < work.length; i += BATCH_SIZE) {
      const batch = work.slice(i, i + BATCH_SIZE);
      const nextBatch = work.slice(i + BATCH_SIZE, i + BATCH_SIZE * 2);

      if (i === 0) {
        const tPre = Date.now();
        await prefetchBatch(batch, effectiveMaxPrefetch, effectiveMaxPrefetchBytes);
        prefetchWaitMs += Date.now() - tPre;
      }

      const nextPrefetch = nextBatch.length > 0 ? prefetchBatch(nextBatch, effectiveMaxPrefetch, effectiveMaxPrefetchBytes) : Promise.resolve();

      let lastWsName = '';
      for (const { logsDir, wsId, harness, workspaceKey } of batch) {
        const start = Date.now();
        const before = ctx.sessions.length;
        const skippedBefore = getParseWarningCounts().skippedFiles;
        let failed = false;
        try {
          lastWsName = await processWorkspaceEntryAsync(logsDir, wsId, harness, ctx, (progress) => {
            if (!onProgress) return;
            const totals = running.snapshot();
            const item = loadItem('workspace', { index: processed + 1, total: totalDirs }, progress.rootPath ?? progress.wsName);
            onProgress({
              phase: 2,
              detail: `${itemDetail(item)} — ${progress.detail}`,
              pct: pct(2, (processed + (progress.completed / progress.total)) / totalDirs),
              sessions: ctx.sessions.length,
              linesOfCode: totals.linesOfCode,
              toolCalls: totals.toolCalls,
              imagesAnalyzed: totals.imagesAnalyzed,
              filesEdited: totals.filesEdited,
              requests: totals.requests,
              item,
            });
          });
        } catch (e) {
          lastWsName = wsId;
          failed = true;
          recordFailedFile('parser', logsDir, e);
        }
        const elapsed = Date.now() - start;
        entryWallMs += elapsed;

        // Incrementally compute stats from newly added sessions
        foldNewSessions();

        // Eagerly strip the heavy text (responseText, oversized messageText) from sessions as
        // soon as their stats are computed, instead of holding every session's full content in
        // heap until the end of the cold parse. With large histories the all-at-once retention
        // pushed the worker's RSS past Electron/Chromium's ~2GB allocator OOM ceiling, which
        // hard-aborts the process (exit 0xE0000008) below the V8 heap limit and bypasses Node's
        // fatal-error diagnostics (issue #106). The disk cache is serialized from the already
        // stripped sessions, so this changes peak memory only — not the parsed result.
        for (let si = strippedUpTo; si < ctx.sessions.length; si++) stripSingleSession(ctx.sessions[si]);
        strippedUpTo = ctx.sessions.length;

        processed++;
        await reportWorkspaceProgress(
          onProgress,
          {
            processed,
            totalDirs,
            displaySource: entryDisplaySource(ctx, before, { wsId, wsName: lastWsName }),
            elapsed,
            sessions: ctx.sessions.length,
            added: ctx.sessions.length - before,
            skipped: failed || getParseWarningCounts().skippedFiles > skippedBefore,
            workspaceKey,
          },
          running.snapshot(),
        );
      }

      const tWait = Date.now();
      await nextPrefetch;
      prefetchWaitMs += Date.now() - tWait;
      await yieldToLoop();
      // Backstop: reclaim any transient batch garbage before reading the next batch, keeping RSS
      // under Electron's ~2GB allocator OOM ceiling during large cold parses (issue #106).
      maybeForceGc();
    }
  } finally {
    prefetchCache.clear();
  }
  runtimeDebug('parser', 'phase2-attribution',
    `workspaces=${work.length} workListMs=${workListMs} prefetchWaitMs=${prefetchWaitMs} ` +
    `entryWallMs=${entryWallMs} totalMs=${Date.now() - tWorkList}`);
}

let coldParseRunner: ShardRunner | undefined;

/** Lets the parse worker run the cold parse in parallel shards. Without a runner the cold parse
 *  is serial. */
export function setColdParseRunner(runner: ShardRunner | undefined): void {
  coldParseRunner = runner;
}

/** The expected parse cost of each work item, from its file sizes. */
async function workItemWeights(work: WorkspaceWorkItem[]): Promise<number[]> {
  return Promise.all(work.map(async (item) => {
    let weight = item.sessionTiles.reduce((sum, tile) => sum + tile.size, 0);
    try {
      weight += (await fs.promises.stat(path.join(item.logsDir, item.wsId, 'events.jsonl'))).size;
    } catch { /* not a CLI session folder */ }
    return weight;
  }));
}

/** Harnesses go first: each one is a long item. */
const HARNESS_ITEM_WEIGHT = Number.MAX_SAFE_INTEGER;

function applyShardResult(ctx: ParseContext, result: ShardItemResult): void {
  replayMapOps(ctx.workspaces, result.workspaceOps);
  replayMapOps(ctx.sessionSourceIndex, result.sourceOps);
  if (ctx.workspaceRoots) replayMapOps(ctx.workspaceRoots, result.rootOps);
  replayEditLocOps(ctx.editLocIndex, result.editOps);
  for (const session of result.sessions) ctx.sessions.push(session);
  appendParseWarnings(result.warnings.warnings);
  addParseTimingState(result.timing);
}

interface ColdParseInput {
  entries: { logsDir: string; dirEntries: fs.Dirent[] }[];
  totalDirs: number;
  xcodeDirs: string[];
}

/** The parse items: the workspace folders in the serial order, then the external harnesses. */
async function shardItemsFor(work: WorkspaceWorkItem[]): Promise<ShardItem[]> {
  const weights = await workItemWeights(work);
  const items: ShardItem[] = work.map(({ logsDir, wsId, harness }, index) => ({ kind: 'workspace', index, weight: weights[index], logsDir, wsId, harness }));
  for (const [i, name] of EXTERNAL_HARNESS_NAMES.entries()) items.push({ kind: 'harness', index: work.length + i, weight: HARNESS_ITEM_WEIGHT, name });
  return items;
}

/** Reports progress as parallel reads finish, independently of the serial replay. */
function shardProgressReporter(work: WorkspaceWorkItem[], totalDirs: number, sessionsBefore: number, onProgress: ProgressCallback): (result: ShardItemResult) => void {
  const arrivalEditLocIndex: EditLocIndex = new Map();
  const running = createRunningTotals(arrivalEditLocIndex);
  const pending = new Set(EXTERNAL_HARNESS_NAMES);
  const totalItems = work.length + pending.size;
  const waiting = () => `Waiting for ${[...pending].join(', ')}`;
  let sessionCount = sessionsBefore;
  let processed = 0;
  let completed = 0;
  return (result) => {
    sessionCount += result.sessions.length;
    const progress = { phase: 2, pct: pct(2, ++completed / totalItems), sessions: sessionCount };
    if (result.index >= work.length) {
      const name = EXTERNAL_HARNESS_NAMES[result.index - work.length];
      pending.delete(name);
      onProgress({ ...progress, detail: `Scanned ${name}${pending.size ? `. ${waiting()}` : ''}` });
      return;
    }
    replayEditLocOps(arrivalEditLocIndex, result.editOps);
    for (const session of result.sessions) running.add(session);
    processed++;
    const item = loadItem('workspace', { index: processed, total: totalDirs }, result.displaySource, {
      ms: result.ms,
      sessions: result.sessions.length,
      skipped: result.failed || result.warnings.failedFiles > 0,
    });
    onProgress({
      ...progress,
      detail: itemDetail(item, result.ms > 2000 ? ` (${(result.ms / 1000).toFixed(1)}s)` : ''),
      ...running.snapshot(),
      workspaceDone: work[result.index].workspaceKey,
      item,
    });
    if (processed === work.length && pending.size) onProgress({ ...progress, detail: waiting() });
  };
}

/** The cold parse of the workspace folders, Xcode and the external harnesses, with the folders
 *  and harnesses parsed in parallel shards. The results are applied in the serial parse order,
 *  so the parse result is the same as the serial parse makes. */
async function parseColdInShards(input: ColdParseInput, ctx: ParseContext, runner: ShardRunner, onProgress?: ProgressCallback): Promise<void> {
  const tWorkList = Date.now();
  const work = await buildWorkspaceWorkList(input.entries);
  const planItems = buildWorkspacePlan(work);
  if (onProgress) {
    const sources = [...(work.length ? [`${work.length} workspace folders`] : []), ...EXTERNAL_HARNESS_NAMES];
    onProgress({
      phase: 2,
      detail: `Scanning ${sources.join(', ')}`,
      pct: pct(2, 0),
      sessions: ctx.sessions.length,
      workspacePlan: planItems.length ? planItems : undefined,
    });
    await yieldToLoop();
  }
  const items = await shardItemsFor(work);
  const workListMs = Date.now() - tWorkList;

  const results = new Array<ShardItemResult | undefined>(items.length);
  // Progress totals use the edit tallies in arrival order. The result uses the serial order.
  const reportResult = onProgress ? shardProgressReporter(work, input.totalDirs, ctx.sessions.length, onProgress) : undefined;
  const tShards = Date.now();
  await runner(items, (result) => {
    results[result.index] = result;
    addParseWarningCounts(result.warnings);
    reportResult?.(result);
  });
  const shardMs = Date.now() - tShards;

  const tApply = Date.now();
  const resultAt = (index: number): ShardItemResult => {
    const result = results[index];
    if (!result) throw new Error(`parse shard result ${index} is missing`);
    return result;
  };
  for (let i = 0; i < work.length; i++) applyShardResult(ctx, resultAt(i));
  const external = EXTERNAL_HARNESS_NAMES.map((_, i) => resultAt(work.length + i));
  // Xcode runs before the external results are applied, but their sessions were already reported.
  const onXcodeProgress = onProgress && ((p: LoadProgress) => onProgress({
    ...p, sessions: ctx.sessions.length + external.reduce((sum, result) => sum + result.sessions.length, 0),
  }));
  await collectXcode(input.xcodeDirs, ctx.workspaces, ctx.sessions, ctx.editLocIndex, onXcodeProgress, ctx.sessionSourceIndex);
  clearExternalSources(ctx.sessionSourceIndex);
  for (const result of external) applyShardResult(ctx, result);
  const slowest = results.filter((r): r is ShardItemResult => !!r).sort((x, y) => y.ms - x.ms).slice(0, 5)
    .map(r => `${r.index}:${r.ms}`).join(',');
  runtimeDebug('parser', 'phase2-attribution',
    `mode=shards workspaces=${work.length} workListMs=${workListMs} shardMs=${shardMs} applyMs=${Date.now() - tApply} totalMs=${Date.now() - tWorkList} slowest=${slowest}`);
}

/** The cold parse of all sources: in shards when the parse worker set a runner, else serially. */
async function parseColdSources(input: ColdParseInput, ctx: ParseContext, onProgress?: ProgressCallback): Promise<void> {
  if (coldParseRunner) {
    await parseColdInShards(input, ctx, coldParseRunner, onProgress);
    return;
  }
  await processWorkspaces(input.entries, input.totalDirs, ctx, onProgress);
  await collectXcode(input.xcodeDirs, ctx.workspaces, ctx.sessions, ctx.editLocIndex, onProgress, ctx.sessionSourceIndex);
  await collectExternalHarnesses(ctx.workspaces, ctx.sessions, ctx.editLocIndex, onProgress, ctx.sessionSourceIndex);
}

async function collectXcode(
  xcodeDirs: string[],
  workspaces: Map<string, Workspace>,
  sessions: import('./types').Session[],
  editLocIndex: EditLocIndex,
  onProgress?: ProgressCallback,
  sessionSourceIndex?: Map<string, SessionSource>,
): Promise<void> {
  if (xcodeDirs.length === 0) return;
  if (onProgress) onProgress({ phase: 3, detail: 'Xcode', pct: pct(3, 0), sessions: sessions.length });
  await yieldToLoop();
  for (const xcodeBase of xcodeDirs) {
    try {
      for (const s of await parseXcodeDatabasesAsync(xcodeBase, editLocIndex, sessionSourceIndex)) {
        sessions.push(s);
        if (!workspaces.has(s.workspaceId)) {
          workspaces.set(s.workspaceId, { id: s.workspaceId, name: s.workspaceName, path: xcodeBase });
        }
      }
    } catch (e) {
      warnCore('parser', 'Xcode scan failed', e);
    }
  }
  await yieldToLoop();
}

async function collectExternalHarnesses(
  workspaces: Map<string, Workspace>,
  sessions: import('./types').Session[],
  editLocIndex: EditLocIndex,
  onProgress?: ProgressCallback,
  sessionSourceIndex?: Map<string, SessionSource>,
): Promise<void> {
  let harnessFraction = 0;
  await collectExternalHarnessesAsync(workspaces, sessions, editLocIndex, {
    onHarnessStart: (name, index, total, sessionCount) => {
      harnessFraction = total > 0 ? index / total : 0;
      if (onProgress) onProgress({ phase: 3, detail: name, pct: pct(3, harnessFraction), sessions: sessionCount });
    },
    onHarnessDetail: (name, detail, sessionCount) => {
      if (onProgress) onProgress({ phase: 3, detail: `${name} ${detail}`, pct: pct(3, harnessFraction), sessions: sessionCount });
    },
    onHarnessError: (name, error) => {
      warnCore('parser', `${name} scan failed`, error);
    },
    yieldToLoop,
  }, sessionSourceIndex);
}

export function parseAllLogs(logsDirs: string[]): ParseResult {
  const workspaces = new Map<string, Workspace>();
  const sessions: import('./types').Session[] = [];
  const editLocIndex: EditLocIndex = new Map();
  const sessionSourceIndex = new Map<string, SessionSource>();
  const ctx: ParseContext = { workspaces, sessions, editLocIndex, sessionSourceIndex, aiLoc: 0 };

  const { vsCodeDirs, xcodeDirs } = partitionDirs(logsDirs);
  const { entries } = scanVsCodeDirs(vsCodeDirs);

  for (const { logsDir, dirEntries } of entries) {
    const harness = harnessFromPath(logsDir);
    for (const d of dirEntries) processWorkspaceEntry(logsDir, d.name, harness, ctx);
  }

  for (const xcodeBase of xcodeDirs) {
    for (const s of parseXcodeDatabases(xcodeBase, editLocIndex, sessionSourceIndex)) {
      sessions.push(s);
      if (!workspaces.has(s.workspaceId)) {
        workspaces.set(s.workspaceId, { id: s.workspaceId, name: s.workspaceName, path: xcodeBase });
      }
    }
  }

  collectExternalHarnessesSync(workspaces, sessions, editLocIndex, sessionSourceIndex);

  stripSessionsForMemory(sessions);
  const result: ParseResult = { workspaces, sessions, editLocIndex, sessionSourceIndex };
  sortParseResult(result);
  return result;
}

export async function parseAllLogsAsyncDetailed(
  logsDirs: string[],
  onProgress?: ProgressCallback,
): Promise<{ result: ParseResult; dirMetas: DirMetas; handles: string }> {
  // Names parsed from here on drop these handles; the caches are saved under them, not the ones at the end.
  const handles = signedInHandlesKey();

  const report: ReportProgress = (p) => {
    if (onProgress) onProgress({ detail: '', pct: pct(p.phase, 0), sessions: 0, ...p });
  };

  // Clear any warnings from a previous parse in this process (the worker is fresh per run, but
  // the in-process path can be invoked repeatedly).
  resetParseWarnings();
  resetParseTiming();

  // Emit the cold-parse sub-phase attribution once, just before returning, so a single run shows
  // exactly where phase-2 wall-clock went (issue #106 follow-up). Pure measurement.
  const logParseBreakdown = (mode: string): void => {
    const t = getParseTiming();
    runtimeDebug('parser', 'cold-parse-breakdown',
      `mode=${mode} chatMs=${t.chatMs} editMs=${t.editMs} cliMs=${t.cliMs} ` +
      `chatFiles=${t.chatFiles} editFiles=${t.editFiles} forcedGc=${t.forcedGc}`);
  };

  report({ phase: 1, detail: 'Computing directory fingerprints' });
  await yieldToLoop();
  const currentMetas = await computeDirMetasAsync(logsDirs);

  const memoryHit = await tryMemoryCache(logsDirs, currentMetas, onProgress, report);
  if (memoryHit) return { ...memoryHit, handles };

  report({ phase: 1, detail: 'Loading disk cache', pct: pct(1, 0.5) });
  await yieldToLoop();
  // Read once: the 150 MB file is the slowest part of a load that finds a changed folder.
  const cached = await loadCacheData();
  const diskHit = cached ? await tryDiskCache(logsDirs, currentMetas, cached, onProgress, report) : null;
  if (diskHit) return { ...diskHit, handles };

  if (cached) {
    const { stale, removed } = findStaleDirs(currentMetas, cached.dirMetas);

    const affectedWsIds = new Set<string>();
    for (const fullPath of [...stale, ...removed]) affectedWsIds.add(path.basename(fullPath));
    // Cached sessions are matched by folder name, so a same-named folder in another dir loses its
    // sessions too: read it again with the changed one.
    for (const wsPath of Object.keys(currentMetas)) {
      if (affectedWsIds.has(path.basename(wsPath))) stale.add(wsPath);
    }

    removeRecollectedSessions(cached.result);
    const { workspaces, sessions: cachedSessions, editLocIndex, sessionSourceIndex } = cached.result;
    const staleRequestIds = new Set<string>();
    const freshSessions: import('./types').Session[] = [];
    const freshSessionSourceIndex = new Map<string, SessionSource>();
    for (const s of cachedSessions) {
      if (affectedWsIds.has(s.workspaceId)) {
        for (const r of s.requests) staleRequestIds.add(r.requestId);
      } else {
        freshSessions.push(s);
        const source = sessionSourceIndex.get(s.sessionId);
        if (source) freshSessionSourceIndex.set(s.sessionId, source);
      }
    }
    for (const wsId of affectedWsIds) workspaces.delete(wsId);
    for (const reqId of staleRequestIds) editLocIndex.delete(reqId);

    const stalePaths = [...stale].filter(wsPath => !isCopilotSessionStateDir(path.dirname(wsPath)));
    const staleWork = stalePaths.map((wsPath) => {
      const logsDir = path.dirname(wsPath);
      const wsId = path.basename(wsPath);
      const harness = harnessFromPath(logsDir);
      let date: string | undefined;
      let mtime = 0;
      try {
        mtime = fs.statSync(wsPath).mtimeMs;
        date = toDateStr(mtime);
      } catch { /* ignore */ }
      return { logsDir, wsId, harness, workspaceKey: makeWorkspaceGroupKey(harness, wsId), mtime, date, sessionTiles: [] as Array<{ mtime: number; size: number; date?: string }> };
    });
    await Promise.allSettled(staleWork.map(async item => {
      item.sessionTiles = await collectWorkspaceSessionTiles(item.logsDir, item.wsId, item.mtime);
    }));
    const stalePlan: string[] = [];
    let staleOrder = 0;
    for (const item of staleWork) {
      for (const tile of item.sessionTiles) {
        stalePlan.push(makeWorkspaceProgressKey(item.workspaceKey, item.wsId, staleOrder++, tile.date ?? item.date, tile.size));
      }
    }
    // The volatile re-read follows the changed workspaces inside phase 2: give each step its
    // share of the phase and one combined grid plan, so the percentage never restarts.
    const volatilePlan = planVolatileHarnesses(logsDirs, stale);
    const stepTotal = stalePaths.length + volatilePlan.items.length;
    const staleShare = stepTotal > 0 ? stalePaths.length / stepTotal : 0;
    report({
      phase: 2,
      detail: `Updating ${stalePaths.length} changed workspace(s)`,
      pct: pct(2, 0),
      sessions: freshSessions.length,
      ...computeSessionTotals(freshSessions, editLocIndex),
      workspacePlan: [...stalePlan, ...volatilePlanKeys(volatilePlan, staleOrder)],
    });

    const staleCtx: ParseContext = { workspaces, sessions: freshSessions, editLocIndex, sessionSourceIndex: freshSessionSourceIndex, aiLoc: 0, workspaceRoots: new Map() };
    let done = 0;
    for (const { logsDir, wsId, harness, workspaceKey } of staleWork) {
      const start = Date.now();
      const before = freshSessions.length;
      const skippedBefore = getParseWarningCounts().skippedFiles;
      const position = { index: done + 1, total: stalePaths.length };
      const wsName = await processWorkspaceEntryAsync(logsDir, wsId, harness, staleCtx, onProgress ? (entry) => {
        const item = loadItem('workspace', position, entry.rootPath ?? entry.wsName);
        const within = entry.total > 0 ? entry.completed / entry.total : 0;
        report({ phase: 2, detail: `${itemDetail(item)} — ${entry.detail}`, pct: pct(2, staleShare * ((done + within) / stalePaths.length)), sessions: freshSessions.length, item });
      } : undefined);
      done++;
      const item = loadItem('workspace', { index: done, total: stalePaths.length }, entryDisplaySource(staleCtx, before, { wsId, wsName: wsName || wsId }), {
        ms: Date.now() - start,
        sessions: freshSessions.length - before,
        skipped: getParseWarningCounts().skippedFiles > skippedBefore,
      });
      report({ phase: 2, detail: itemDetail(item), pct: pct(2, staleShare * (done / stalePaths.length)), sessions: freshSessions.length, workspaceDone: workspaceKey, item });
      if (done % 20 === 0 || done === stalePaths.length) await yieldToLoop();
    }

    await collectCachedSources(volatilePlan, {
      workspaces,
      sessions: freshSessions,
      editLocIndex,
      sessionSourceIndex: freshSessionSourceIndex,
    }, onProgress, { from: staleShare, to: 1, announcePlan: false });

    const result: ParseResult = { workspaces, sessions: freshSessions, editLocIndex, sessionSourceIndex: freshSessionSourceIndex };
    sortParseResult(result);
    reportParseTotals(report, result);
    stripSessionsForMemory(result.sessions);
    setMemoryCache(result, currentMetas, handles);
    // Written in the background; parse-worker.ts flushes it before reporting `done`.
    void saveCacheData(result, currentMetas, handles);
    logParseBreakdown('incremental');
    return { result, dirMetas: currentMetas, handles };
  }

  report({ phase: 2, detail: 'Cold parse', pct: pct(2, 0) });
  const workspaces = new Map<string, Workspace>();
  const sessions: import('./types').Session[] = [];
  const editLocIndex: EditLocIndex = new Map();
  const sessionSourceIndex = new Map<string, SessionSource>();
  const ctx: ParseContext = { workspaces, sessions, editLocIndex, sessionSourceIndex, aiLoc: 0, workspaceRoots: new Map() };

  const { vsCodeDirs, xcodeDirs } = partitionDirs(logsDirs);
  const { entries, totalDirs } = scanVsCodeDirs(vsCodeDirs);

  await parseColdSources({ entries, totalDirs, xcodeDirs }, ctx, onProgress);

  const result: ParseResult = { workspaces, sessions, editLocIndex, sessionSourceIndex };
  sortParseResult(result);
  reportParseTotals(report, result);
  stripSessionsForMemory(result.sessions);
  setMemoryCache(result, currentMetas, handles);
  // Written in the background; parse-worker.ts flushes it before reporting `done`.
  void saveCacheData(result, currentMetas, handles);
  logParseBreakdown('cold');
  return { result, dirMetas: currentMetas, handles };
}

export async function parseAllLogsAsync(
  logsDirs: string[],
  onProgress?: ProgressCallback,
): Promise<ParseResult> {
  const { result } = await parseAllLogsAsyncDetailed(logsDirs, onProgress);
  return result;
}

/* The out-of-process worker host lives in its own module to isolate the child-process/IPC
 * concern; re-exported here so existing importers of `./parser` keep working. */
export { parseAllLogsViaWorker } from './parser-worker-host';
