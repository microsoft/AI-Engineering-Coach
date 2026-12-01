/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Map write journals for the parallel cold parse.
 *
 * A parse shard writes into empty local maps. The coordinator then replays each shard's writes
 * into the shared maps in the serial parse order. Conditional writes ("set when absent", "delete
 * when it still holds this value") are recorded as conditions, not as their local outcome,
 * because the shared map can hold entries that the shard never saw. */

export type MapOp<K, V> =
  | ['set', K, V]
  | ['delete', K]
  | ['setIfAbsent', K, V]
  | ['deleteIfSame', K, V];

/** A Map that records each write. Construct it empty. */
export class JournalMap<K, V> extends Map<K, V> {
  readonly ops: Array<MapOp<K, V>> = [];

  override set(key: K, value: V): this {
    // The Map constructor calls set before class fields exist.
    this.ops?.push(['set', key, value]);
    return super.set(key, value);
  }

  override delete(key: K): boolean {
    this.ops.push(['delete', key]);
    return super.delete(key);
  }

  override clear(): void {
    // A Map iterator stays valid when the current key is deleted.
    for (const key of this.keys()) this.delete(key);
  }

  setIfAbsent(key: K, value: V): void {
    this.ops.push(['setIfAbsent', key, value]);
    if (!super.has(key)) super.set(key, value);
  }

  deleteIfSame(key: K, value: V): void {
    this.ops.push(['deleteIfSame', key, value]);
    if (super.get(key) === value) super.delete(key);
  }
}

/** Sets `key` unless `map` already has it. */
export function setIfAbsent<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map instanceof JournalMap) map.setIfAbsent(key, value);
  else if (!map.has(key)) map.set(key, value);
}

/** Deletes `key` when `map` still holds this exact value for it. */
export function deleteIfSame<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map instanceof JournalMap) map.deleteIfSame(key, value);
  else if (map.get(key) === value) map.delete(key);
}

/** Applies the recorded writes to `map` in their order. */
export function replayMapOps<K, V>(map: Map<K, V>, ops: ReadonlyArray<MapOp<K, V>>): void {
  for (const op of ops) {
    if (op[0] === 'set') map.set(op[1], op[2]);
    else if (op[0] === 'delete') map.delete(op[1]);
    else if (op[0] === 'setIfAbsent') setIfAbsent(map, op[1], op[2]);
    else deleteIfSame(map, op[1], op[2]);
  }
}
