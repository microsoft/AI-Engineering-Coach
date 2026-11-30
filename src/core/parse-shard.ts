/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Parallel cold parse.
 *
 * The parse worker forks shard processes and gives each one parse items: a workspace folder or
 * an external harness. A shard parses an item into empty local maps that journal their writes,
 * and sends the sessions and journals back. The coordinator applies the results in the serial
 * parse order, so the parse result is the same as a serial parse makes.
 *
 * Shards are processes, not worker threads, so each one has its own memory ceiling (issue #106). */

import type { ChildProcess, ForkOptions } from 'child_process';
import * as os from 'os';
import type { Session, Workspace } from './types';
import type { SessionSource } from './cache';
import { journalEditLocIndex, type EditLocIndex, type EditLocOp } from './edit-loc-diff';
import { JournalMap, type MapOp } from './parse-journal';
import { processWorkspaceEntryAsync } from './parser-vscode';
import { collectExternalHarness, type ExternalHarnessName } from './parser-harnesses';
import {
  addParseTimingState, recordFailedFile, restoreParseWarningState, stripSingleSession, takeParseTiming,
  takeParseWarningState, type ParseContext, type ParseTiming, type ParseWarningState,
} from './parser-shared';
import { warnCore } from './log';
import { runtimeDebug } from './runtime-debug';

/** The command-line flag that starts the parse worker script as a shard. */
export const PARSE_SHARD_ARG = '--aec-parse-shard';

export type ShardItem =
  | { kind: 'workspace'; index: number; weight: number; logsDir: string; wsId: string; harness: string }
  | { kind: 'harness'; index: number; weight: number; name: ExternalHarnessName };

export interface ShardItemResult {
  index: number;
  /** The resolved workspace name. */
  wsName: string;
  /** The folder to show on the loading screen for this item. */
  displaySource: string;
  /** Sessions in the order the item added them, with heavy text already stripped. */
  sessions: Session[];
  workspaceOps: Array<MapOp<string, Workspace>>;
  sourceOps: Array<MapOp<string, SessionSource>>;
  rootOps: Array<MapOp<string, string>>;
  editOps: EditLocOp[];
  warnings: ParseWarningState;
  timing: ParseTiming;
  ms: number;
  failed: boolean;
}

/** Runs parse items and calls `onResult` once for each item, in any order. */
export type ShardRunner = (items: readonly ShardItem[], onResult: (result: ShardItemResult) => void) => Promise<void>;

function displaySourceOf(sessions: readonly Session[], sources: Map<string, SessionSource>, fallback: string): string {
  for (const session of sessions) {
    const root = session.workspaceRootPath ?? sources.get(session.sessionId)?.workspaceRootPath;
    if (root) return root;
  }
  return fallback;
}

/** Parses one item into empty recording maps. The module warning and timing state must be empty
 *  at the start; the function returns that state and leaves it empty. */
export async function runShardItem(item: ShardItem): Promise<ShardItemResult> {
  const start = Date.now();
  const workspaces = new JournalMap<string, Workspace>();
  const sessionSourceIndex = new JournalMap<string, SessionSource>();
  const workspaceRoots = new JournalMap<string, string>();
  const editLocIndex: EditLocIndex = new Map();
  const editOps = journalEditLocIndex(editLocIndex);
  const sessions: Session[] = [];
  let wsName: string;
  let failed = false;
  if (item.kind === 'workspace') {
    const ctx: ParseContext = { workspaces, sessions, editLocIndex, sessionSourceIndex, aiLoc: 0, workspaceRoots };
    try {
      wsName = await processWorkspaceEntryAsync(item.logsDir, item.wsId, item.harness, ctx);
    } catch (e) {
      wsName = item.wsId;
      failed = true;
      recordFailedFile('parser', item.logsDir, e);
    }
  } else {
    wsName = item.name;
    try {
      await collectExternalHarness(item.name, { workspaces, sessions, editLocIndex, sessionSourceIndex });
    } catch (e) {
      warnCore('parser', `${item.name} scan failed`, e);
    }
  }
  for (const session of sessions) stripSingleSession(session);
  const wsId = item.kind === 'workspace' ? item.wsId : item.name;
  return {
    index: item.index,
    wsName,
    displaySource: displaySourceOf(sessions, sessionSourceIndex, workspaceRoots.get(wsId) ?? wsName),
    sessions,
    workspaceOps: workspaces.ops,
    sourceOps: sessionSourceIndex.ops,
    rootOps: workspaceRoots.ops,
    editOps,
    warnings: takeParseWarningState(),
    timing: takeParseTiming(),
    ms: Date.now() - start,
    failed,
  };
}

/** Runs items one at a time in this process. The caller's warning and timing state is kept. */
export async function runShardItemsInProcess(items: readonly ShardItem[], onResult: (result: ShardItemResult) => void): Promise<void> {
  for (const item of items) {
    const savedWarnings = takeParseWarningState();
    const savedTiming = takeParseTiming();
    let result: ShardItemResult;
    try {
      result = await runShardItem(item);
    } finally {
      restoreParseWarningState(savedWarnings);
      addParseTimingState(savedTiming);
    }
    onResult(result);
  }
}

interface ShardTaskMessage { type: 'shard-task'; items: ShardItem[] }
interface ShardResultMessage { type: 'shard-result'; result: ShardItemResult }

function isShardTaskMessage(msg: unknown): msg is ShardTaskMessage {
  return typeof msg === 'object' && msg !== null && (msg as { type?: unknown }).type === 'shard-task'
    && Array.isArray((msg as { items?: unknown }).items);
}

/** The shard side: parse each received item in order and send one result per item. */
export function runParseShardProcess(): void {
  const send = process.send?.bind(process);
  if (!send) throw new Error('parse shard: no parent channel');
  const queue: ShardItem[] = [];
  let running = false;
  const sendResult = (result: ShardItemResult): Promise<void> => new Promise((resolve) => {
    send({ type: 'shard-result', result } satisfies ShardResultMessage, undefined, undefined, (error) => {
      if (error) process.exit(0);
      resolve();
    });
  });
  const drain = async (): Promise<void> => {
    if (running) return;
    running = true;
    let sending: Promise<void> = Promise.resolve();
    while (queue.length > 0) {
      const result = await runShardItem(queue.shift() as ShardItem);
      // Keep at most one result in the IPC write buffer.
      await sending;
      sending = sendResult(result);
    }
    running = false;
  };
  process.on('message', (msg: unknown) => {
    if (!isShardTaskMessage(msg)) return;
    queue.push(...msg.items);
    void drain();
  });
  process.on('disconnect', () => process.exit(0));
}

type ForkFn = (modulePath: string, args: string[], options: ForkOptions) => ChildProcess;

export interface ShardPoolOptions {
  /** The script to fork. It must call `runParseShardProcess` when it gets `PARSE_SHARD_ARG`. */
  script: string;
  shards: number;
  fork?: ForkFn;
}

const MEMORY_PER_SHARD = 1.5 * 1024 * 1024 * 1024;
const MAX_TASK_ITEMS = 32;
const MAX_TASK_WEIGHT = 4 * 1024 * 1024;
const TASKS_IN_FLIGHT = 2;
const MAX_SHARDS = 16;

/** One less than the number of usable cores, bounded by memory. */
export function defaultShardCount(): number {
  const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const byMemory = Math.floor(os.totalmem() / MEMORY_PER_SHARD);
  return Math.max(1, Math.min(cores - 1, byMemory, MAX_SHARDS));
}

/** The shard count: `AEC_PARSE_SHARDS` when it is a whole number (0 parses serially), else the default. */
export function shardCountFromEnv(value: string | undefined): number {
  const requested = value === undefined || value.trim() === '' ? NaN : Number(value);
  if (!Number.isInteger(requested) || requested < 0) return defaultShardCount();
  return Math.min(requested, MAX_SHARDS);
}

/** Groups items into tasks: large items alone, then small items together. Heaviest first, so the
 *  longest items start early and small tasks fill the end. */
export function planShardTasks(items: readonly ShardItem[]): ShardItem[][] {
  const sorted = [...items].sort((a, b) => b.weight - a.weight || a.index - b.index);
  const tasks: ShardItem[][] = [];
  let group: ShardItem[] = [];
  let groupWeight = 0;
  for (const item of sorted) {
    if (item.weight >= MAX_TASK_WEIGHT) {
      tasks.push([item]);
      continue;
    }
    if (group.length >= MAX_TASK_ITEMS || (group.length > 0 && groupWeight + item.weight > MAX_TASK_WEIGHT)) {
      tasks.push(group);
      group = [];
      groupWeight = 0;
    }
    group.push(item);
    groupWeight += item.weight;
  }
  if (group.length > 0) tasks.push(group);
  return tasks;
}

interface Shard {
  child: ChildProcess;
  /** Items sent to this shard that have no result yet, in send order. */
  pending: ShardItem[];
  tasks: number[];
  alive: boolean;
  /** The sum of the item parse times, and the time of the last result. */
  busyMs: number;
  lastResultAt: number;
}

class ShardPool {
  readonly tasks: ShardItem[][];
  readonly shards: Shard[] = [];
  readonly done = new Set<number>();
  readonly started = Date.now();
  private readonly queue: ShardItem[][];
  private finish: () => void = () => undefined;

  constructor(private readonly items: readonly ShardItem[], private readonly onResult: (result: ShardItemResult) => void) {
    this.tasks = planShardTasks(items);
    this.queue = this.tasks.map(task => [...task]);
  }

  /** Resolves when each item has a result, or when no shard is alive. */
  run(fork: ForkFn, script: string, shardCount: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let finished = false;
      this.finish = () => {
        if (finished) return;
        finished = true;
        resolve();
      };
      for (let i = 0; i < shardCount; i++) this.start(fork, script);
      for (const shard of this.shards) this.dispatch(shard);
      this.checkDone();
    });
  }

  /** Stops the shards and returns the items that have no result. */
  close(): ShardItem[] {
    for (const shard of this.shards) {
      shard.alive = false;
      try { shard.child.disconnect(); } catch { /* already gone */ }
      try { shard.child.kill(); } catch { /* already gone */ }
    }
    return this.items.filter(item => !this.done.has(item.index));
  }

  private start(fork: ForkFn, script: string): void {
    let child: ChildProcess;
    try {
      child = fork(script, [PARSE_SHARD_ARG], { serialization: 'advanced' });
    } catch (e) {
      runtimeDebug('parser', 'shard-fork-failed', e);
      return;
    }
    const shard: Shard = { child, pending: [], tasks: [], alive: true, busyMs: 0, lastResultAt: 0 };
    this.shards.push(shard);
    child.on('message', (msg: ShardResultMessage) => this.receive(shard, msg));
    child.on('error', () => this.lose(shard));
    child.on('exit', () => this.lose(shard));
  }

  private receive(shard: Shard, msg: ShardResultMessage): void {
    if (msg?.type !== 'shard-result' || this.done.has(msg.result.index)) return;
    this.done.add(msg.result.index);
    const at = shard.pending.findIndex(item => item.index === msg.result.index);
    if (at >= 0) shard.pending.splice(at, 1);
    if (shard.tasks.length > 0 && --shard.tasks[0] === 0) shard.tasks.shift();
    shard.busyMs += msg.result.ms;
    shard.lastResultAt = Date.now() - this.started;
    this.onResult(msg.result);
    this.dispatch(shard);
    this.checkDone();
  }

  private dispatch(shard: Shard): void {
    while (shard.alive && shard.tasks.length < TASKS_IN_FLIGHT && this.queue.length > 0) {
      const task = this.queue.shift() as ShardItem[];
      shard.pending.push(...task);
      shard.tasks.push(task.length);
      try {
        shard.child.send({ type: 'shard-task', items: task } satisfies ShardTaskMessage);
      } catch {
        this.lose(shard);
        return;
      }
    }
  }

  /** Gives the items of a lost shard to the other shards, first in the queue. */
  private lose(shard: Shard): void {
    if (!shard.alive) return;
    shard.alive = false;
    const lost = shard.pending.filter(item => !this.done.has(item.index));
    shard.pending = [];
    shard.tasks = [];
    if (lost.length > 0) {
      runtimeDebug('parser', 'shard-lost', `pid=${shard.child.pid ?? 'none'} items=${lost.length}`);
      this.queue.unshift(lost);
    }
    try { shard.child.kill(); } catch { /* already gone */ }
    for (const other of this.shards) this.dispatch(other);
    this.checkDone();
  }

  private checkDone(): void {
    if (this.done.size === this.items.length || !this.shards.some(shard => shard.alive)) this.finish();
  }
}

/** Runs items across forked shard processes. When no shard can run, the remaining items run in
 *  this process. */
export async function runShardPool(items: readonly ShardItem[], onResult: (result: ShardItemResult) => void, options: ShardPoolOptions): Promise<void> {
  if (items.length === 0) return;
  const pool = new ShardPool(items, onResult);
  const fork = options.fork ?? (await import('child_process')).fork;
  await pool.run(fork, options.script, Math.max(1, Math.min(options.shards, pool.tasks.length)));
  const left = pool.close();
  const { shards } = pool;
  runtimeDebug('parser', 'shard-pool', `shards=${shards.length} items=${items.length} tasks=${pool.tasks.length} inProcess=${left.length} ms=${Date.now() - pool.started}`
    + ` busyMs=${shards.map(shard => shard.busyMs).join(',')} lastResultMs=${shards.map(shard => shard.lastResultAt).join(',')}`);
  if (left.length > 0) await runShardItemsInProcess(left, onResult);
}
