/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { describe, expect, it } from 'vitest';
import { addEditLoc, journalEditLocIndex, replayEditLocOps, resetEditLoc, setEditLocIfAbsent, type EditLocIndex } from './edit-loc-diff';
import { deleteIfSame, JournalMap, replayMapOps, setIfAbsent } from './parse-journal';
import { defaultShardCount, planShardTasks, runShardPool, shardCountFromEnv, type ShardItem, type ShardItemResult } from './parse-shard';

const MB = 1024 * 1024;

describe('parse journals', () => {
  /** Writes that depend on what the map already holds. */
  function write(map: Map<string, number>): void {
    map.set('a', 1);
    setIfAbsent(map, 'b', 2);
    setIfAbsent(map, 'a', 9);
    deleteIfSame(map, 'c', 3);
    deleteIfSame(map, 'd', 9);
    map.delete('e');
    setIfAbsent(map, 'e', 5);
  }

  it('replays conditional map writes against entries the shard never saw', () => {
    const shared = (): Map<string, number> => new Map([['b', 7], ['c', 3], ['d', 4], ['e', 6]]);
    const direct = shared();
    write(direct);
    const journal = new JournalMap<string, number>();
    write(journal);
    const replayed = shared();
    replayMapOps(replayed, journal.ops);

    expect([...replayed]).toEqual([...direct]);
    expect([...replayed]).toEqual([['b', 7], ['d', 4], ['a', 1], ['e', 5]]);
  });

  it('replays edit tallies against requests the index already holds', () => {
    const write = (index: EditLocIndex): void => {
      setEditLocIfAbsent(index, 'held', [['x.ts', { added: 9, removed: 9 }]]);
      setEditLocIfAbsent(index, 'new', [['y.ts', { added: 2, removed: 1 }]]);
      addEditLoc(index, 'held', 'x.ts', 1, 0);
      resetEditLoc(index, 'reset');
      addEditLoc(index, 'reset', 'z.ts', 3, 0);
    };
    const shared = (): EditLocIndex => new Map([
      ['held', new Map([['x.ts', { added: 4, removed: 0 }]])],
      ['reset', new Map([['old.ts', { added: 8, removed: 0 }]])],
    ]);
    const direct = shared();
    write(direct);
    const local: EditLocIndex = new Map();
    const ops = journalEditLocIndex(local);
    write(local);
    const replayed = shared();
    replayEditLocOps(replayed, ops);

    expect(replayed).toEqual(direct);
    expect(replayed.get('held')?.get('x.ts')).toEqual({ added: 5, removed: 0 });
  });
});

describe('shard planning', () => {
  it.each([
    ['0', 0], ['3', 3], ['99', 16],
  ])('uses AEC_PARSE_SHARDS=%s', (value, shards) => {
    expect(shardCountFromEnv(value)).toBe(shards);
  });

  it.each([undefined, '', ' ', 'abc', '-1', '1.5'])('uses the default for AEC_PARSE_SHARDS=%s', value => {
    expect(shardCountFromEnv(value, () => 5)).toBe(5);
  });

  describe('default shard count', () => {
    const GIB = 1024 ** 3;
    const count = (cores: number, totalGiB: number, availableGiB: number): number =>
      defaultShardCount({ cores, totalMemory: totalGiB * GIB, availableMemory: availableGiB * GIB });

    it('uses one shard less than the cores, with a maximum of 8', () => {
      expect(count(4, 32, 20)).toBe(3);
      expect(count(12, 48, 30)).toBe(8);
      expect(count(64, 256, 200)).toBe(8);
    });

    it('uses fewer shards when little memory is available', () => {
      expect(count(12, 48, 6)).toBe(4);
      expect(count(12, 48, 4)).toBe(2);
    });

    it('limits the shards by the installed memory', () => {
      expect(count(12, 3, 20)).toBe(2);
    });

    it('parses serially when the available memory is too low for one shard', () => {
      expect(count(12, 48, 3)).toBe(0);
      expect(count(12, 16, 0.5)).toBe(0);
    });

    it('reads the memory of the machine', () => {
      const shards = defaultShardCount();
      expect(Number.isInteger(shards)).toBe(true);
      expect(shards).toBeGreaterThanOrEqual(0);
      expect(shards).toBeLessThanOrEqual(8);
    });
  });

  const item = (index: number, weight: number): ShardItem => ({ kind: 'workspace', index, weight, logsDir: '/logs', wsId: `ws-${index}`, harness: 'Local Agent' });

  it('runs large items alone and groups small items, heaviest first', () => {
    const tasks = planShardTasks([item(0, MB), item(1, 5 * MB), item(2, 3.5 * MB), item(3, MB)]);
    expect(tasks.map(task => task.map(i => i.index))).toEqual([[1], [2], [0, 3]]);
  });

  it('bounds the item count of a task', () => {
    const tasks = planShardTasks(Array.from({ length: 40 }, (_, index) => item(index, 10)));
    expect(tasks.map(task => task.length)).toEqual([32, 8]);
  });
});

describe('runShardPool', () => {
  class FakeChild extends EventEmitter {
    readonly received: number[] = [];
    private exited = false;
    constructor(readonly pid: number, private readonly crashOn: number) { super(); }
    send(msg: { items: ShardItem[] }): boolean {
      this.received.push(...msg.items.map(i => i.index));
      setImmediate(() => {
        for (const { index } of msg.items) {
          if (this.exited) return;
          if (index === this.crashOn) {
            this.exited = true;
            this.emit('exit', 1);
            return;
          }
          const reply = { type: 'shard-result', result: { index, ms: 1 } as ShardItemResult };
          this.emit('message', reply);
          // A late duplicate must not give a second result.
          this.emit('message', reply);
        }
      });
      return true;
    }
    kill(): boolean { return true; }
    disconnect(): void { /* nothing to close */ }
  }

  const heavy = (count: number): ShardItem[] => Array.from({ length: count }, (_, index) => ({
    kind: 'workspace', index, weight: 5 * MB, logsDir: '/logs', wsId: `ws-${index}`, harness: 'Local Agent',
  }));

  it('keeps an item that crashes one shard off the surviving shard and returns every result once', async () => {
    const children = [new FakeChild(1, 1), new FakeChild(2, 1)];
    let forks = 0;
    const results: number[] = [];

    await runShardPool(heavy(7), result => results.push(result.index), {
      script: 'worker.js', shards: 2, fork: () => children[forks++] as unknown as ChildProcess,
    });

    // Item 0 replied before the crash. Item 4 was already queued behind item 1.
    expect(children[0].received).toEqual([0, 1, 4]);
    expect(children[1].received).toEqual([2, 3, 5, 6]);
    expect(results.slice(-2)).toEqual([1, 4]);
    expect(results.sort()).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it('runs the items in this process when no shard can start', async () => {
    const items: ShardItem[] = [{ kind: 'harness', index: 0, weight: Number.MAX_SAFE_INTEGER, name: 'OpenCode' }];
    const results: ShardItemResult[] = [];

    await runShardPool(items, result => results.push(result), {
      script: 'worker.js', shards: 2, fork: () => { throw new Error('fork is blocked'); },
    });

    expect(results.map(result => [result.index, result.wsName, result.sessions.length])).toEqual([[0, 'OpenCode', 0]]);
  });
});
